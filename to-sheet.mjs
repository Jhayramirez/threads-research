// Merges communities.csv files from runs/* and output/, then appends communities not yet in the Google Sheet.
// Usage: node to-sheet.mjs <sheet-url> [startCell=A2]
import { chromium } from 'playwright-core';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import { parseCsv, readAllCommunities } from './csv.mjs';

const [sheetUrl, startCell = 'A2'] = process.argv.slice(2);

const merged = new Map();
for (const r of readAllCommunities()) {
  if (!r.tag_id || r.type !== 'community') continue;
  const m = merged.get(r.tag_id) ?? { name: r.community, members: '', posts: 0, cats: new Set() };
  m.posts = Math.max(m.posts, Number(r.posts_seen) || 0);
  if (r.members) m.members = r.members;
  for (const c of (r.seed_categories || r.categories || '').split(' | ')) if (c) m.cats.add(c.replace(/\(\d+\)$/, ''));
  merged.set(r.tag_id, m);
}

const fmt = n => n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}K` : String(n);
const rows = [...merged.entries()]
  .sort((a, b) => (Number(b[1].members) || 0) - (Number(a[1].members) || 0) || b[1].posts - a[1].posts)
  .map(([id, m]) => [
    m.name,
    `https://www.threads.com/search?q=${encodeURIComponent(m.name)}&serp_type=tags&tag_id=${id}`,
    [m.members ? `${fmt(Number(m.members))} members` : null, `found via: ${[...m.cats].join(', ')}`, `${m.posts} posts seen`].filter(Boolean).join(' | '),
  ]);
console.log(`${rows.length} communities found in total`);
if (!sheetUrl) process.exit(0);

const LOCK = 'output/.sheet-lock';
try { fs.mkdirSync(LOCK); } catch {
  if (Date.now() - fs.statSync(LOCK).mtimeMs < 10 * 60 * 1000) { console.log('another sheet update is running, skipping'); process.exit(0); }
}
process.on('exit', () => fs.rmSync(LOCK, { recursive: true, force: true }));

const browser = await chromium.connectOverCDP('http://localhost:9222');
const ctx = browser.contexts()[0];
for (const p of ctx.pages()) if (p.url().includes('docs.google.com')) await p.close();
const page = await ctx.newPage();
await page.goto(sheetUrl, { waitUntil: 'domcontentloaded', timeout: 90000 });
await page.waitForSelector('#t-name-box', { timeout: 60000 });
await page.waitForTimeout(3000);

async function goTo(range) {
  if (await page.isVisible('.modal-dialog-buttons button')) await page.click('.modal-dialog-buttons button');
  await page.waitForSelector('.modal-dialog-bg', { state: 'hidden', timeout: 30000 }).catch(() => {});
  await page.click('#t-name-box', { force: true });
  await page.keyboard.press('Meta+A');
  await page.keyboard.type(range);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(800);
}

// Append-only: read what is already in the sheet and never overwrite or delete it.
const [, sheetId] = sheetUrl.match(/\/d\/([^/]+)/);
const gid = sheetUrl.match(/gid=(\d+)/)?.[1] ?? '0';
const existingCsv = await page.evaluate(async u => (await fetch(u, { credentials: 'include' })).text(),
  `https://docs.google.com/spreadsheets/d/${sheetId}/gviz/tq?tqx=out:csv&gid=${gid}&range=A1:C`);
const existing = parseCsv(existingCsv).map(r => Object.values(r));
const startRow = Number(startCell.match(/\d+/)[0]);
let lastFilled = startRow - 1;
existing.forEach((r, i) => { if (r.some(v => v.trim())) lastFilled = i + 2; });
const haveIds = new Set(existing.map(r => r[1]?.match(/tag_id=(\d+)/)?.[1]).filter(Boolean));
const haveNames = new Set(existing.map(r => r[0]?.trim().toLowerCase()).filter(Boolean));
const fresh = rows.filter(r => !haveIds.has(r[1].match(/tag_id=(\d+)/)[1]) && !haveNames.has(r[0].trim().toLowerCase()));
console.log(`${existing.length} rows already in sheet, ${fresh.length} new to append at row ${lastFilled + 1}`);
if (!fresh.length) { await page.close(); await browser.close(); process.exit(0); }

execSync('pbcopy', { input: fresh.map(r => r.join('\t')).join('\n') });
await goTo(`A${lastFilled + 1}`);
await page.keyboard.press('Meta+V');
await page.waitForTimeout(5000);
await page.screenshot({ path: 'output/sheet-after.png' });
await page.waitForTimeout(3000);
await page.close();
await browser.close();
console.log('Pasted. Screenshot: output/sheet-after.png');
