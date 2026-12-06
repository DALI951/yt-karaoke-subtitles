const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

test('repository contains no embedded API keys or personal local paths', () => {
  const forbidden = [
    /AQ\.[A-Za-z0-9_-]{20,}/,
    /AIza[0-9A-Za-z_-]{35}/,
    /gsk_[A-Za-z0-9]{20,}/,
    /sk-proj-[A-Za-z0-9_-]{20,}/,
    /C:[/\\]Users[/\\]/i,
    /minod9349|ddalilo060|powerpme/i,
  ];
  for (const file of walk(ROOT)) {
    if (path.extname(file) === '.png') continue;
    if (path.resolve(file) === path.resolve(__filename)) continue;
    const text = fs.readFileSync(file, 'utf8');
    for (const rx of forbidden) {
      assert.equal(
        rx.test(text),
        false,
        `Forbidden pattern ${rx} matched in ${path.relative(ROOT, file)}`
      );
    }
  }
});

test('popup exposes first-launch API key gate and manifest version is valid', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.version, '1.0.1');

  const html = fs.readFileSync(path.join(ROOT, 'src', 'popup.html'), 'utf8');
  assert.match(html, /id="apiKeyGate"/);
  assert.match(html, /id="gateApiKeyInput"/);
  assert.match(html, /id="gatePasteBtn"/);
  assert.match(html, /id="gateSaveTestBtn"/);
});
