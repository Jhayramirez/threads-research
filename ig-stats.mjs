// Estimates the gender split of commenters on an Instagram page's recent posts.
// Each comment is saved with username, display name, comment text, and a gender guess.
//
// Usage: node ig-stats.mjs <page> [--posts 10] [--max-comments 2000] [--target 1500]
//   [--target-male 1500] [--resume] [--days 14] [--stale-posts 6]
//   <page> can be a handle or a profile URL.
//   --target keeps opening posts until that many unique commenters are counted.
//   --target-male stops at that many unique male commenters.
//   --resume continues the latest run for this page, skipping posts already captured.
//   --days keeps only comments written in the last N days; older posts are still scanned,
//   but the run stops after --stale-posts posts in a row with no recent comments.
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { parseCsv, uniqueUsernames, toHandle } from './csv.mjs';

const { getGender } = createRequire(import.meta.url)('gender-detection-from-name');

const [rawHandle, ...rest] = process.argv.slice(2);
const handle = toHandle(rawHandle);
if (!handle) { console.log('usage: node ig-stats.mjs <page> [--posts 10] [--max-comments 2000] [--target 1500] [--target-male 1500] [--resume] [--days 14]'); process.exit(1); }
const args = Object.fromEntries(rest.join(' ').split('--').filter(Boolean).map(s => s.trim().split(/\s+/)));
const TARGET = Number(args.target ?? 0);
const TARGET_MALE = Number(args['target-male'] ?? 0);
const RESUME = process.argv.includes('--resume');
const POSTS = Number(args.posts ?? ((TARGET_MALE || TARGET) ? 200 : 10));
const MAX_COMMENTS = Number(args['max-comments'] ?? 2000);
const DAYS = Number(args.days ?? 0);
const STALE_POSTS = Number(args['stale-posts'] ?? 6);
const cutoffSec = DAYS ? Date.now() / 1000 - DAYS * 86400 : 0;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const jitter = (a, b) => sleep(a + Math.random() * (b - a));

// One-time key: IDs are consistent within this run (so unique commenters can be counted) but cannot be reversed.
const runKey = crypto.randomBytes(32);
const anonId = pk => crypto.createHmac('sha256', runKey).update(String(pk)).digest('hex').slice(0, 12);

const LANGS = ['en', 'es', 'fr', 'it', 'de'];
function guessGender(fullName, username) {
  const candidates = [
    (fullName || '').normalize('NFKD').replace(/[^\p{L}\s]/gu, ' ').trim().split(/\s+/)[0],
    (username || '').replace(/[^a-z]/gi, ' ').trim().split(/\s+/)[0],
  ];
  for (const raw of candidates) {
    if (!raw || raw.length < 2) continue;
    const name = raw[0].toUpperCase() + raw.slice(1).toLowerCase();
    for (const lang of LANGS) {
      const g = getGender(name, lang);
      if (g === 'male' || g === 'female') return g;
    }
  }
  return 'unknown';
}

