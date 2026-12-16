// Focus: scrape one Instagram page thoroughly, in two passes.
//   1. Scroll the Posts grid, collect permalinks, open --tabs at a time.
//   2. Then click the Reels tab, collect permalinks, open --tabs at a time.
// Male usernames are POSTed to 21snaps as soon as they show up in comments.
// Each grid stops when items are older than --days (default 60, about 2 months).
// Usage: node ig-focus.mjs <page> [--tabs 10] [--days 60] [--max-comments 2000]
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { toHandle } from './csv.mjs';
import { trackTabs, untrackTab, closeOrphanTabs, closeTab } from './tabs.mjs';
import { bulkLeads, addPages, completePage } from './instatsistic.mjs';

const { getGender } = createRequire(import.meta.url)('gender-detection-from-name');

const handle = toHandle(process.argv[2]);
if (!handle) { console.log('usage: node ig-focus.mjs <page> [--tabs 10] [--days 60] [--max-comments 2000]'); process.exit(1); }
const args = Object.fromEntries(process.argv.slice(3).join(' ').split('--').filter(Boolean).map(s => s.trim().split(/\s+/)));
const TABS = Math.min(15, Math.max(1, Number(args.tabs ?? 10)));
const DAYS = Number(args.days ?? 60);
const MAX_COMMENTS = Number(args['max-comments'] ?? 2000);
const MAX_GRID = 120;
const cutoffSec = Date.now() / 1000 - DAYS * 86400;
const STOP_FILE = 'ig-output/focus.stop';
const STATUS_FILE = 'ig-output/focus.json';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const jitter = (a, b) => sleep(a + Math.random() * (b - a));
const now = () => new Date().toISOString();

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

const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const outDir = `ig-output/${handle}/${stamp}`;
fs.mkdirSync(`${outDir}/screenshots`, { recursive: true });
fs.mkdirSync('logs/ig', { recursive: true });
fs.rmSync(STOP_FILE, { force: true });

const csvCell = v => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const writeCsv = (file, rows) => {
  if (!rows.length) return;
  const cols = [...new Set(rows.flatMap(r => Object.keys(r)))];
  fs.writeFileSync(file, [cols.join(','), ...rows.map(r => cols.map(c => csvCell(r[c])).join(','))].join('\n'));
};

let stopping = false;
process.on('SIGTERM', () => { stopping = true; });
process.on('SIGINT', () => { stopping = true; });

const commenterRows = [];
const postRows = [];
const pushed = new Set();
const liveTabs = new Set();
const media = new Map();
const comments = new Map();
let browser = null, context = null, page = null;
let postsFound = 0, reelsFound = 0, males = 0, pushedCount = 0, current = [];
let last = 'starting';

function save(status = 'running') {
  const body = {
    pid: process.pid,
    status,
    page: handle,
    tabs: TABS,
    days: DAYS,
    started_at: stamp,
    updated_at: now(),
    posts_found: postsFound,
    reels_found: reelsFound,
    posts_done: postRows.length,
    males,
    pushed: pushedCount,
    current: current.slice(),
    last,
    reason: status !== 'running' ? last : '',
  };
  fs.writeFileSync(STATUS_FILE, JSON.stringify(body, null, 2));
  writeCsv(`${outDir}/commenters.csv`, commenterRows);
  writeCsv(`${outDir}/posts.csv`, postRows);
  const unique = [...new Set(commenterRows.filter(r => r.gender_guess === 'male').map(r => r.username.toLowerCase()))];
  fs.writeFileSync(`${outDir}/usernames.txt`, unique.join('\n') + (unique.length ? '\n' : ''));
  fs.writeFileSync(`${outDir}/summary.json`, JSON.stringify({
    page: handle, status, phase: last, started_at: stamp, captured_at: now(), updated_at: now(),
    posts_sampled: postRows.length, unique_commenters: new Set(commenterRows.map(r => r.username.toLowerCase())).size,
    male: males, focus: true, days: DAYS, tabs: TABS,
  }, null, 2));
}

function writeTrack() {
  trackTabs([...liveTabs]);
}

