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
//     but the run stops after --stale-posts posts in a row with no recent comments.
//
// Every run ends with a status in summary.json: done, no_comments (no post had a visible comment),
// private, not_found, login_required, no_posts, stopped, or failed.
// The Brave tab this run opened is closed on every exit path, including Stop.
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { parseCsv, uniqueUsernames, toHandle } from './csv.mjs';
import { trackTab, untrackTab, closeOrphanTabs, closeTab } from './tabs.mjs';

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
const NO_COMMENT = 'no comment visible';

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
const postsFile = `${outDir}/posts.csv`;
const commentersFile = `${outDir}/commenters.csv`;

// ---- state shared by every step ----
const postRows = [], commenterRows = [];
const pageUnique = new Map();
const personKey = (username, fallback) => (username || fallback || '').toLowerCase();
const uniqueMales = () => [...pageUnique.values()].filter(g => g === 'male').length;
const hitLimit = () => (TARGET_MALE && uniqueMales() >= TARGET_MALE) || (TARGET && pageUnique.size >= TARGET);
const media = new Map();
const comments = new Map();
const startedAt = new Date().toISOString();
let browser = null, context = null, page = null, postPage = null, tabId = null, followers = '';
let phase = 'opening profile', currentPost = '', reason = '';
let finished = false;

const csvCell = v => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const writeCsv = (file, rows) => {
  if (!rows.length) return;
  const cols = [...new Set(rows.flatMap(r => Object.keys(r)))];
  fs.writeFileSync(file, [cols.join(','), ...rows.map(r => cols.map(c => csvCell(r[c])).join(','))].join('\n'));
};

function summaryFor(status) {
  const total = { male: 0, female: 0, unknown: 0 };
  for (const g of pageUnique.values()) total[g]++;
  const known = total.male + total.female;
  return {
    page: handle,
    followers,
    status,
    phase,
    current_post: currentPost,
    started_at: startedAt,
    captured_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    posts_sampled: postRows.length,
    posts_no_comment: postRows.filter(r => r.status === NO_COMMENT).length,
    unique_commenters: pageUnique.size,
    ...total,
    male_pct_of_known: known ? +(100 * total.male / known).toFixed(1) : null,
    female_pct_of_known: known ? +(100 * total.female / known).toFixed(1) : null,
    unknown_pct_of_all: pageUnique.size ? +(100 * total.unknown / pageUnique.size).toFixed(1) : null,
    target: TARGET || null,
    target_male: TARGET_MALE || null,
    target_reached: TARGET_MALE ? total.male >= TARGET_MALE : null,
    days: DAYS || null,
    reason: reason || null,
  };
}

// Small write only, so the dashboard can poll it every few seconds.
function writeSummaryFile(status) {
  const s = summaryFor(status);
  fs.writeFileSync(`${outDir}/summary.json`, JSON.stringify(s, null, 2));
  return s;
}

// Full save after each post: CSVs, usernames, and summary.
function saveProgress(status) {
  writeCsv(postsFile, postRows);
  writeCsv(commentersFile, commenterRows);
  const names = uniqueUsernames(commenterRows, 'male').join('\n');
  const txt = names ? names + '\n' : '';
  fs.writeFileSync(`${outDir}/usernames.txt`, txt);
  fs.writeFileSync(`ig-output/${handle}/usernames.txt`, txt);
  return writeSummaryFile(status);
}

// Same columns as before, so existing ig-output/summary.csv rows still line up.
const CSV_KEYS = ['page', 'followers', 'captured_at', 'posts_sampled', 'unique_commenters', 'male', 'female', 'unknown', 'male_pct_of_known', 'female_pct_of_known', 'unknown_pct_of_all'];
function appendSummaryCsv(s) {
  const summaryFile = 'ig-output/summary.csv';
  if (!fs.existsSync(summaryFile)) fs.writeFileSync(summaryFile, CSV_KEYS.join(',') + '\n');
  fs.appendFileSync(summaryFile, CSV_KEYS.map(k => csvCell(s[k])).join(',') + '\n');
}

function methods() {
  return {
    source: `Instagram web, logged-in session, profile grid of @${handle} collected as permalinks, each post opened in a new tab at /p/ or /reel/`,
    comments: `Top-level comments only, up to ${MAX_COMMENTS} per post, as served by Instagram. Each comment is stored with username, display name, text, and time.${DAYS ? ` Only comments from the last ${DAYS} days are counted.` : ''}`,
    no_comment: `The profile grid reports each post's comment count. A post with zero comments, comments turned off, or no comments that load is recorded as "${NO_COMMENT}" and not counted.`,
    gender_inference: 'First name from display name, falling back to the alphabetic prefix of the username, matched against the gender-detection-from-name dictionary (en, es, fr, it, de). Unmatched or unisex names are "unknown".',
    privacy: 'Username, display name, and comment text are written to commenters.csv. commenter_id is an HMAC-SHA256 of the account ID using a random key generated for this run, so it cannot be reversed or linked to other runs.',
    limitations: 'Commenters are the most active part of the audience, not all followers. Name-based gender inference is approximate and excludes non-binary identities.',
  };
}

