const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const {
  sleep, retry, logError, loadProgress, saveProgress,
  getDb, createBrowserContext, ROOT,
} = require('./lib/utils');

const EXERCISES_JSON = path.join(ROOT, 'exercises.json');
const FORCE = process.argv.includes('--force');

// Page table layout discovered via recon:
// Tables 0-4: Male data  (overall-weight, overall-ratio, by-BW, by-age, sets/reps)
// Tables 5-9: Female data (same order)
// Table 10:   Level descriptions (ignore)
// Headers: "Strength Level"/"Weight" for overall, "BW"/"Beg."/"Nov." etc. for BW/Age,
//          "Rank"/"Sets"/"Reps"/"Percent"/"Workouts" for sets/reps

async function scrapeStandards() {
  const exercises = JSON.parse(fs.readFileSync(EXERCISES_JSON, 'utf-8'));
  const progress = loadProgress();
  const db = getDb();

  const { browser, context } = await createBrowserContext(chromium);
  const page = await context.newPage();
  page.setDefaultTimeout(15000);

  const total = exercises.length;
  let successCount = 0;
  let failCount = 0;

  try {
    for (let i = 0; i < total; i++) {
      const exercise = exercises[i];
      const { slug, name } = exercise;

      if (!FORCE && progress.scraped.includes(slug)) {
        successCount++;
        continue;
      }

      try {
        await retry(async () => {
          await scrapeExercise(page, db, exercise);
        }, 3, 3000);

        if (!progress.scraped.includes(slug)) {
          progress.scraped.push(slug);
        }
        saveProgress(progress);
        successCount++;
        console.log(`[${i + 1}/${total}] ${name} ✓`);
      } catch (err) {
        logError(slug, 'scrape', err);
        failCount++;
        console.error(`[${i + 1}/${total}] ${name} ✗ ERROR: ${err.message}`);
      }

      await sleep(1500 + Math.random() * 500);
    }
  } finally {
    await browser.close();
    db.close();
  }

  console.log(`\n=== SCRAPING COMPLETE ===`);
  console.log(`Success: ${successCount}/${total}`);
  console.log(`Failed:  ${failCount}/${total}`);
}

async function scrapeExercise(page, db, exercise) {
  const url = `https://strengthlevel.com/strength-standards/${exercise.slug}/lb`;
  const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  if (!response || response.status() >= 400) {
    throw new Error(`HTTP ${response?.status()} for ${url}`);
  }

  // Wait for tables to render
  await page.waitForSelector('table', { timeout: 10000 });
  await sleep(500);

  const exerciseRow = db.prepare('SELECT id FROM exercises WHERE slug = ?').get(exercise.slug);
  if (!exerciseRow) throw new Error(`Exercise ${exercise.slug} not in DB`);
  const exerciseId = exerciseRow.id;

  // Extract all data from all tables in one page.evaluate call
  const pageData = await page.evaluate(() => {
    const tables = document.querySelectorAll('table');
    const result = { tables: [] };

    for (let t = 0; t < tables.length; t++) {
      const table = tables[t];
      const headers = Array.from(table.querySelectorAll('th')).map(th => th.textContent.trim());
      const rows = [];
      for (const tr of table.querySelectorAll('tbody tr')) {
        const cells = Array.from(tr.querySelectorAll('td')).map(td => td.textContent.trim());
        rows.push(cells);
      }
      result.tables.push({ idx: t, headers, rows });
    }

    // Also extract total lifts
    const text = document.body.innerText;
    const liftMatch = text.match(/([\d,]+) lifts by/i);
    result.totalLifts = liftMatch ? parseInt(liftMatch[1].replace(/,/g, '')) : null;

    return result;
  });

  // Update total lifts
  if (pageData.totalLifts) {
    db.prepare('UPDATE exercises SET total_lifts = ? WHERE id = ?').run(pageData.totalLifts, exerciseId);
  }

  // Identify tables by their headers
  // Three exercise types:
  // 1. Barbell/etc: "Weight" + "Bodyweight Ratio"
  // 2. Weighted bodyweight (pull-ups): "1RM Weight" + "Reps"
  // 3. Reps-only (crunches): "Reps" only
  const maleOverall = findTable(pageData.tables, 'Strength Level', 'Weight', 0)
    || findTable(pageData.tables, 'Strength Level', '1RM Weight', 0)
    || findTable(pageData.tables, 'Strength Level', 'Reps', 0);

  // Ratio/secondary: BW Ratio for barbells, Reps for weighted bodyweight, null for reps-only
  let maleRatio = findTable(pageData.tables, 'Strength Level', 'Bodyweight Ratio', 0);
  if (!maleRatio) {
    const repsTable = findTable(pageData.tables, 'Strength Level', 'Reps', 0);
    // Only use Reps as ratio if overall is a different table (weighted bodyweight)
    if (repsTable && maleOverall && repsTable.idx !== maleOverall.idx) {
      maleRatio = repsTable;
    }
  }

  const maleBw = findTable(pageData.tables, 'BW', 'Beg.', 0);
  const maleAge = findTable(pageData.tables, 'Age', 'Beg.', 0);
  const maleSets = findTable(pageData.tables, 'Rank', 'Sets', 0);

  // Female data starts after male sets/reps table (reliable boundary)
  const femaleDataStart = maleSets ? maleSets.idx + 1 : Math.ceil(pageData.tables.length / 2);

  const femaleOverall = findTable(pageData.tables, 'Strength Level', 'Weight', femaleDataStart)
    || findTable(pageData.tables, 'Strength Level', '1RM Weight', femaleDataStart)
    || findTable(pageData.tables, 'Strength Level', 'Reps', femaleDataStart);

  let femaleRatio = findTable(pageData.tables, 'Strength Level', 'Bodyweight Ratio', femaleDataStart);
  if (!femaleRatio) {
    const fRepsTable = findTable(pageData.tables, 'Strength Level', 'Reps', femaleDataStart);
    if (fRepsTable && femaleOverall && fRepsTable.idx !== femaleOverall.idx) {
      femaleRatio = fRepsTable;
    }
  }

  const femaleBw = findTable(pageData.tables, 'BW', 'Beg.', femaleDataStart);
  const femaleAge = findTable(pageData.tables, 'Age', 'Beg.', femaleDataStart);
  const femaleSets = findTable(pageData.tables, 'Rank', 'Sets', femaleDataStart);

  // Insert all data in a transaction
  const insertAll = db.transaction(() => {
    insertOverall(db, exerciseId, 'male', maleOverall, maleRatio);
    insertOverall(db, exerciseId, 'female', femaleOverall, femaleRatio);
    insertBwOrAge(db, exerciseId, 'male', 'bodyweight', maleBw);
    insertBwOrAge(db, exerciseId, 'female', 'bodyweight', femaleBw);
    insertBwOrAge(db, exerciseId, 'male', 'age', maleAge);
    insertBwOrAge(db, exerciseId, 'female', 'age', femaleAge);
    insertSetsReps(db, exerciseId, 'male', maleSets);
    insertSetsReps(db, exerciseId, 'female', femaleSets);
  });
  insertAll();
}