async function rememberTab(view) {
  try {
    const cdp = await context.newCDPSession(view);
    const id = (await cdp.send('Target.getTargetInfo')).targetInfo?.targetId;
    await cdp.detach().catch(() => {});
    if (id) { liveTabs.add(id); writeTrack(); }
    return id;
  } catch {
    return null;
  }
}

async function dropTab(view, tabId) {
  await view?.close().catch(() => {});
  if (tabId) {
    liveTabs.delete(tabId);
    writeTrack();
    await closeTab(tabId);
  }
}

async function closeAll() {
  if (page) await page.close().catch(() => {});
  page = null;
  for (const id of [...liveTabs]) await closeTab(id);
  liveTabs.clear();
  untrackTab();
}

function rememberMedia(n) {
  if (!n || typeof n.code !== 'string' || !/^[A-Za-z0-9_-]{6,20}$/.test(n.code)) return;
  if (!n.pk && !n.id && !n.taken_at && !n.taken_at_ts) return;
  const taken = Number(n.taken_at || n.taken_at_ts || 0);
  const prev = media.get(n.code);
  if (!prev) {
    media.set(n.code, taken ? { ...n, taken_at: taken } : n);
    return;
  }
  if (taken && !Number(prev.taken_at || 0)) media.set(n.code, { ...prev, ...n, taken_at: taken });
}

function walkPayload(obj, depth = 0) {
  if (!obj || depth > 14) return;
  if (Array.isArray(obj)) {
    for (const x of obj) walkPayload(x, depth + 1);
    return;
  }
  if (typeof obj !== 'object') return;
  if (obj.code) rememberMedia(obj.media && obj.media.code ? obj.media : obj);
  for (const v of Object.values(obj)) if (v && typeof v === 'object') walkPayload(v, depth + 1);
}

