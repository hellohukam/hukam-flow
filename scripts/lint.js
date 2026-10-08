/**
 * Hukam Flow - Linter & Verification Script
 * Validates JS syntax, JSON files, Manifest V3 schema, and i18n locales.
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

let errors = 0;

function report(status, msg) {
  const icon = status === 'ok' ? '✓' : '✗';
  console.log(`[${icon}] ${msg}`);
  if (status !== 'ok') errors++;
}

console.log('=== Hukam Flow Lint & Validation ===\n');

// 1. Validate JavaScript files syntax
const jsFiles = ['background.js', 'content.js', 'page_hook.js', 'popup.js'];
jsFiles.forEach(file => {
  try {
    const fullPath = path.resolve(__dirname, '..', file);
    if (!fs.existsSync(fullPath)) {
      report('fail', `Missing JavaScript file: ${file}`);
      return;
    }
    execSync(`node --check "${fullPath}"`, { stdio: 'pipe' });
    report('ok', `JavaScript Syntax: ${file}`);
  } catch (err) {
    report('fail', `Syntax error in ${file}: ${err.message}`);
  }
});

// 2. Validate JSON files
const jsonFiles = [
  'manifest.json',
  '_locales/en/messages.json',
  '_locales/es/messages.json',
  '_locales/pt_BR/messages.json'
];

const parsedJson = {};
jsonFiles.forEach(file => {
  try {
    const fullPath = path.resolve(__dirname, '..', file);
    if (!fs.existsSync(fullPath)) {
      report('fail', `Missing JSON file: ${file}`);
      return;
    }
    const content = fs.readFileSync(fullPath, 'utf8');
    parsedJson[file] = JSON.parse(content);
    report('ok', `JSON Syntax: ${file}`);
  } catch (err) {
    report('fail', `JSON parse error in ${file}: ${err.message}`);
  }
});

// 3. Validate Manifest V3 requirements
if (parsedJson['manifest.json']) {
  const manifest = parsedJson['manifest.json'];
  if (manifest.manifest_version === 3) {
    report('ok', 'Manifest version is 3 (MV3 compliant)');
  } else {
    report('fail', `Expected manifest_version 3, got: ${manifest.manifest_version}`);
  }

  if (manifest.background && manifest.background.service_worker === 'background.js') {
    report('ok', 'Background service worker configured correctly');
  } else {
    report('fail', 'Invalid background service worker configuration');
  }

  if (manifest.side_panel && manifest.side_panel.default_path === 'popup.html') {
    report('ok', 'Side panel configuration points to popup.html');
  } else {
    report('fail', 'Invalid side panel configuration');
  }
}

// 4. Validate i18n locales
const htmlPath = path.resolve(__dirname, '..', 'popup.html');
const popupJsPath = path.resolve(__dirname, '..', 'popup.js');

if (fs.existsSync(htmlPath) && fs.existsSync(popupJsPath)) {
  const html = fs.readFileSync(htmlPath, 'utf8');
  const popupJs = fs.readFileSync(popupJsPath, 'utf8');

  const htmlMatches = html.match(/data-i18n(-placeholder)?="([^"]+)"/g) || [];
  const htmlKeys = htmlMatches.map(m => m.split('="')[1].slice(0, -1));

  const jsMatches = popupJs.match(/i18n\("([^"]+)"/g) || [];
  const jsKeys = jsMatches.map(m => m.slice(6, -1));

  const requiredKeys = new Set([...htmlKeys, ...jsKeys]);

  ['en', 'es', 'pt_BR'].forEach(lang => {
    const key = `_locales/${lang}/messages.json`;
    const localeData = parsedJson[key];
    if (!localeData) return;

    const available = new Set(Object.keys(localeData));
    const missing = [...requiredKeys].filter(k => !available.has(k));

    if (missing.length === 0) {
      report('ok', `Locale [${lang}] has all ${requiredKeys.size} required UI keys`);
    } else {
      report('fail', `Locale [${lang}] is missing keys: ${missing.join(', ')}`);
    }
  });
}

// 5. Ensure no hardcoded absolute local filesystem paths in source code
const allSource = [
  ...jsFiles.map(f => ({ name: f, content: fs.readFileSync(path.resolve(__dirname, '..', f), 'utf8') })),
  { name: 'popup.html', content: fs.readFileSync(path.resolve(__dirname, '..', 'popup.html'), 'utf8') }
];

allSource.forEach(src => {
  if (src.content.includes('C:\\Users\\') || src.content.includes('/Users/')) {
    report('fail', `Found hardcoded absolute filesystem path in ${src.name}`);
  } else {
    report('ok', `No hardcoded local filesystem paths in ${src.name}`);
  }
});

console.log(`\nLint completed with ${errors} error(s).`);
process.exit(errors === 0 ? 0 : 1);