// ---- Brave tab: opened for this run, closed when the run ends ----
async function openTab() {
  await closeOrphanTabs();
  browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
  context = browser.contexts()[0];
  page = await context.newPage();
  try {
    const cdp = await context.newCDPSession(page);
    tabId = (await cdp.send('Target.getTargetInfo')).targetInfo?.targetId || null;
    await cdp.detach().catch(() => {});
  } catch {}
  if (tabId) trackTab(tabId);
  await page.route('**/*', r => r.request().resourceType() === 'media' ? r.abort() : r.continue());
  page.on('response', onResponse);
}

async function closeMyTab() {
  if (postPage) {
    await postPage.close().catch(() => {});
    postPage = null;
  }
  if (page) {
    const closed = await page.close().then(() => true).catch(() => false);
    if (!closed && tabId) await closeTab(tabId);
    page = null;
  }
  if (tabId) untrackTab();
}

// Writes the final status once, then closes the tab. Safe to call from any exit path.
async function finish(status, why = '') {
  if (finished) return;
  finished = true;
  if (why) reason = why;
  phase = status;
  const s = saveProgress(status);
  fs.writeFileSync(`${outDir}/methods.json`, JSON.stringify(methods(), null, 2));
  appendSummaryCsv(s);
  await closeMyTab();
  console.log(`\n@${handle}: ${status}${reason ? ' (' + reason + ')' : ''}`);
  console.log(`${s.unique_commenters} unique commenters across ${s.posts_sampled} posts (${s.posts_no_comment} with no comment visible)`);
  console.log(`male ${s.male} (${s.male_pct_of_known}% of known) / female ${s.female} (${s.female_pct_of_known}%) / unknown ${s.unknown} (${s.unknown_pct_of_all}%)`);
  console.log(`Saved ${outDir}/ (posts.csv, commenters.csv, usernames.txt, summary.json, methods.json, screenshots/) and ig-output/${handle}/usernames.txt`);
}

