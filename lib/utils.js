const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const ROOT = path.resolve(__dirname, '..');
const DB_PATH = path.join(ROOT, 'exercise_database.sqlite');
const PROGRESS_PATH = path.join(ROOT, 'scrape_progress.json');
const ERROR_LOG_PATH = path.join(ROOT, 'scrape_errors.log');

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function retry(fn, maxAttempts = 3, baseDelay = 2000) {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (attempt < maxAttempts) {
        const delay = baseDelay * Math.pow(2, attempt - 1);
        console.log(`  Retry ${attempt}/${maxAttempts} in ${delay}ms: ${err.message}`);
        await sleep(delay);
      }
    }
  }
  throw lastError;
}

function logError(slug, phase, error) {
  const line = `[${new Date().toISOString()}] [${phase}] ${slug}: ${error.message || error}\n`;
  fs.appendFileSync(ERROR_LOG_PATH, line);
}

function loadProgress() {
  try {
    return JSON.parse(fs.readFileSync(PROGRESS_PATH, 'utf-8'));
  } catch {
    return { collected: false, scraped: [], imagesDone: [] };
  }
}

function saveProgress(data) {
  fs.writeFileSync(PROGRESS_PATH, JSON.stringify(data, null, 2));
}

function getDb() {
  const db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  db.exec(`
    CREATE TABLE IF NOT EXISTS exercises (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      equipment_category TEXT NOT NULL,
      body_part TEXT,
      total_lifts INTEGER,
      icon_filename TEXT,
      photo_filename TEXT,
      description TEXT,
      form_tips TEXT
    );

    CREATE TABLE IF NOT EXISTS strength_standards (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      exercise_id INTEGER NOT NULL REFERENCES exercises(id),
      sex TEXT NOT NULL CHECK(sex IN ('male', 'female')),
      beginner_weight REAL NOT NULL,
      novice_weight REAL NOT NULL,
      intermediate_weight REAL NOT NULL,
      advanced_weight REAL NOT NULL,
      elite_weight REAL NOT NULL,
      beginner_ratio REAL,
      novice_ratio REAL,
      intermediate_ratio REAL,
      advanced_ratio REAL,
      elite_ratio REAL,
      UNIQUE(exercise_id, sex)
    );

    CREATE TABLE IF NOT EXISTS standards_by_bodyweight (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      exercise_id INTEGER NOT NULL REFERENCES exercises(id),
      sex TEXT NOT NULL CHECK(sex IN ('male', 'female')),
      bodyweight INTEGER NOT NULL,
      beginner_weight REAL NOT NULL,
      novice_weight REAL NOT NULL,
      intermediate_weight REAL NOT NULL,
      advanced_weight REAL NOT NULL,
      elite_weight REAL NOT NULL,
      UNIQUE(exercise_id, sex, bodyweight)
    );

    CREATE TABLE IF NOT EXISTS standards_by_age (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      exercise_id INTEGER NOT NULL REFERENCES exercises(id),
      sex TEXT NOT NULL CHECK(sex IN ('male', 'female')),
      age INTEGER NOT NULL,
      beginner_weight REAL NOT NULL,
      novice_weight REAL NOT NULL,
      intermediate_weight REAL NOT NULL,
      advanced_weight REAL NOT NULL,
      elite_weight REAL NOT NULL,
      UNIQUE(exercise_id, sex, age)
    );

    CREATE TABLE IF NOT EXISTS popular_sets_reps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      exercise_id INTEGER NOT NULL REFERENCES exercises(id),
      sex TEXT NOT NULL CHECK(sex IN ('male', 'female')),
      rank INTEGER NOT NULL,
      sets INTEGER NOT NULL,
      reps INTEGER NOT NULL,
      percent REAL NOT NULL,
      workout_count INTEGER,
      UNIQUE(exercise_id, sex, rank)
    );

    CREATE INDEX IF NOT EXISTS idx_standards_exercise ON strength_standards(exercise_id);
    CREATE INDEX IF NOT EXISTS idx_bw_exercise ON standards_by_bodyweight(exercise_id, sex);
    CREATE INDEX IF NOT EXISTS idx_age_exercise ON standards_by_age(exercise_id, sex);
    CREATE INDEX IF NOT EXISTS idx_sets_exercise ON popular_sets_reps(exercise_id, sex);
  `);

  return db;
}

function parseLb(text) {
  if (!text) return null;
  const num = parseFloat(text.replace(/[^0-9.\-]/g, ''));
  return isNaN(num) ? null : num;
}

function parseRatio(text) {
  if (!text) return null;
  const num = parseFloat(text.replace(/[^0-9.\-]/g, ''));
  return isNaN(num) ? null : num;
}

async function createBrowserContext(chromium) {
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    locale: 'en-US',
  });

  // Block ads, analytics, and images to speed up scraping
  await context.route('**/*.{woff,woff2}', route => route.abort());
  await context.route('**/ads**', route => route.abort());
  await context.route('**googlesyndication**', route => route.abort());
  await context.route('**doubleclick**', route => route.abort());
  await context.route('**fuseplatform**', route => route.abort());
  await context.route('**google-analytics**', route => route.abort());
  await context.route('**googletagmanager**', route => route.abort());
  await context.route('**facebook.net**', route => route.abort());
  await context.route('**stackadapt**', route => route.abort());

  return { browser, context };
}

module.exports = {
  sleep,
  retry,
  logError,
  loadProgress,
  saveProgress,
  getDb,
  parseLb,
  parseRatio,
  createBrowserContext,
  ROOT,
  DB_PATH,
};
