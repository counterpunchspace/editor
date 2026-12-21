// Renders the handbook animations (WebP) and stills (PNG), light and dark.
// Scenes live in anims.js and statics.js; the shared style is kit.js.
//
// Usage (from the editor repo root):
//   node scripts/handbook-visuals/render.mjs                 render everything
//   node scripts/handbook-visuals/render.mjs --only pen      only scenes whose name contains "pen"
//   node scripts/handbook-visuals/render.mjs --mode dark     one theme only
//   node scripts/handbook-visuals/render.mjs --sheet         review contact sheets in a temp folder
//
// Needs the webapp's Playwright (npm install in webapp/) and img2webp (brew install webp).
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');
const DOCS = path.join(REPO, 'documentation');
const { chromium } = await import(pathToFileURL(path.join(REPO, 'webapp/node_modules/playwright/index.mjs')).href);
const SRC = ['kit.js', 'anims.js', 'statics.js'].map((f) => fs.readFileSync(path.join(HERE, f), 'utf8')).join('\n;\n');
const args = process.argv.slice(2);
const SHEET = args.includes('--sheet');
const onlyIdx = args.indexOf('--only');
const ONLY = onlyIdx >= 0 ? args[onlyIdx + 1].split(',') : null;
const modeIdx = args.indexOf('--mode');
const MODES = modeIdx >= 0 ? [args[modeIdx + 1]] : ['light', 'dark'];
const FPS = 24;

const browser = await chromium.launch();
const page = await browser.newPage();
page.on('pageerror', (e) => { console.error('PAGE ERROR', e.message); process.exitCode = 1; });
await page.setContent(`<!doctype html><html><body style="margin:0"><canvas id="c"></canvas><script>${SRC}</script></body></html>`);
const metas = await page.evaluate(() => Object.entries(SCENES).map(([name, s]) => ({ name, W: s.W, H: s.H, dur: s.dur || 0 })));

const frame = async (name, mode, t, scale) => {
  const url = await page.evaluate(({ name, mode, t, scale }) => window.renderFrame(name, mode, t, scale), { name, mode, t, scale });
  return Buffer.from(url.split(',')[1], 'base64');
};

for (const m of metas) {
  if (ONLY && !ONLY.some((o) => m.name.includes(o))) continue;
  for (const mode of MODES) {
    const suffix = mode === 'dark' ? '-dark' : '';
    if (SHEET) {
      const dir = path.join(os.tmpdir(), 'handbook-visual-sheets'); fs.mkdirSync(dir, { recursive: true });
      const times = m.dur ? Array.from({ length: 12 }, (_, i) => 0.4 + (i * (m.dur - 0.9)) / 11) : [0];
      const tiles = [];
      for (const t of times) tiles.push((await frame(m.name, mode, t, 1)).toString('base64'));
      const cols = m.dur ? 4 : 1;
      await page.evaluate(({ tiles, cols, W, H, times }) => new Promise((res) => {
        const rows = Math.ceil(tiles.length / cols);
        const c = document.createElement('canvas'); c.width = cols * W; c.height = rows * (H + 18);
        const x = c.getContext('2d'); x.fillStyle = '#888'; x.fillRect(0, 0, c.width, c.height);
        let n = 0;
        tiles.forEach((b, i) => {
          const img = new Image();
          img.onload = () => {
            x.drawImage(img, (i % cols) * W, Math.floor(i / cols) * (H + 18) + 18);
            x.fillStyle = '#fff'; x.font = '12px monospace'; x.fillText('t=' + times[i].toFixed(2), (i % cols) * W + 6, Math.floor(i / cols) * (H + 18) + 13);
            if (++n === tiles.length) { window.__sheet = c.toDataURL('image/png'); res(); }
          };
          img.src = 'data:image/png;base64,' + b;
        });
      }), { tiles, cols, W: m.W, H: m.H, times });
      const url = await page.evaluate(() => window.__sheet);
      const out = path.join(dir, m.name.replace(/\//g, '__') + suffix + '.png');
      fs.writeFileSync(out, Buffer.from(url.split(',')[1], 'base64'));
      console.log('sheet', out);
      continue;
    }
    if (!m.dur) {
      const out = path.join(DOCS, m.name + suffix + '.png');
      fs.writeFileSync(out, await frame(m.name, mode, 0, 2));
      console.log('png ', out);
      continue;
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cp2-'));
    const n = Math.round(m.dur * FPS);
    const cmd = ['-loop', '0'];
    for (let i = 0; i < n; i++) {
      const fp = path.join(tmp, `f${String(i).padStart(4, '0')}.png`);
      fs.writeFileSync(fp, await frame(m.name, mode, i / FPS, 1.5));
      cmd.push('-d', String(Math.round(1000 / FPS)), '-lossy', '-q', '82', '-m', '4', fp);
    }
    const out = path.join(DOCS, m.name + suffix + '.webp');
    cmd.push('-o', out);
    execFileSync('img2webp', cmd, { stdio: 'ignore' });
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('webp', out, Math.round(fs.statSync(out).size / 1024) + ' KB');
  }
}
await browser.close();
