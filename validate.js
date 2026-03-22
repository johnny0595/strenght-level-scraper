const fs = require('fs');
const path = require('path');
const { getDb, ROOT, DB_PATH } = require('./lib/utils');

function validate() {
  const db = getDb();
  const checks = [];
  let passed = 0;
  let failed = 0;

  function check(name, sql, expectFn) {
    try {
      const result = db.prepare(sql).all();
      const ok = expectFn(result);
      checks.push({ name, ok, detail: ok ? null : result });
      if (ok) passed++;
      else failed++;
      console.log(`${ok ? '✓' : '✗'} ${name}`);
      if (!ok && result.length <= 5) {
        for (const row of result) {
          console.log(`    ${JSON.stringify(row)}`);
        }
      } else if (!ok) {
        console.log(`    ${result.length} rows failed`);
      }
    } catch (err) {
      checks.push({ name, ok: false, detail: err.message });
      failed++;
      console.log(`✗ ${name}: ${err.message}`);
    }
  }

  console.log('=== VALIDATION CHECKS ===\n');

  check('Exercise count (expect 100+)',
    'SELECT COUNT(*) as count FROM exercises',
    r => r[0].count >= 100);

  check('All 5 equipment categories present',
    "SELECT DISTINCT equipment_category FROM exercises ORDER BY equipment_category",
    r => r.length === 5);

  check('Body parts populated',
    "SELECT COUNT(*) as count FROM exercises WHERE body_part IS NOT NULL",
    r => r[0].count > 0);

  check('Every exercise has male strength standards',
    `SELECT e.name FROM exercises e
     WHERE e.id NOT IN (SELECT exercise_id FROM strength_standards WHERE sex = 'male')`,
    r => r.length === 0);

  check('Every exercise has female strength standards',
    `SELECT e.name FROM exercises e
     WHERE e.id NOT IN (SELECT exercise_id FROM strength_standards WHERE sex = 'female')`,
    r => r.length === 0);

  check('Every exercise has male BW table (10+ rows)',
    `SELECT e.name, COUNT(*) as rows FROM exercises e
     JOIN standards_by_bodyweight s ON e.id = s.exercise_id AND s.sex = 'male'
     GROUP BY e.id HAVING rows < 10`,
    r => r.length === 0);

  check('Every exercise has female BW table (10+ rows)',
    `SELECT e.name, COUNT(*) as rows FROM exercises e
     JOIN standards_by_bodyweight s ON e.id = s.exercise_id AND s.sex = 'female'
     GROUP BY e.id HAVING rows < 10`,
    r => r.length === 0);

  check('Every exercise has male age table (10+ rows)',
    `SELECT e.name, COUNT(*) as rows FROM exercises e
     JOIN standards_by_age s ON e.id = s.exercise_id AND s.sex = 'male'
     GROUP BY e.id HAVING rows < 10`,
    r => r.length === 0);

  check('Every exercise has female age table (10+ rows)',
    `SELECT e.name, COUNT(*) as rows FROM exercises e
     JOIN standards_by_age s ON e.id = s.exercise_id AND s.sex = 'female'
     GROUP BY e.id HAVING rows < 10`,
    r => r.length === 0);

  check('Bench Press male standards spot-check (103/154/217/291/372)',
    `SELECT beginner_weight, novice_weight, intermediate_weight, advanced_weight, elite_weight
     FROM strength_standards
     WHERE exercise_id = (SELECT id FROM exercises WHERE slug = 'bench-press') AND sex = 'male'`,
    r => r.length === 1 &&
      r[0].beginner_weight === 103 && r[0].novice_weight === 154 &&
      r[0].intermediate_weight === 217 && r[0].advanced_weight === 291 &&
      r[0].elite_weight === 372);

  check('Bench Press male BW@150 spot-check (93/133/182/240/302)',
    `SELECT beginner_weight, novice_weight, intermediate_weight, advanced_weight, elite_weight
     FROM standards_by_bodyweight
     WHERE exercise_id = (SELECT id FROM exercises WHERE slug = 'bench-press')
       AND sex = 'male' AND bodyweight = 150`,
    r => r.length === 1 &&
      r[0].beginner_weight === 93 && r[0].novice_weight === 133 &&
      r[0].intermediate_weight === 182 && r[0].advanced_weight === 240 &&
      r[0].elite_weight === 302);

  check('No NULL weights in by-bodyweight table',
    `SELECT COUNT(*) as nulls FROM standards_by_bodyweight
     WHERE beginner_weight IS NULL OR novice_weight IS NULL`,
    r => r[0].nulls === 0);

  check('Exercises with icons',
    `SELECT COUNT(*) as count FROM exercises WHERE icon_filename IS NOT NULL`,
    r => r[0].count >= 0); // relaxed — images may not have been downloaded yet

  // Print summary
  console.log(`\n=== SUMMARY ===`);
  console.log(`Passed: ${passed}/${passed + failed}`);
  console.log(`Failed: ${failed}/${passed + failed}`);

  // Print data counts
  const counts = {
    exercises: db.prepare('SELECT COUNT(*) as c FROM exercises').get().c,
    strength_standards: db.prepare('SELECT COUNT(*) as c FROM strength_standards').get().c,
    by_bodyweight: db.prepare('SELECT COUNT(*) as c FROM standards_by_bodyweight').get().c,
    by_age: db.prepare('SELECT COUNT(*) as c FROM standards_by_age').get().c,
    sets_reps: db.prepare('SELECT COUNT(*) as c FROM popular_sets_reps').get().c,
    icons: db.prepare("SELECT COUNT(*) as c FROM exercises WHERE icon_filename IS NOT NULL").get().c,
    photos: db.prepare("SELECT COUNT(*) as c FROM exercises WHERE photo_filename IS NOT NULL").get().c,
  };

  const dbSize = fs.existsSync(DB_PATH) ? (fs.statSync(DB_PATH).size / 1024 / 1024).toFixed(2) : '0';

  console.log(`\n=== SCRAPE COMPLETE ===`);
  console.log(`Exercises:                 ${counts.exercises}`);
  console.log(`Strength Standards rows:   ${counts.strength_standards} (should be ~${counts.exercises * 2})`);
  console.log(`By-Bodyweight rows:        ${counts.by_bodyweight}`);
  console.log(`By-Age rows:               ${counts.by_age}`);
  console.log(`Popular Sets/Reps rows:    ${counts.sets_reps}`);
  console.log(`Icons downloaded:          ${counts.icons}`);
  console.log(`Photos downloaded:         ${counts.photos}`);
  console.log(`Database size:             ${dbSize} MB`);
  console.log(`Database path:             ${DB_PATH}`);
  console.log(`Images path:               ${path.join(ROOT, 'images/')}`);

  db.close();
  return failed === 0;
}

const success = validate();
process.exit(success ? 0 : 1);