function latestRun(h) {
  const root = `ig-output/${h}`;
  if (!fs.existsSync(root)) return null;
  const runs = fs.readdirSync(root).filter(r => fs.existsSync(path.join(root, r, 'summary.json'))).sort();
  return runs.length ? path.join(root, runs.at(-1)) : null;
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const outDir = (RESUME && latestRun(handle)) || `ig-output/${handle}/${stamp}`;
fs.mkdirSync(`${outDir}/screenshots`, { recursive: true });

const browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
const page = await browser.contexts()[0].newPage();
await page.route('**/*', r => r.request().resourceType() === 'media' ? r.abort() : r.continue());

// Everything comes from responses Instagram loads itself while we click and scroll.
const media = new Map();
const comments = new Map();
page.on('response', async res => {
  const url = res.url();
  try {
    const cm = url.match(/\/api\/v1\/media\/(\d+)\/comments\//);
    if (cm) {
      const j = await res.json();
      const buf = comments.get(cm[1]) ?? { users: [], reported: 0, hasMore: true };
      buf.reported = j.comment_count ?? buf.reported;
      buf.hasMore = Boolean(j.has_more_comments || j.next_min_id);
      for (const c of j.comments || []) buf.users.push({
        pk: c.user?.pk,
        full_name: c.user?.full_name || '',
        username: c.user?.username || '',
        text: c.text || c.comment || '',
        comment_pk: c.pk,
        created_at: Number(c.created_at_utc ?? c.created_at ?? 0),
      });
      comments.set(cm[1], buf);
      return;
    }
    if (!url.includes('graphql')) return;
    const j = await res.json();
    const d = j?.data ?? {};
    const nodes = [
      ...(d.xdt_api__v1__feed__user_timeline_graphql_connection?.edges ?? []).map(e => e.node),
      ...(d.xdt_api__v1__media__shortcode__web_info?.items ?? []),
    ];
    for (const n of nodes) if (n?.code && !media.has(n.code)) media.set(n.code, n);
  } catch {}
});

await page.goto(`https://www.instagram.com/${handle}/`, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('a[href*="/p/"], a[href*="/reel/"]', { timeout: 30000 });
await page.waitForTimeout(3000);
const profileText = await page.evaluate(() => document.querySelector('header')?.innerText || '');
const followers = profileText.match(/([\d.,]+[KMB]?)\s+followers/i)?.[1] || '';

// Scrolls only the comment list inside the post dialog until enough comments have loaded.
async function scrollComments(mediaPk) {
  let stale = 0, last = -1;
  while (stale < 5) {
    const buf = comments.get(mediaPk);
    const n = buf?.users.length ?? 0;
    if (n >= MAX_COMMENTS || (buf && !buf.hasMore && n > 0 && stale >= 2)) break;
    stale = n === last ? stale + 1 : 0;
    last = n;
    await page.evaluate(() => {
      const dlg = document.querySelector('[role="dialog"]') || document;
      const list = [...dlg.querySelectorAll('ul, div')].find(e =>
        e.scrollHeight > e.clientHeight + 20 && /(auto|scroll)/.test(getComputedStyle(e).overflowY));
      if (list) list.scrollTop = list.scrollHeight;
      dlg.querySelector('svg[aria-label="Load more comments"]')?.closest('[role="button"], button')?.click();
      for (const b of dlg.querySelectorAll('[role="button"], button, span')) {
        if (/^view (hidden|more) comments/i.test(b.textContent.trim())) { (b.closest('[role="button"], button') || b).click(); break; }
      }
    });
    await jitter(1500, 2800);
  }
  const buf = comments.get(mediaPk) ?? { users: [], reported: 0 };
  return { users: buf.users.slice(0, MAX_COMMENTS), reported: buf.reported };
}

async function nextPost() {
  const next = page.locator('[role="dialog"] svg[aria-label="Next"]').first();
  if (!(await next.count())) return false;
  const before = page.url();
  await next.locator('xpath=ancestor::*[@role="button" or self::button][1]').click().catch(() => next.click({ force: true }));
  await page.waitForFunction(u => location.href !== u, before, { timeout: 15000 }).catch(() => {});
  return page.url() !== before;
}

const postRows = [], commenterRows = [];
const pageUnique = new Map();
const personKey = (username, fallback) => (username || fallback || '').toLowerCase();
const uniqueMales = () => [...pageUnique.values()].filter(g => g === 'male').length;
const hitLimit = () => (TARGET_MALE && uniqueMales() >= TARGET_MALE) || (TARGET && pageUnique.size >= TARGET);

const postsFile = `${outDir}/posts.csv`;
const commentersFile = `${outDir}/commenters.csv`;
if (RESUME && fs.existsSync(postsFile)) {
  postRows.push(...parseCsv(fs.readFileSync(postsFile, 'utf8')));
  if (fs.existsSync(commentersFile)) commenterRows.push(...parseCsv(fs.readFileSync(commentersFile, 'utf8')));
  for (const r of commenterRows) {
    const key = personKey(r.username, r.commenter_id);
    if (key && !pageUnique.has(key)) pageUnique.set(key, r.gender_guess);
  }
  console.log(`Resuming ${outDir}: ${postRows.length} posts, ${pageUnique.size} unique commenters, ${uniqueMales()} male`);
}
const doneCodes = new Set(postRows.map(r => r.post_url?.match(/\/(?:p|reel)\/([^/?]+)/)?.[1]).filter(Boolean));

const csvCell = v => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const writeCsv = (file, rows) => {
  if (!rows.length) return;
  const cols = Object.keys(rows[0]);
  fs.writeFileSync(file, [cols.join(','), ...rows.map(r => cols.map(c => csvCell(r[c])).join(','))].join('\n'));
};

// Written after every post so the dashboard can show live progress.
function saveProgress(status) {
  writeCsv(`${outDir}/posts.csv`, postRows);
  writeCsv(`${outDir}/commenters.csv`, commenterRows);
  const names = uniqueUsernames(commenterRows, 'male').join('\n');
  const txt = names ? names + '\n' : '';
  fs.writeFileSync(`${outDir}/usernames.txt`, txt);
  fs.writeFileSync(`ig-output/${handle}/usernames.txt`, txt);
  const total = { male: 0, female: 0, unknown: 0 };
  for (const g of pageUnique.values()) total[g]++;
  const known = total.male + total.female;
  const summary = {
    page: handle,
    followers,
    captured_at: new Date().toISOString(),
    posts_sampled: postRows.length,
    unique_commenters: pageUnique.size,
    ...total,
    male_pct_of_known: known ? +(100 * total.male / known).toFixed(1) : null,
    female_pct_of_known: known ? +(100 * total.female / known).toFixed(1) : null,
    unknown_pct_of_all: pageUnique.size ? +(100 * total.unknown / pageUnique.size).toFixed(1) : null,
  };
  fs.writeFileSync(`${outDir}/summary.json`, JSON.stringify({ ...summary, status, target: TARGET || null, target_male: TARGET_MALE || null, days: DAYS || null }, null, 2));
  return summary;
}
saveProgress('running');

const firstGrid = page.locator('a[href*="/p/"], a[href*="/reel/"]').first();
await firstGrid.click();

let sampled = 0, steps = 0, staleRun = 0, maleStall = 0, skipStreak = 0;
const maxSteps = POSTS + doneCodes.size + 20;
while (sampled < POSTS && steps++ < maxSteps && !hitLimit()) {
  await page.waitForURL(/\/(p|reel)\//, { timeout: 20000 }).catch(() => {});
  const code = page.url().match(/\/(?:p|reel)\/([^/?]+)/)?.[1];
  if (!code) { console.log('could not read post code, stopping'); break; }
  if (doneCodes.has(code)) {
    skipStreak++;
    console.log(`skip ${code} (already captured)`);
    if (skipStreak >= STALE_POSTS) { console.log('looping the same posts, stopping'); break; }
    if (!(await nextPost())) { console.log('no next post, stopping'); break; }
    continue;
  }
  skipStreak = 0;
  await page.waitForTimeout(2500);
  for (let w = 0; w < 20 && !media.has(code); w++) await sleep(500);
  const node = media.get(code);
  if (!node) {
    console.log(`post ${code}: media id not found, skipping`);
    staleRun++;
    if (staleRun >= STALE_POSTS) { console.log(`no usable posts in the last ${STALE_POSTS}, stopping`); break; }
  }
  else {
    const malesBefore = uniqueMales();
    const capturedAt = new Date().toISOString();
    await page.screenshot({ path: `${outDir}/screenshots/${String(postRows.length + 1).padStart(2, '0')}-${code}.png` });
    const { users, reported } = await scrollComments(String(node.pk));

    const seen = new Map();
    const seenComments = new Set();
    let recent = 0;
    for (const u of users) {
      if (!u.pk) continue;
      const commentKey = String(u.comment_pk || `${u.pk}:${u.text}`);
      if (seenComments.has(commentKey)) continue;
      seenComments.add(commentKey);
      if (cutoffSec && u.created_at && u.created_at < cutoffSec) continue;
      recent++;
      const id = anonId(u.pk);
      const key = personKey(u.username, id);
      const g = seen.get(key) ?? guessGender(u.full_name, u.username);
      if (!seen.has(key)) seen.set(key, g);
      if (!pageUnique.has(key)) pageUnique.set(key, g);
      commenterRows.push({
        username: u.username || '',
        name: u.full_name || '',
        comment: (u.text || '').replace(/\s+/g, ' ').trim(),
        commented_at: u.created_at ? new Date(u.created_at * 1000).toISOString() : '',
        post_code: code,
        gender_guess: g,
        commenter_id: id,
      });
    }
    users.length = 0;

    const counts = { male: 0, female: 0, unknown: 0 };
    for (const g of seen.values()) counts[g]++;
    const known = counts.male + counts.female;
    const row = {
      post_url: `https://www.instagram.com/p/${code}/`,
      owner: node.user?.username || node.owner?.username || '',
      posted_at: node.taken_at ? new Date(node.taken_at * 1000).toISOString() : '',
      captured_at: capturedAt,
      comments_reported: reported,
      comments_read: seenComments.size,
      recent_comments: recent,
      unique_commenters: seen.size,
      male: counts.male,
      female: counts.female,
      unknown: counts.unknown,
      male_pct_of_known: known ? +(100 * counts.male / known).toFixed(1) : '',
      female_pct_of_known: known ? +(100 * counts.female / known).toFixed(1) : '',
    };
    postRows.push(row);
    doneCodes.add(code);
    sampled++;
    saveProgress('running');
    const maleGoal = TARGET_MALE ? ` | males ${uniqueMales()}/${TARGET_MALE}` : '';
    const peopleGoal = TARGET ? `/${TARGET}` : '';
    const recentNote = DAYS ? ` | ${recent}/${seenComments.size} within ${DAYS}d` : '';
    console.log(`[${postRows.length}] ${code}: ${seen.size} commenters${recentNote} | male ${counts.male}, female ${counts.female}, unknown ${counts.unknown} | male ${row.male_pct_of_known}% of known | page total ${pageUnique.size}${peopleGoal}${maleGoal}`);
    staleRun = recent === 0 ? staleRun + 1 : 0;
    maleStall = uniqueMales() <= malesBefore ? maleStall + 1 : 0;
    if (staleRun >= STALE_POSTS) { console.log(`no comments on the last ${STALE_POSTS} posts, stopping`); break; }
    if (TARGET_MALE && maleStall >= STALE_POSTS) { console.log(`no new male commenters on the last ${STALE_POSTS} posts, stopping`); break; }
  }
  if (sampled < POSTS && !hitLimit()) {
    if (!(await nextPost())) { console.log('no next post, stopping'); break; }
    await jitter(1500, 3000);
  }
}

const summary = saveProgress('done');
fs.writeFileSync(`${outDir}/methods.json`, JSON.stringify({
  source: `Instagram web, logged-in session, profile grid of @${handle} opened from the first post and advanced with the next arrow`,
  comments: `Top-level comments only, up to ${MAX_COMMENTS} per post, as served by Instagram. Each comment is stored with username, display name, text, and time.${DAYS ? ` Only comments from the last ${DAYS} days are counted.` : ''}`,
  gender_inference: 'First name from display name, falling back to the alphabetic prefix of the username, matched against the gender-detection-from-name dictionary (en, es, fr, it, de). Unmatched or unisex names are "unknown".',
  privacy: 'Username, display name, and comment text are written to commenters.csv. commenter_id is an HMAC-SHA256 of the account ID using a random key generated for this run, so it cannot be reversed or linked to other runs.',
  limitations: 'Commenters are the most active part of the audience, not all followers. Name-based gender inference is approximate and excludes non-binary identities.',
}, null, 2));

const summaryFile = 'ig-output/summary.csv';
const header = Object.keys(summary).join(',');
if (!fs.existsSync(summaryFile)) fs.writeFileSync(summaryFile, header + '\n');
fs.appendFileSync(summaryFile, Object.values(summary).map(csvCell).join(',') + '\n');

await page.close();
await browser.close();
console.log(`\n@${handle}: ${summary.unique_commenters} unique commenters across ${summary.posts_sampled} posts`);
console.log(`male ${summary.male} (${summary.male_pct_of_known}% of known) / female ${summary.female} (${summary.female_pct_of_known}%) / unknown ${summary.unknown} (${summary.unknown_pct_of_all}%)`);
console.log(`Saved ${outDir}/ (posts.csv, commenters.csv, usernames.txt, summary.json, methods.json, screenshots/) and ig-output/${handle}/usernames.txt`);
process.exit(0);