// Responses Instagram loads itself while we click and scroll.
async function onResponse(res) {
  const url = res.url();
  try {
    const cm = url.match(/\/api\/v1\/media\/(\d+)\/comments/);
    if (cm) {
      const j = await res.json();
      const buf = comments.get(cm[1]) ?? { users: [], reported: 0, hasMore: true };
      buf.reported = j.comment_count ?? buf.reported;
      buf.hasMore = Boolean(j.has_more_comments || j.next_min_id);
      const list = j.comments || j.data?.comments || [];
      for (const c of list) buf.users.push({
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
    if (!url.includes('graphql')) return;
    const j = await res.json();
    const d = j?.data ?? {};
    const nodes = [
      ...(d.xdt_api__v1__feed__user_timeline_graphql_connection?.edges ?? []).map(e => e.node),
      ...(d.xdt_api__v1__media__shortcode__web_info?.items ?? []),
    ];
    for (const n of nodes) if (n?.code && !media.has(n.code)) media.set(n.code, n);
  } catch {}
}

// What the profile tab shows: login wall, missing account, private account, or a usable grid.
async function pageState() {
  return page.evaluate(() => {
    const text = (document.body?.innerText || '').toLowerCase();
    const header = document.querySelector('header')?.innerText || '';
    return {
      login: location.pathname.startsWith('/accounts/login'),
      notFound: /sorry, this page isn'?t available/.test(text),
      private: /this account is private/.test(text) || !!document.querySelector('svg[aria-label="This Account is Private"]'),
      hasGrid: !!document.querySelector('a[href*="/p/"], a[href*="/reel/"]'),
      followers: header.match(/([\d.,]+[KMB]?)\s+followers/i)?.[1] || '',
    };
  });
}

function postFromHref(href) {
  const m = String(href || '').match(/\/(?:([A-Za-z0-9._]+)\/)?(p|reel)\/([^/?#]+)/);
  if (!m) return null;
  const owner = (m[1] || handle).toLowerCase();
  if (owner !== handle.toLowerCase()) return null;
  return { kind: m[2], code: m[3] };
}

async function collectPostLinks(want) {
  const seen = [];
  const codes = new Set();
  let stale = 0;
  while (seen.length < want && stale < 8) {
    const before = seen.length;
    const hrefs = await page.evaluate(() =>
      [...document.querySelectorAll('a[href*="/p/"], a[href*="/reel/"]')].map(a => a.getAttribute('href') || '')
    );
    for (const href of hrefs) {
      const post = postFromHref(href);
      if (!post || codes.has(post.code)) continue;
      codes.add(post.code);
      seen.push(post);
    }
    if (seen.length === before) stale++;
    else stale = 0;
    if (seen.length >= want) break;
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await jitter(800, 1600);
  }
  return seen;
}

async function attachPage(view) {
  await view.route('**/*', r => r.request().resourceType() === 'media' ? r.abort() : r.continue());
  view.on('response', onResponse);
}

// Scrolls the comment list on a dedicated post tab (permalink), not the profile overlay.
async function scrollComments(mediaPk, view) {
  const viewPage = view || page;
  let stale = 0, last = -1;
  while (stale < 5) {
    const buf = comments.get(mediaPk);
    const n = buf?.users.length ?? 0;
    if (n >= MAX_COMMENTS || (buf && !buf.hasMore && n > 0 && stale >= 2)) break;
    stale = n === last ? stale + 1 : 0;
    last = n;
    await viewPage.evaluate(() => {
      const root = document.querySelector('[role="dialog"]') || document;
      const list = [...root.querySelectorAll('ul, div')].find(e =>
        e.scrollHeight > e.clientHeight + 20 && /(auto|scroll)/.test(getComputedStyle(e).overflowY));
      if (list) list.scrollTop = list.scrollHeight;
      else window.scrollTo(0, document.body.scrollHeight);
      root.querySelector('svg[aria-label="Load more comments"]')?.closest('[role="button"], button')?.click();
      for (const b of root.querySelectorAll('[role="button"], button, span, a')) {
        if (/view (hidden |more )?comments/i.test(b.textContent.trim())) { (b.closest('[role="button"], button') || b).click(); break; }
      }
    });
    await jitter(1500, 2800);
  }
  const buf = comments.get(mediaPk) ?? { users: [], reported: 0 };
  if (buf.users.length) return { users: buf.users.slice(0, MAX_COMMENTS), reported: buf.reported };
  const fromDom = await commentsFromDom(viewPage);
  return { users: fromDom.slice(0, MAX_COMMENTS), reported: fromDom.length };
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

async function openPostTab(kind, code) {
  if (postPage) await postPage.close().catch(() => {});
  postPage = await context.newPage();
  await attachPage(postPage);
  await postPage.goto(`https://www.instagram.com/${handle}/${kind}/${code}/`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await postPage.waitForTimeout(2500);
  await postPage.evaluate(() => {
    document.querySelector('svg[aria-label="Comment"]')?.closest('[role="button"], button, a')?.click();
  }).catch(() => {});
  await postPage.waitForTimeout(2000);
  return postPage;
}

async function main() {
  await openTab();
  phase = 'opening profile';
  await page.goto(`https://www.instagram.com/${handle}/`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3000);
  let state = await pageState();
  if (!state.hasGrid && !state.login && !state.notFound && !state.private) {
    await page.waitForSelector('a[href*="/p/"], a[href*="/reel/"]', { timeout: 15000 }).catch(() => {});
    state = await pageState();
  }
  followers = state.followers;
  if (state.login) return finish('login_required', 'Instagram asked to log in. Log in in Brave, then run again.');
  if (state.notFound) return finish('not_found', 'Instagram says this page is not available.');
  if (state.private) return finish('private', 'Account is private, so posts and comments are hidden.');
  if (!state.hasGrid) return finish('no_posts', 'No posts visible on the profile.');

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
  saveProgress('running');

  phase = 'collecting post links';
  const want = POSTS + doneCodes.size + 20;
  const queue = await collectPostLinks(want);
  if (!queue.length) return finish('no_posts', 'No post links on the profile grid.');
  console.log(`found ${queue.length} post links`);

  let sampled = 0, staleRun = 0, maleStall = 0;
  phase = 'scanning posts';
  for (const { kind, code } of queue) {
    if (sampled >= POSTS || hitLimit()) break;
    if (doneCodes.has(code)) {
      console.log(`skip ${code} (already captured)`);
      continue;
    }
    currentPost = code;
    const gridNode = media.get(code);
    const gridCount = Number.isFinite(gridNode?.comment_count) ? gridNode.comment_count : null;
    if (gridNode?.comments_disabled === true || gridCount === 0) {
      postRows.push({
        post_url: `https://www.instagram.com/${kind}/${code}/`,
        owner: gridNode?.user?.username || gridNode?.owner?.username || '',
        posted_at: gridNode?.taken_at ? new Date(gridNode.taken_at * 1000).toISOString() : '',
        captured_at: new Date().toISOString(),
        status: NO_COMMENT,
        grid_comment_count: gridCount ?? '',
        comments_reported: gridCount || 0,
        comments_read: 0,
        recent_comments: 0,
        unique_commenters: 0,
        male: 0, female: 0, unknown: 0,
        male_pct_of_known: '', female_pct_of_known: '',
      });
      doneCodes.add(code);
      sampled++;
      staleRun++;
      console.log(`[${postRows.length}] ${code}: ${NO_COMMENT} (grid)`);
      saveProgress('running');
      if (staleRun >= STALE_POSTS) { reason = `no comments on the last ${STALE_POSTS} posts`; console.log(`${reason}, stopping`); break; }
      continue;
    }

    phase = `opening ${kind}/${code}`;
    let view;
    try {
      view = await openPostTab(kind, code);
    } catch (e) {
      console.log(`post ${code}: ${e.message}, skipping`);
      staleRun++;
      if (staleRun >= STALE_POSTS) { reason = `no usable posts in the last ${STALE_POSTS}`; console.log(`${reason}, stopping`); break; }
      continue;
    }
    for (let w = 0; w < 20 && !media.has(code); w++) await sleep(500);
    const node = media.get(code) || gridNode || { pk: code, user: { username: handle } };

    const malesBefore = uniqueMales();
    const capturedAt = new Date().toISOString();
    await view.screenshot({ path: `${outDir}/screenshots/${String(postRows.length + 1).padStart(2, '0')}-${code}.png` });

    let noComment = node.comments_disabled === true || gridCount === 0;
    let users = [], reported = 0;
    if (!noComment) {
      phase = `reading comments on ${code}`;
      ({ users, reported } = await scrollComments(String(node.pk), view));
      if (!users.length) noComment = true;
    }

    const seen = new Map();
    const seenComments = new Set();
    let recent = 0;
    for (const u of users) {
      if (!u.pk && !u.username) continue;
      if (!u.pk) u.pk = `dom:${String(u.username).toLowerCase()}`;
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
    postRows.push({
      post_url: `https://www.instagram.com/${kind}/${code}/`,
      owner: node.user?.username || node.owner?.username || '',
      posted_at: node.taken_at ? new Date(node.taken_at * 1000).toISOString() : '',
      captured_at: capturedAt,
      status: noComment ? NO_COMMENT : 'scanned',
      grid_comment_count: gridCount ?? '',
      comments_reported: reported || gridCount || 0,
      comments_read: seenComments.size,
      recent_comments: recent,
      unique_commenters: seen.size,
      male: counts.male,
      female: counts.female,
      unknown: counts.unknown,
      male_pct_of_known: known ? +(100 * counts.male / known).toFixed(1) : '',
      female_pct_of_known: known ? +(100 * counts.female / known).toFixed(1) : '',
    });
    doneCodes.add(code);
    sampled++;
    saveProgress('running');

    const head = `[${postRows.length}] ${code}`;
    const maleGoal = TARGET_MALE ? ` | males ${uniqueMales()}/${TARGET_MALE}` : '';
    const peopleGoal = TARGET ? `/${TARGET}` : '';
    if (noComment) {
      console.log(`${head}: ${NO_COMMENT} | page total ${pageUnique.size}${maleGoal}`);
    } else {
      const recentNote = DAYS ? ` | ${recent}/${seenComments.size} within ${DAYS}d` : '';
      console.log(`${head}: ${seen.size} commenters${recentNote} | male ${counts.male}, female ${counts.female}, unknown ${counts.unknown} | male ${known ? +(100 * counts.male / known).toFixed(1) : ''}% of known | page total ${pageUnique.size}${peopleGoal}${maleGoal}`);
    }
    staleRun = noComment || recent === 0 ? staleRun + 1 : 0;
    maleStall = uniqueMales() <= malesBefore ? maleStall + 1 : 0;
    await postPage?.close().catch(() => {});
    postPage = null;
    if (staleRun >= STALE_POSTS) { reason = `no comments on the last ${STALE_POSTS} posts`; console.log(`${reason}, stopping`); break; }
    if (TARGET_MALE && maleStall >= STALE_POSTS) { reason = `no new male commenters on the last ${STALE_POSTS} posts`; console.log(`${reason}, stopping`); break; }
    await jitter(1500, 3000);
  }

  if (!reason && hitLimit()) reason = 'target reached';
  const allNoComment = postRows.length > 0 && postRows.every(r => r.status === NO_COMMENT);
  const outcome = postRows.length === 0 ? 'no_posts' : allNoComment ? 'no_comments' : 'done';
  await finish(outcome, reason);
}

// Stop.bat / dashboard Stop sends SIGTERM: write the status and close the tab before exiting.
const onSignal = async () => { await finish('stopped', 'stopped from the dashboard'); process.exit(0); };
process.on('SIGTERM', onSignal);
process.on('SIGINT', onSignal);

let exitCode = 0;
try {
  await main();
} catch (e) {
  exitCode = 1;
  console.log(`error: ${e.message}`);
  await finish('failed', e.message);
}
try { await browser?.close(); } catch {}
process.exit(exitCode);
