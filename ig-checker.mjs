// Checks pages one at a time in a single Brave tab. A page passes when its recent posts average
// enough comments; passed pages move to the scraper queue (ig-queue.mjs picks them up).
// Usage: node ig-checker.mjs [--min-comments 100] [--days 14]
//   Runs until ig-output/checker.stop appears, waiting for new pages when none are pending.
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import { load, update, now, findItem } from './pipeline-store.mjs';

const argv = process.argv.slice(2);
const opts = {};
for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) opts[argv[i].slice(2)] = argv[++i];
const MIN_COMMENTS = Number(opts['min-comments'] ?? 100);
const DAYS = Number(opts.days ?? 14);
const STOP_FILE = 'ig-output/checker.stop';

const sleep = ms => new Promise(r => setTimeout(r, ms));
let stopping = false;
const stopRequested = () => stopping || fs.existsSync(STOP_FILE);
process.on('SIGTERM', () => { stopping = true; });
process.on('SIGINT', () => { stopping = true; });

fs.mkdirSync('ig-output', { recursive: true });
fs.rmSync(STOP_FILE, { force: true });
update(s => {
  s.checker = { pid: process.pid, status: 'running', started_at: now(), min_comments: MIN_COMMENTS, days: DAYS, current: null, checked: 0, message: 'Starting' };
  for (const it of s.items) if (it.status === 'checking') it.status = 'pending';
});
const setChecker = patch => update(s => { Object.assign(s.checker, patch); });
function finish(status, message) {
  setChecker({ status, current: null, message, ended_at: now() });
  fs.rmSync(STOP_FILE, { force: true });
  console.log(`Checker ${status}${message ? ': ' + message : ''}`);
  process.exit(0);
}

let browser;
try {
  browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
} catch {
  finish('error', 'Brave is not open with remote debugging on port 9222. Run Start.bat first.');
}
const page = await browser.contexts()[0].newPage();
await page.route('**/*', r => ['media', 'image', 'font'].includes(r.request().resourceType()) ? r.abort() : r.continue());

const TIMELINE_KEY = '"xdt_api__v1__feed__user_timeline_graphql_connection":';
let nodes = [];
page.on('response', async res => {
  if (!res.url().includes('graphql')) return;
  try {
    const edges = (await res.json())?.data?.xdt_api__v1__feed__user_timeline_graphql_connection?.edges;
    if (edges) nodes.push(...edges.map(e => e.node).filter(Boolean));
  } catch {}
});

// The first posts can also arrive embedded in the profile HTML instead of a separate request.
function nodesFromHtml(html) {
  const found = [];
  for (let at = html.indexOf(TIMELINE_KEY); at !== -1; at = html.indexOf(TIMELINE_KEY, at + 1)) {
    const start = at + TIMELINE_KEY.length;
    let depth = 0, inString = false, end = -1;
    for (let i = start; i < html.length; i++) {
      const c = html[i];
      if (inString) { if (c === '\\') i++; else if (c === '"') inString = false; continue; }
      if (c === '"') inString = true;
      else if (c === '{') depth++;
      else if (c === '}' && --depth === 0) { end = i + 1; break; }
    }
    if (end === -1) continue;
    try { found.push(...(JSON.parse(html.slice(start, end)).edges || []).map(e => e.node).filter(Boolean)); } catch {}
  }
  return found;
}

async function check(handle) {
  nodes = [];
  const res = await page.goto(`https://www.instagram.com/${handle}/`, { waitUntil: 'domcontentloaded', timeout: 45000 });
  nodes.push(...nodesFromHtml(await res?.text().catch(() => '') || ''));
  for (let i = 0; i < 40 && !nodes.length; i++) {
    if (/\/accounts\/login|\/challenge\//.test(page.url())) return { login: true };
    const text = await page.evaluate(() => document.body?.innerText || '').catch(() => '');
    if (/This account is private/i.test(text)) return { status: 'rejected', reason: 'Private account' };
    if (/Sorry, this page isn't available|Profile isn't available/i.test(text)) return { status: 'rejected', reason: 'Page not found' };
    if (i === 10) await page.mouse.wheel(0, 1500).catch(() => {});
    await sleep(500);
  }
  if (!nodes.length) return { status: 'failed', reason: 'Posts did not load (Instagram slow, rate limited, or no posts)' };

  const byCode = new Map(nodes.filter(n => n.taken_at).map(n => [n.code || n.pk, n]));
  const posts = [...byCode.values()]
    .filter(n => !n.timeline_pinned_user_ids?.length)
    .sort((a, b) => b.taken_at - a.taken_at)
    .slice(0, 12);
  const cutoff = Date.now() / 1000 - DAYS * 86400;
  const recent = DAYS ? posts.filter(n => n.taken_at >= cutoff) : posts;
  const total = recent.reduce((sum, n) => sum + Number(n.comment_count ?? 0), 0);
  const result = {
    avg_comments: recent.length ? Math.round(total / recent.length) : 0,
    recent_posts: recent.length,
    last_post: posts[0] ? new Date(posts[0].taken_at * 1000).toISOString() : null,
  };
  if (!recent.length) return { ...result, status: 'rejected', reason: `No posts in the last ${DAYS} days` };
  if (result.avg_comments < MIN_COMMENTS) return { ...result, status: 'rejected', reason: `Avg ${result.avg_comments} comments, needs ${MIN_COMMENTS}` };
  return { ...result, status: 'passed', reason: `Avg ${result.avg_comments} comments on ${recent.length} recent posts` };
}

let idle = false;
while (!stopRequested()) {
  const next = load().items.find(i => i.stage === 'check' && i.status === 'pending');
  if (!next) {
    if (!idle) setChecker({ current: null, message: 'Waiting for pages to check' });
    idle = true;
    await sleep(5000);
    continue;
  }
  idle = false;
  update(s => {
    const it = findItem(s, next.page);
    if (it) { it.status = 'checking'; it.updated_at = now(); }
    Object.assign(s.checker, { current: next.page, message: `Checking @${next.page}` });
  });

  let r;
  try { r = await check(next.page); } catch (e) { r = { status: 'failed', reason: e.message.split('\n')[0].slice(0, 160) }; }
  if (r.login) {
    update(s => { const it = findItem(s, next.page); if (it) it.status = 'pending'; });
    finish('error', 'Instagram is logged out in Brave. Log in there, then start the checker again.');
  }

  update(s => {
    const it = findItem(s, next.page);
    if (!it) return;
    it.check = { avg_comments: r.avg_comments ?? null, recent_posts: r.recent_posts ?? null, last_post: r.last_post ?? null, reason: r.reason || '', checked_at: now() };
    it.updated_at = now();
    if (r.status === 'passed') Object.assign(it, { stage: 'queue', status: 'queued', queued_at: now() });
    else it.status = r.status;
    s.checker.checked = (s.checker.checked || 0) + 1;
  });
  console.log(`@${next.page}: ${r.status} | ${r.reason || ''}`);
  await sleep(4000 + Math.random() * 4000);
}

await page.close().catch(() => {});
finish('stopped', '');
