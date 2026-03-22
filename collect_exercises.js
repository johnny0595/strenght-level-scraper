const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const { sleep, logError, loadProgress, saveProgress, getDb, createBrowserContext, ROOT } = require('./lib/utils');

const CATEGORIES = ['Barbell', 'Bodyweight', 'Dumbbell', 'Machine', 'Cable'];
const BODY_PARTS = ['Whole Body', 'Legs', 'Back', 'Chest', 'Shoulders', 'Biceps', 'Triceps', 'Core', 'Forearms'];
const EXERCISES_JSON = path.join(ROOT, 'exercises.json');

async function clickAllMore(page) {
  let clickCount = 0;
  while (true) {
    try {
      const moreBtn = page.getByRole('button', { name: /More Exercises/i }).first();
      const isVisible = await moreBtn.isVisible({ timeout: 2000 });
      if (!isVisible) break;
      await moreBtn.click();
      clickCount++;
      await sleep(1000);
    } catch {
      break;
    }
  }
  return clickCount;
}

function extractSlugs(cards) {
  // Returns a Set of slugs from card data
  return new Set(cards.map(c => c.slug));
}

async function extractCards(page) {
  return await page.evaluate(() => {
    const links = document.querySelectorAll('a[href*="/strength-standards/"]');
    const results = [];
    const seen = new Set();
    for (const link of links) {
      const href = link.getAttribute('href');
      if (!href || href === '/strength-standards') continue;
      const match = href.match(/\/strength-standards\/([a-z0-9-]+)/);
      if (!match) continue;
      const slug = match[1];
      if (seen.has(slug)) continue;
      seen.add(slug);

      const nameEl = link.querySelector('article div div:first-child');
      const name = nameEl ? nameEl.textContent.trim() : slug.replace(/-/g, ' ');

      const liftEl = link.querySelector('article div div:last-child');
      const liftText = liftEl ? liftEl.textContent.trim() : '';
      const liftMatch = liftText.match(/([\d,]+)\s*lifts/);
      const totalLifts = liftMatch ? parseInt(liftMatch[1].replace(/,/g, '')) : null;

      results.push({ name, slug, totalLifts });
    }
    return results;
  });
}

async function collectExercises() {
  const progress = loadProgress();
  if (progress.collected) {
    console.log('Exercises already collected. Delete scrape_progress.json to re-collect.');
    return;
  }

  const { browser, context } = await createBrowserContext(chromium);
  const page = await context.newPage();
  const allExercises = new Map(); // slug -> { name, slug, category, bodyPart, totalLifts }

  try {
    await page.goto('https://strengthlevel.com/strength-standards', {
      waitUntil: 'domcontentloaded',
      timeout: 30000,
    });
    await page.waitForSelector('a[href*="/strength-standards/"]', { timeout: 10000 });

    // The page has two <select> elements: body part (first) and category (second/last)
    const bodyPartSelect = page.locator('select').first();
    const categorySelect = page.locator('select').last();

    // --- Pass 1: Collect all exercises by equipment category ---
    for (const category of CATEGORIES) {
      console.log(`\nCollecting ${category} exercises...`);
      try {
        await categorySelect.selectOption({ label: category });
        await sleep(1500);
        await clickAllMore(page);
        const cards = await extractCards(page);

        let newCount = 0;
        for (const card of cards) {
          if (!allExercises.has(card.slug)) {
            allExercises.set(card.slug, {
              name: card.name,
              slug: card.slug,
              category: category.toLowerCase(),
              bodyPart: null,
              totalLifts: card.totalLifts,
            });
            newCount++;
          }
        }
        console.log(`  Found ${cards.length} cards, ${newCount} new exercises`);

        await categorySelect.selectOption({ label: 'Any Category' });
        await sleep(1000);
      } catch (err) {
        logError(category, 'collect', err);
        console.error(`  ERROR collecting ${category}: ${err.message}`);
      }
    }

    // --- Pass 2: Tag exercises with body part ---
    console.log('\n--- Collecting body parts ---');
    for (const bodyPart of BODY_PARTS) {
      console.log(`\nTagging ${bodyPart} exercises...`);
      try {
        await bodyPartSelect.selectOption({ label: bodyPart });
        await sleep(1500);
        await clickAllMore(page);
        const cards = await extractCards(page);
        const slugs = extractSlugs(cards);

        let tagCount = 0;
        for (const slug of slugs) {
          const ex = allExercises.get(slug);
          if (ex && !ex.bodyPart) {
            ex.bodyPart = bodyPart.toLowerCase();
            tagCount++;
          }
        }
        console.log(`  Found ${slugs.size} exercises, tagged ${tagCount} with "${bodyPart}"`);

        await bodyPartSelect.selectOption({ label: 'Any Body Part' });
        await sleep(1000);
      } catch (err) {
        logError(bodyPart, 'collect-bodypart', err);
        console.error(`  ERROR collecting body part ${bodyPart}: ${err.message}`);
      }
    }

    const exercises = Array.from(allExercises.values());
    console.log(`\nTotal unique exercises: ${exercises.length}`);

    // Write exercises.json
    fs.writeFileSync(EXERCISES_JSON, JSON.stringify(exercises, null, 2));
    console.log(`Wrote ${EXERCISES_JSON}`);

    // Insert into SQLite
    const db = getDb();
    const insert = db.prepare(`
      INSERT OR REPLACE INTO exercises (name, slug, equipment_category, body_part, total_lifts)
      VALUES (@name, @slug, @category, @bodyPart, @totalLifts)
    `);
    const insertMany = db.transaction((exercises) => {
      for (const ex of exercises) {
        insert.run(ex);
      }
    });
    insertMany(exercises);
    console.log(`Inserted ${exercises.length} exercises into database`);
    db.close();

    // Update progress
    progress.collected = true;
    saveProgress(progress);

    // Print summaries
    const byCat = {};
    const byBp = {};
    for (const ex of exercises) {
      byCat[ex.category] = (byCat[ex.category] || 0) + 1;
      const bp = ex.bodyPart || 'untagged';
      byBp[bp] = (byBp[bp] || 0) + 1;
    }
    console.log('\nBy category:');
    for (const [cat, count] of Object.entries(byCat)) {
      console.log(`  ${cat}: ${count}`);
    }
    console.log('\nBy body part:');
    for (const [bp, count] of Object.entries(byBp)) {
      console.log(`  ${bp}: ${count}`);
    }
  } finally {
    await browser.close();
  }
}

collectExercises().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