async function onResponse(res) {
  if (res.status() === 429) note429();
  const url = res.url();
  try {
    const cm = url.match(/\/api\/v1\/media\/(\d+)\/comments/);
    if (cm) {
      const j = await res.json();
      const buf = comments.get(cm[1]) ?? { users: [], reported: 0, hasMore: true };
      buf.reported = j.comment_count ?? buf.reported;
      buf.hasMore = Boolean(j.has_more_comments || j.next_min_id);
      for (const c of j.comments || j.data?.comments || []) buf.users.push({
        pk: c.user?.pk ?? c.user?.id,
        full_name: c.user?.full_name || '',
        username: c.user?.username || '',
        text: c.text || c.comment || '',
        comment_pk: c.pk,
        created_at: Number(c.created_at_utc ?? c.created_at ?? 0),
      });
      comments.set(cm[1], buf);
      return;
    }
    if (!/graphql|\/api\/v1\//.test(url)) return;
    const j = await res.json().catch(() => null);
    if (j) walkPayload(j);
  } catch {}
}

function postFromHref(href, expectKind) {
  const m = String(href || '').match(/\/(?:([A-Za-z0-9._]+)\/)?(p|reels?)\/([^/?#]+)/i);
  if (!m) return null;
  const reserved = new Set(['p', 'reel', 'reels', 'stories', 'reels']);
  let owner = (m[1] || '').toLowerCase();
  if (!owner || reserved.has(owner)) owner = handle.toLowerCase();
  if (owner !== handle.toLowerCase()) return null;
  const kind = /^reels?$/i.test(m[2]) ? 'reel' : 'p';
  if (expectKind && kind !== expectKind) return null;
  return { kind, code: m[3] };
}

function isReelNode(n) {
  return n?.product_type === 'clips' || Boolean(n?.clips_metadata);
}

async function openGrid(kind) {
  last = kind === 'reel' ? 'opening Reels tab' : 'opening Posts grid';
  save();
  const url = kind === 'reel'
    ? `https://www.instagram.com/${handle}/reels/`
    : `https://www.instagram.com/${handle}/`;
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await sleep(3000);
  if (kind === 'reel') {
    const onReels = /\/reels\/?/.test(page.url());
    if (!onReels) {
      await page.evaluate(() => {
        const hrefTab = [...document.querySelectorAll('a[href*="/reels"]')].find(a => /\/reels\/?(\?|$)/.test(a.getAttribute('href') || ''));
        if (hrefTab) { hrefTab.click(); return; }
        const svg = document.querySelector('svg[aria-label="Reels"], svg[aria-label="Reel"]');
        svg?.closest('a, [role="tab"], [role="link"], button')?.click();
      }).catch(() => {});
      await page.waitForURL(/\/reels\/?/, { timeout: 8000 }).catch(() => {});
      await sleep(2500);
    }
    await page.waitForSelector('a[href*="/reel/"]', { timeout: 12000 }).catch(() => {});
  } else {
    await page.waitForSelector('a[href*="/p/"], a[href*="/reel/"]', { timeout: 12000 }).catch(() => {});
  }
  const path = page.url();
  if (/\/accounts\/login/.test(path)) {
    last = 'Instagram asked to log in';
    save();
  }
}

async function collectGrid(kind) {
  await openGrid(kind);
  last = kind === 'reel' ? 'scrolling Reels grid' : 'scrolling Posts grid';
  save();
  const expectKind = kind === 'reel' ? 'reel' : null;
  const seen = [];
  const codes = new Set();
  let stale = 0;
  let oldRun = 0;
  const started = Date.now();
  while (!stopping && !fs.existsSync(STOP_FILE) && seen.length < MAX_GRID && stale < 8 && Date.now() - started < 90_000) {
    const before = seen.length;
    const hrefs = await page.evaluate(() =>
      [...document.querySelectorAll('a[href*="/p/"], a[href*="/reel/"]')].map(a => a.getAttribute('href') || '')
    );
    if (before === 0) console.log(`@${handle}: ${kind} grid sample hrefs: ${hrefs.slice(0, 8).join(' | ') || '(none)'}`);
    for (const href of hrefs) {
      const post = postFromHref(href, expectKind);
      if (!post || codes.has(post.code)) continue;
      codes.add(post.code);
      seen.push(post);
    }
    for (const [code, n] of media) {
      if (codes.has(code)) continue;
      const owner = (n.user?.username || n.owner?.username || '').toLowerCase();
      if (owner && owner !== handle.toLowerCase()) continue;
      const reel = isReelNode(n);
      if (kind === 'reel' && !reel) continue;
      if (kind === 'posts' && reel) continue;
      codes.add(code);
      seen.push({ kind: reel ? 'reel' : 'p', code });
    }
    const newest = [...seen].reverse().slice(0, 8);
    const dated = newest.map(p => Number(media.get(p.code)?.taken_at || 0)).filter(t => t > 0);
    if (dated.length >= 6 && dated.every(t => t < cutoffSec)) {
      oldRun++;
      if (oldRun >= 2) {
        last = `${kind === 'reel' ? 'Reels' : 'Posts'} grid hit ${DAYS}-day wall (${seen.length} links)`;
        break;
      }
    } else {
      oldRun = 0;
    }
    if (seen.length === before) stale++;
    else stale = 0;
    await page.evaluate(() => {
      const main = document.querySelector('main') || document.scrollingElement || document.body;
      main.scrollTo(0, main.scrollHeight);
      window.scrollTo(0, document.documentElement.scrollHeight);
    });
    await jitter(800, 1400);
  }
  if (!seen.length) {
    await page.screenshot({ path: `${outDir}/screenshots/grid-${kind}.png` }).catch(() => {});
  }
  last = kind === 'reel'
    ? `Reels grid: ${seen.length} links`
    : `Posts grid: ${seen.length} links`;
  console.log(`@${handle}: ${last}`);
  save();
  return seen;
}

async function commentsFromDom(view) {
  return view.evaluate(() => {
    const skip = new Set(['p', 'reel', 'reels', 'stories', 'accounts', 'direct', 'explore', 'legal', 'about', 'popular']);
    const seen = new Set();
    const users = [];
    for (const a of document.querySelectorAll('a[href^="/"]')) {
      const href = a.getAttribute('href') || '';
      const m = href.match(/^\/([A-Za-z0-9._]+)\/?$/);
      if (!m || skip.has(m[1].toLowerCase())) continue;
      const username = m[1];
      const key = username.toLowerCase();
      if (seen.has(key)) continue;
      let el = a, block = '';
      for (let i = 0; i < 10 && el; i++) {
        const t = (el.innerText || '').trim();
        if (t.length > 20 && /\n/.test(t) && /Reply/i.test(t)) { block = t; break; }
        el = el.parentElement;
      }
      if (!block) continue;
      seen.add(key);
      const lines = block.split('\n').map(s => s.trim()).filter(Boolean);
      const timeIdx = lines.findIndex(l => /^\d+[smhdw]$/i.test(l) || /^Edited$/i.test(l));
      const rest = (timeIdx >= 0 ? lines.slice(timeIdx + 1) : lines.slice(1))
        .filter(l => !/^(Reply|View all.*|\d+ likes?)$/i.test(l));
      users.push({
        pk: `dom:${key}`,
        full_name: '',
        username,
        text: rest.join(' '),
        comment_pk: `dom:${key}`,
        created_at: 0,
      });
    }
    return users;
  });
}

function ingestUsers(users, code, seen) {
  const batch = [];
  for (const u of users) {
    if (!u.username && !u.pk) continue;
    if (u.created_at && u.created_at < cutoffSec) continue;
    const username = u.username || '';
    const key = username.toLowerCase();
    if (!key || key === handle.toLowerCase() || seen.has(key)) continue;
    const g = guessGender(u.full_name, username);
    seen.set(key, g);
    const row = {
      username,
      name: u.full_name || '',
      comment: (u.text || '').replace(/\s+/g, ' ').trim(),
      commented_at: u.created_at ? new Date(u.created_at * 1000).toISOString() : '',
      post_code: code,
      gender_guess: g,
    };
    commenterRows.push(row);
    batch.push(row);
  }
  if (batch.length) {
    males = new Set(commenterRows.filter(r => r.gender_guess === 'male').map(r => r.username.toLowerCase())).size;
  }
  return batch;
}

let pauseUntil = 0;
function note429() {
  pauseUntil = Math.max(pauseUntil, Date.now() + 90_000);
}
async function waitIfPaused() {
  while (!stopping && Date.now() < pauseUntil) {
    const sec = Math.ceil((pauseUntil - Date.now()) / 1000);
    last = `Instagram 429, pausing ${sec}s`;
    console.log(`@${handle}: ${last}`);
    save();
    await sleep(Math.min(5000, Math.max(250, pauseUntil - Date.now())));
  }
}

// Same open + comment scroll as the Run scraper (ig-stats.mjs).
// Tabs still run together, but each post link opens 8s after the previous one.
// A 429 waits 90s and reloads that same tab instead of closing it.
async function openPost(view, kind, code) {
  const url = `https://www.instagram.com/${handle}/${kind}/${code}/`;
  for (let attempt = 0; attempt < 3 && !stopping; attempt++) {
    await waitIfPaused();
    let status = 0;
    try {
      const res = await view.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      status = res?.status() || 0;
    } catch (e) {
      console.log(`@${handle}: ${code} navigation ${e.message} — tab stays open`);
      if (view.isClosed()) throw e;
    }
    await sleep(2500);
    const blocked = status === 429 || await view.evaluate(() =>
      /429|too many requests|please wait a few minutes/i.test(document.body?.innerText || '')
    ).catch(() => false);
    if (!blocked) break;
    note429();
    last = `${code} got 429, waiting before reload`;
    console.log(`@${handle}: ${last}`);
    save();
    await waitIfPaused();
  }
  await view.evaluate(() => {
    document.querySelector('svg[aria-label="Comment"]')?.closest('[role="button"], button, a')?.click();
  }).catch(e => console.log(`@${handle}: ${code} comment click ${e.message}`));
  await sleep(2000);
}

async function scrollComments(mediaPk, view, onUsers) {
  let stale = 0, lastN = -1;
  while (stale < 5 && !stopping) {
    const buf = comments.get(mediaPk);
    const n = buf?.users.length ?? 0;
    if (n > lastN && onUsers) await onUsers(buf.users.slice(0, MAX_COMMENTS));
    if (n >= MAX_COMMENTS || (buf && !buf.hasMore && n > 0 && stale >= 2)) break;
    stale = n === lastN ? stale + 1 : 0;
    lastN = n;
    await view.evaluate(() => {
      const root = document.querySelector('[role="dialog"]') || document;
      const list = [...root.querySelectorAll('ul, div')].find(e =>
        e.scrollHeight > e.clientHeight + 20 && /(auto|scroll)/.test(getComputedStyle(e).overflowY));
      if (list) list.scrollTop = list.scrollHeight;
      else window.scrollTo(0, document.body.scrollHeight);
      root.querySelector('svg[aria-label="Load more comments"]')?.closest('[role="button"], button')?.click();
      for (const b of root.querySelectorAll('[role="button"], button, span, a')) {
        if (/view (hidden |more )?comments/i.test(b.textContent.trim())) { (b.closest('[role="button"], button') || b).click(); break; }
      }
    }).catch(e => console.log(`@${handle}: scroll ${mediaPk} ${e.message}`));
    await jitter(1500, 2800);
  }
  const buf = comments.get(mediaPk) ?? { users: [], reported: 0 };
  if (buf.users.length) return buf.users.slice(0, MAX_COMMENTS);
  return commentsFromDom(view);
}

let pushLock = Promise.resolve();
async function pushMales(rows) {
  const run = async () => {
    const fresh = [];
    for (const r of rows) {
      if (r.gender_guess !== 'male' || !r.username) continue;
      const key = r.username.toLowerCase();
      if (pushed.has(key)) continue;
      pushed.add(key);
      fresh.push({
        username: r.username.slice(0, 255),
        name: String(r.name || '').slice(0, 255),
        comment: String(r.comment || '').slice(0, 2000),
        commented_at: String(r.commented_at || '').slice(0, 32),
        gender: 'male',
      });
    }
    if (!fresh.length) return 0;
    try {
      const res = await bulkLeads(handle, 'done', fresh);
      const n = res.leads_added || fresh.length;
      pushedCount += n;
      last = `pushed ${n} male lead(s) to 21snaps`;
      console.log(`@${handle}: pushed ${n} new male lead(s) (${res.duplicates_skipped || 0} dup) · ${pushedCount} total`);
      save();
      return n;
    } catch (e) {
      for (const r of fresh) pushed.delete(r.username.toLowerCase());
      last = `21snaps push failed: ${e.message}`;
      console.log(`@${handle}: push failed (${e.message})`);
      return 0;
    }
  };
  const job = pushLock.then(run, run);
  pushLock = job.catch(() => {});
  return job;
}

function takenAtSec(node) {
  let t = Number(node?.taken_at || node?.taken_at_ts || 0);
  if (t > 1e12) t = Math.floor(t / 1000);
  if (t < 1e9) return 0;
  return t;
}

function tooOld(node) {
  const t = takenAtSec(node);
  return t > 0 && t < cutoffSec;
}

const openedCodes = new Set();

async function scrapePost({ kind, code }) {
  if (stopping || fs.existsSync(STOP_FILE)) return;
  if (openedCodes.has(code)) return;
  openedCodes.add(code);
  const gridNode = media.get(code);
  if (tooOld(gridNode)) {
    postRows.push({ post_url: `https://www.instagram.com/${kind}/${code}/`, status: 'too_old', captured_at: now() });
    last = `${code} older than ${DAYS} days, skipping`;
    save();
    return 'old';
  }
  if (gridNode?.comments_disabled === true) {
    postRows.push({ post_url: `https://www.instagram.com/${kind}/${code}/`, status: 'no comment visible', captured_at: now(), grid_comment_count: gridNode?.comment_count ?? 0 });
    save();
    return;
  }

  const view = await context.newPage();
  const tabId = await rememberTab(view);
  current.push(code);
  last = `opening ${kind}/${code}`;
  save();
  try {
    view.on('response', onResponse);
    console.log(`@${handle}: open https://www.instagram.com/${handle}/${kind}/${code}/`);
    await openPost(view, kind, code);
    for (let w = 0; w < 20 && !media.has(code); w++) await sleep(500);
    const node = media.get(code) || gridNode || { pk: code, user: { username: handle } };
    last = `scrolling comments on ${kind}/${code}`;
    save();
    const seen = new Map();
    const flush = async users => {
      const batch = ingestUsers(users, code, seen);
      if (batch.length) await pushMales(batch);
    };
    const users = await scrollComments(String(node?.pk || code), view, flush);
    await flush(users);
    postRows.push({
      post_url: `https://www.instagram.com/${kind}/${code}/`,
      owner: node?.user?.username || handle,
      posted_at: node?.taken_at ? new Date(node.taken_at * 1000).toISOString() : '',
      captured_at: now(),
      status: users.length ? 'scanned' : 'no comment visible',
      unique_commenters: seen.size,
      male: [...seen.values()].filter(g => g === 'male').length,
    });
    last = `${kind}/${code}: ${seen.size} commenters, ${[...seen.values()].filter(g => g === 'male').length} male`;
    console.log(`@${handle} [${postRows.length}] ${last}`);
    save();
  } catch (e) {
    last = `${code}: ${e.message}`;
    console.log(`@${handle}: ${code} ${e.message}`);
    postRows.push({ post_url: `https://www.instagram.com/${kind}/${code}/`, status: 'failed', captured_at: now() });
    save();
  } finally {
    current = current.filter(c => c !== code);
    await dropTab(view, tabId);
  }
}

const doneCodes = new Set();
const stopped = () => stopping || fs.existsSync(STOP_FILE);

function queueFrom(items) {
  const out = [];
  const seen = new Set();
  for (const p of items) {
    if (seen.has(p.code) || doneCodes.has(p.code)) continue;
    if (tooOld(media.get(p.code))) continue;
    seen.add(p.code);
    out.push(p);
  }
  out.sort((a, b) => Number(media.get(b.code)?.taken_at || Infinity) - Number(media.get(a.code)?.taken_at || Infinity));
  return out;
}

async function withProfile(fn) {
  page = await context.newPage();
  const tabId = await rememberTab(page);
  await page.route('**/*', r => r.request().resourceType() === 'media' ? r.abort() : r.continue());
  page.on('response', onResponse);
  try {
    return await fn();
  } finally {
    await dropTab(page, tabId);
    page = null;
  }
}

async function scrapeQueue(label, items) {
  const queue = queueFrom(items);
  last = `${label}: ${queue.length} unique links in last ${DAYS} days (batches of ${TABS})`;
  console.log(`@${handle}: ${last}`);
  save();
  if (!queue.length) return;
  let oldStreak = 0;
  for (let i = 0; i < queue.length && !stopped(); i += TABS) {
    const batch = queue.slice(i, i + TABS);
    const batchNo = Math.floor(i / TABS) + 1;
    const totalBatches = Math.ceil(queue.length / TABS);
    last = `${label} batch ${batchNo}/${totalBatches}: ${batch.map(b => b.code).join(', ')}`;
    console.log(`@${handle}: ${last}`);
    save();
    const results = await Promise.all(batch.map(async (item, idx) => {
      if (idx) await sleep(idx * 8000);
      await waitIfPaused();
      if (stopped()) return null;
      doneCodes.add(item.code);
      return scrapePost(item);
    }));
    for (const r of results) {
      if (r === 'old') oldStreak++;
      else if (r !== null) oldStreak = 0;
    }
    if (oldStreak >= 6) {
      last = `${label}: hit ${DAYS}-day wall, moving on`;
      console.log(`@${handle}: ${last}`);
      save();
      break;
    }
  }
}

async function main() {
  await closeOrphanTabs();
  browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
  context = browser.contexts()[0];

  last = 'adding page on 21snaps';
  save();
  await addPages([handle]).catch(e => console.log(`@${handle}: add page ${e.message}`));

  const fromPosts = await withProfile(() => collectGrid('posts'));
  postsFound = fromPosts.length;
  save();
  if (!stopped()) await scrapeQueue('Posts', fromPosts);

  if (!stopped()) {
    const fromReels = await withProfile(() => collectGrid('reel'));
    reelsFound = fromReels.filter(p => !doneCodes.has(p.code)).length;
    save();
    if (!stopped()) await scrapeQueue('Reels', fromReels);
  }

  last = stopped() ? 'stopped' : 'done';
  const status = last;
  save(status);
  if (status === 'done') {
    await completePage(handle, { status: 'done' }).catch(e => console.log(`@${handle}: complete ${e.message}`));
  }
  console.log(`@${handle}: ${status} · ${postRows.length} opened · ${males} males · ${pushedCount} pushed`);
}

try {
  await main();
} catch (e) {
  last = e.message;
  console.log(`error: ${e.message}`);
  save('failed');
} finally {
  await closeAll();
  try { await browser?.close(); } catch {}
}
process.exit(fs.existsSync(STOP_FILE) ? 0 : 0);
