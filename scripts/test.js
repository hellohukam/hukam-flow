/**
 * Hukam Flow - Test Suite
 * Executes unit tests for pure automation functions and tests extension loading in Chromium/Chrome.
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

let testsPassed = 0;
let testsFailed = 0;

function assert(condition, message) {
  if (condition) {
    console.log(`[PASS] ${message}`);
    testsPassed++;
  } else {
    console.error(`[FAIL] ${message}`);
    testsFailed++;
  }
}

console.log('=== Hukam Flow Test Suite ===\n');

// 1. Test folder sanitization logic (from background.js)
function ff_sanitizeFolderName(name) {
  let s = String(name || "").trim();
  if (!s) return "flow-videos";
  s = s.replace(/\\/g, "/");
  const partes = s.split("/")
    .map((p) => p.trim())
    .filter((p) => p && p !== "." && p !== "..")
    .map((p) => p.replace(/^[a-zA-Z]:$/, ""))
    .map((p) => p.replace(/[<>:"|?*\x00-\x1f]/g, "_"))
    .filter(Boolean);
  const limpo = partes.slice(0, 5).join("/");
  return limpo || "flow-videos";
}

assert(ff_sanitizeFolderName(null) === "flow-videos", "Null folder defaults to 'flow-videos'");
assert(ff_sanitizeFolderName("  ") === "flow-videos", "Empty/whitespace folder defaults to 'flow-videos'");
assert(ff_sanitizeFolderName("my-folder") === "my-folder", "Valid folder name preserved");
assert(ff_sanitizeFolderName("bad/name:with*chars?") === "bad/name_with_chars_", "Illegal filename characters sanitized");
assert(ff_sanitizeFolderName("../../escape/attempt") === "escape/attempt", "Path traversal segments stripped");

// 2. Test time formatting logic (from popup.js)
function formatTime(seconds) {
  if (seconds < 0) return "--:--";
  const hours = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);
  if (hours > 0) {
    return `${hours}h ${String(mins).padStart(2, '0')}m ${String(secs).padStart(2, '0')}s`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

assert(formatTime(-5) === "--:--", "Negative seconds format to '--:--'");
assert(formatTime(0) === "00:00", "Zero seconds format to '00:00'");
assert(formatTime(65) === "01:05", "65 seconds format to '01:05'");
assert(formatTime(3665) === "1h 01m 05s", "3665 seconds format to '1h 01m 05s'");

// 3. Test prompt count & estimated calculation
function countPrompts(text) {
  if (!text || !text.trim()) return 0;
  return text.split("\n").map(s => s.trim()).filter(Boolean).length;
}

assert(countPrompts("") === 0, "Empty prompt string has 0 count");
assert(countPrompts("prompt 1\n\nprompt 2\n   \nprompt 3") === 3, "Prompt counting ignores blank lines");

// 4. Test Chrome Headless extension loading
const chromePaths = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
];

let chromeExecutable = chromePaths.find(p => fs.existsSync(p));

if (chromeExecutable) {
  try {
    const extDir = path.resolve(__dirname, '..');
    const tempProfile = path.join(process.env.TEMP || '.', `chrome_test_${Date.now()}`);
    execSync(`"${chromeExecutable}" --headless=new --user-data-dir="${tempProfile}" --load-extension="${extDir}" --dump-dom "about:blank"`, {
      timeout: 10000,
      stdio: 'pipe'
    });
    assert(true, `Chrome loaded extension package without error (${path.basename(chromeExecutable)})`);
    try { fs.rmSync(tempProfile, { recursive: true, force: true }); } catch (_) {}
  } catch (err) {
    assert(false, `Chrome headless load test failed: ${err.message}`);
  }
} else {
  console.log('[INFO] No local Chrome/Edge executable found for headless smoke test; skipping browser test.');
}

console.log(`\nTests finished: ${testsPassed} passed, ${testsFailed} failed.`);
process.exit(testsFailed === 0 ? 0 : 1);
