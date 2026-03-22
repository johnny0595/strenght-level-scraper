const fs = require('fs');
const path = require('path');
const { sleep, logError, loadProgress, saveProgress, getDb, ROOT } = require('./lib/utils');

const ICONS_DIR = path.join(ROOT, 'images', 'icons');
const PHOTOS_DIR = path.join(ROOT, 'images', 'photos');
const EXERCISES_JSON = path.join(ROOT, 'exercises.json');

async function downloadImage(url, filepath) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} for ${url}`);
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  fs.writeFileSync(filepath, buffer);
}

async function downloadImages() {
  const exercises = JSON.parse(fs.readFileSync(EXERCISES_JSON, 'utf-8'));
  const progress = loadProgress();
  const db = getDb();

  // Ensure directories exist
  fs.mkdirSync(ICONS_DIR, { recursive: true });
  fs.mkdirSync(PHOTOS_DIR, { recursive: true });

  const total = exercises.length;
  let iconCount = 0;
  let photoCount = 0;
  let failCount = 0;

  for (let i = 0; i < total; i++) {
    const { slug } = exercises[i];

    if (progress.imagesDone && progress.imagesDone.includes(slug)) {
      // Count existing files
      if (fs.existsSync(path.join(ICONS_DIR, `${slug}.png`))) iconCount++;
      if (fs.existsSync(path.join(PHOTOS_DIR, `${slug}.jpg`))) photoCount++;
      continue;
    }

    let iconFile = null;
    let photoFile = null;

    // Download icon
    try {
      const iconUrl = `https://static.strengthlevel.com/images/exercises/${slug}/icons/${slug}-icon-128.png`;
      const iconPath = path.join(ICONS_DIR, `${slug}.png`);
      await downloadImage(iconUrl, iconPath);
      iconFile = `${slug}.png`;
      iconCount++;
    } catch (err) {
      logError(slug, 'icon-download', err);
    }

    // Download photo
    try {
      const photoUrl = `https://static.strengthlevel.com/images/exercises/${slug}/${slug}-800.jpg`;
      const photoPath = path.join(PHOTOS_DIR, `${slug}.jpg`);
      await downloadImage(photoUrl, photoPath);
      photoFile = `${slug}.jpg`;
      photoCount++;
    } catch (err) {
      logError(slug, 'photo-download', err);
    }

    // Update database
    db.prepare(`
      UPDATE exercises SET icon_filename = ?, photo_filename = ? WHERE slug = ?
    `).run(iconFile, photoFile, slug);

    if (!progress.imagesDone) progress.imagesDone = [];
    progress.imagesDone.push(slug);

    if (i % 20 === 0) {
      saveProgress(progress);
      console.log(`[${i + 1}/${total}] Icons: ${iconCount}, Photos: ${photoCount}`);
    }

    await sleep(200);
  }

  saveProgress(progress);
  db.close();

  console.log(`\n=== IMAGE DOWNLOAD COMPLETE ===`);
  console.log(`Icons:  ${iconCount}/${total}`);
  console.log(`Photos: ${photoCount}/${total}`);
  console.log(`Failed: ${failCount}`);
}

downloadImages().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