function findTable(tables, header0, header1, startIdx) {
  for (let i = startIdx; i < tables.length; i++) {
    const h = tables[i].headers;
    if (h.length >= 2 && h[0] === header0 && h[1] === header1) {
      return tables[i];
    }
  }
  return null;
}

function parseNum(text) {
  if (!text) return null;
  const num = parseFloat(text.replace(/[^0-9.\-]/g, ''));
  return isNaN(num) ? null : num;
}

function insertOverall(db, exerciseId, sex, weightTable, ratioTable) {
  if (!weightTable || weightTable.rows.length < 5) return;

  const w = weightTable.rows.map(r => parseNum(r[1]) || 0);
  const ratios = ratioTable ? ratioTable.rows.map(r => parseNum(r[1])) : [null, null, null, null, null];

  db.prepare(`
    INSERT OR REPLACE INTO strength_standards
    (exercise_id, sex, beginner_weight, novice_weight, intermediate_weight, advanced_weight, elite_weight,
     beginner_ratio, novice_ratio, intermediate_ratio, advanced_ratio, elite_ratio)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    exerciseId, sex,
    w[0], w[1], w[2], w[3], w[4],
    ratios[0], ratios[1], ratios[2], ratios[3], ratios[4]
  );
}

function insertBwOrAge(db, exerciseId, sex, type, table) {
  if (!table || table.rows.length === 0) return;

  const tableName = type === 'bodyweight' ? 'standards_by_bodyweight' : 'standards_by_age';
  const keyCol = type === 'bodyweight' ? 'bodyweight' : 'age';

  const stmt = db.prepare(`
    INSERT OR REPLACE INTO ${tableName}
    (exercise_id, sex, ${keyCol}, beginner_weight, novice_weight, intermediate_weight, advanced_weight, elite_weight)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (const row of table.rows) {
    if (row.length < 6) continue;
    const key = parseNum(row[0]);
    if (key === null) continue;
    stmt.run(
      exerciseId, sex, key,
      parseNum(row[1]) || 0, parseNum(row[2]) || 0, parseNum(row[3]) || 0,
      parseNum(row[4]) || 0, parseNum(row[5]) || 0
    );
  }
}

function insertSetsReps(db, exerciseId, sex, table) {
  if (!table || table.rows.length === 0) return;

  // Clear old data first
  db.prepare('DELETE FROM popular_sets_reps WHERE exercise_id = ? AND sex = ?').run(exerciseId, sex);

  const stmt = db.prepare(`
    INSERT OR REPLACE INTO popular_sets_reps
    (exercise_id, sex, rank, sets, reps, percent, workout_count)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  // Table columns: Rank, Sets, Reps, Percent, Workouts
  // Use sequential rank from loop index (page rank values may have duplicates)
  let rank = 0;
  for (const row of table.rows) {
    if (row.length < 5) continue;
    rank++;
    const sets = parseNum(row[1]);
    const reps = parseNum(row[2]);
    const percent = parseNum(row[3]); // "19%" -> 19
    const workouts = parseNum(row[4]);
    if (sets === null || reps === null) continue;
    stmt.run(exerciseId, sex, rank, sets, reps, percent || 0, workouts);
  }
}

scrapeStandards().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
