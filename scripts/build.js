/**
 * Hukam Flow - Extension Packaging & Build Script
 * Verifies code quality, compiles assets, and creates release ZIP package in dist/
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

console.log('=== Hukam Flow Build & Package ===\n');

// 1. Run Lint
console.log('Step 1: Running Linter...');
try {
  execSync('node scripts/lint.js', { stdio: 'inherit' });
} catch (e) {
  console.error('\nBuild aborted: Lint errors detected.');
  process.exit(1);
}

// 2. Run Tests
console.log('\nStep 2: Running Automated Tests...');
try {
  execSync('node scripts/test.js', { stdio: 'inherit' });
} catch (e) {
  console.error('\nBuild aborted: Tests failed.');
  process.exit(1);
}

// 3. Read version from manifest.json
const rootDir = path.resolve(__dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, 'manifest.json'), 'utf8'));
const version = manifest.version || '1.0.0';

// 4. Prepare dist folder
const distDir = path.join(rootDir, 'dist');
if (!fs.existsSync(distDir)) {
  fs.mkdirSync(distDir, { recursive: true });
}

const zipName = `hukam-flow-v${version}.zip`;
const zipPath = path.join(distDir, zipName);

if (fs.existsSync(zipPath)) {
  fs.unlinkSync(zipPath);
}

console.log(`\nStep 3: Creating release archive: dist/${zipName}...`);

// Release files and folders to include
const releaseEntries = [
  'manifest.json',
  'background.js',
  'content.js',
  'page_hook.js',
  'popup.html',
  'popup.css',
  'popup.js',
  'icon16.png',
  'icon48.png',
  'icon128.png',
  '_locales',
  'images'
];

// Check all entries exist
releaseEntries.forEach(entry => {
  const p = path.join(rootDir, entry);
  if (!fs.existsSync(p)) {
    console.warn(`Warning: Entry ${entry} not found.`);
  }
});

// Use PowerShell Compress-Archive
try {
  const fileList = releaseEntries
    .filter(e => fs.existsSync(path.join(rootDir, e)))
    .map(e => `'${e}'`)
    .join(', ');

  const psCmd = `powershell -NoProfile -Command "Set-Location '${rootDir}'; Compress-Archive -Path ${fileList} -DestinationPath '${zipPath}' -Force"`;
  execSync(psCmd, { stdio: 'inherit' });

  const stats = fs.statSync(zipPath);
  const sizeKb = (stats.size / 1024).toFixed(1);
  console.log(`\n✓ Successfully created dist/${zipName} (${sizeKb} KB)`);
  console.log('Build complete and production-ready.');
} catch (err) {
  console.error(`Build packaging failed: ${err.message}`);
  process.exit(1);
}
