// Collects community-level stats from Threads via the debug Brave instance (see start-brave.sh).
// Usernames are only held in memory to avoid revisiting profiles; they are never written to disk.
//
// Usage: node scrape.mjs [--only mom,politics] [--tabs 6] [--scrolls 12]
//                        [--deep] [--max-communities 300] [--max-profiles 500] [--profile-scrolls 3]
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { readAllCommunities } from './csv.mjs';

const args = Object.fromEntries(process.argv.slice(2).join(' ').split('--').filter(Boolean)
  .map(s => s.trim().split(/\s+/)).map(([k, v]) => [k, v ?? true]));
const TABS = Number(args.tabs ?? 3);
const MAX_SCROLLS = Number(args.scrolls ?? 12);
const PROFILE_SCROLLS = Number(args['profile-scrolls'] ?? 3);
const DEEP = Boolean(args.deep);
const MAX_COMMUNITIES = Number(args['max-communities'] ?? 300);
const MAX_PROFILES = Number(args['max-profiles'] ?? 500);
const ONLY = args.only ? String(args.only).split(',') : null;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const jitter = (a, b) => sleep(a + Math.random() * (b - a));
const hash = s => crypto.createHash('sha256').update(s).digest('hex').slice(0, 12);
const parseCount = s => {
  if (!s) return 0;
  const m = s.replace(/,/g, '').match(/([\d.]+)\s*([KMB])?/i);
  if (!m) return 0;
  return Math.round(parseFloat(m[1]) * ({ K: 1e3, M: 1e6, B: 1e9 }[m[2]?.toUpperCase()] ?? 1));
};

function extractPosts() {
  const out = [];
  for (const el of document.querySelectorAll('[data-pressable-container="true"]')) {
    const postLink = el.querySelector('a[href*="/post/"] time')?.closest('a');
    if (!postLink) continue;
    const tag = el.querySelector('a[href*="tag_id="]');
    const author = [...el.querySelectorAll('a[href^="/@"]')].map(a => a.getAttribute('href')).find(h => /^\/@[^/]+$/.test(h));
    const counts = {};
    for (const t of ['Like', 'Reply', 'Repost', 'Share']) {
      const svg = [...el.querySelectorAll('svg')].find(s => s.querySelector('title')?.textContent === t);
      counts[t] = svg?.closest('[role="button"]')?.innerText.trim() || '';
    }
    out.push({
      href: postLink.getAttribute('href'),
      datetime: postLink.querySelector('time')?.getAttribute('datetime') || '',
      community: tag?.innerText.trim() || '',
      tagHref: tag?.getAttribute('href') || '',
      // Joinable communities render blue with a three-circle icon; plain topic tags have no icon.
      isCommunity: Boolean(tag?.querySelector('svg circle')),
      author: author || '',
      ...counts,
    });
  }
  return out;
}

const posts = new Map();
const communities = new Map();
const seenProfiles = new Set();
const queue = { search: [], community: [], profile: [] };
let communityJobs = 0;

function enqueueCommunity(tagId, name, href, category, isCommunity) {
  const existing = communities.get(tagId);
  if (existing) { if (isCommunity) existing.type = 'community'; return; }
  communities.set(tagId, { tag_id: tagId, name, href, type: isCommunity ? 'community' : 'topic', members: null, members_raw: '', first_category: category });
  if (isCommunity && DEEP && communityJobs < MAX_COMMUNITIES) { communityJobs++; queue.community.push({ type: 'community', tagId, category }); }
}

function enqueueProfile(author, category) {
  if (!DEEP || !author || seenProfiles.has(author) || seenProfiles.size >= MAX_PROFILES) return;
  seenProfiles.add(author);
  queue.profile.push({ type: 'profile', author, category });
}

function record(raw, job, source) {
  const code = raw.href.match(/\/post\/([^/?]+)/)?.[1];
  if (!code) return false;
  const tagId = raw.tagHref.match(/tag_id=(\d+)/)?.[1] || '';
  if (tagId) enqueueCommunity(tagId, raw.community, raw.tagHref, job.category, raw.isCommunity);
  if (source !== 'profile') enqueueProfile(raw.author, job.category);
  const via = `${source}:${job.category}`;
  const existing = posts.get(code);
  if (existing) { existing.found_via.add(via); return false; }
  posts.set(code, {
    post_id: hash(code),
    author_id: raw.author ? hash(raw.author) : '',
    community: raw.community,
    tag_id: tagId,
    datetime: raw.datetime,
    likes: parseCount(raw.Like),
    replies: parseCount(raw.Reply),
    reposts: parseCount(raw.Repost),
    shares: parseCount(raw.Share),
    seed_category: job.category,
    source,
    found_via: new Set([via]),
  });
  return true;
}

async function scrollAndCollect(page, job, source, maxScrolls) {
  await page.waitForSelector('[data-pressable-container="true"]', { timeout: 15000 }).catch(() => {});
  let added = 0, stale = 0;
  for (let i = 0; i < maxScrolls && stale < 3; i++) {
    const before = posts.size;
    for (const p of await page.evaluate(extractPosts)) if (record(p, job, source)) added++;
    stale = posts.size === before ? stale + 1 : 0;
    await page.mouse.wheel(0, 6000);
    await jitter(900, 1700);
  }
  return added;
}

const workers = {
  async search(page, job) {
    const url = `https://www.threads.com/search/?q=${encodeURIComponent(job.q)}&serp_type=${job.mode}&hl=en`;
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    const added = await scrollAndCollect(page, job, 'search', MAX_SCROLLS);
    return `search "${job.q}" (${job.mode}) +${added}`;
  },
  async community(page, job) {
    const c = communities.get(job.tagId);
    await page.goto(`https://www.threads.com${c.href}&hl=en`, { waitUntil: 'domcontentloaded', timeout: 45000 });
    const text = await page.waitForFunction(() => {
      const m = document.body.innerText.match(/([\d.,]+\s*[KMB]?)\s+members/i);
      return m && m[1];
    }, null, { timeout: 12000 }).then(h => h.jsonValue()).catch(() => null);
    c.members = text ? parseCount(text) : null;
    c.members_raw = text || '';
    const added = await scrollAndCollect(page, job, 'community', DEEP ? MAX_SCROLLS : 1);
    return `community "${c.name}" (${c.members_raw || '?'} members) +${added}`;
  },
  async profile(page, job) {
    await page.goto(`https://www.threads.com${job.author}?hl=en`, { waitUntil: 'domcontentloaded', timeout: 45000 });
    const added = await scrollAndCollect(page, job, 'profile', PROFILE_SCROLLS);
    return `profile #${hash(job.author).slice(0, 6)} +${added}`;
  },
};

const csvCell = v => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const writeCsv = (file, rows) => {
  if (!rows.length) return;
  const cols = Object.keys(rows[0]);
  fs.writeFileSync(file, [cols.join(','), ...rows.map(r => cols.map(c => csvCell(r[c])).join(','))].join('\n'));
};

function save() {
  fs.mkdirSync('output', { recursive: true });
  const postRows = [...posts.values()].map(p => ({ ...p, found_via: [...p.found_via].join(' | ') }));
  writeCsv('output/posts.csv', postRows);

  const stats = new Map();
  const authorComms = new Map();
  for (const p of postRows) {
    const key = p.tag_id || '(none)';
    const s = stats.get(key) ?? { posts: 0, likes: 0, replies: 0, reposts: 0, authors: new Set(), cats: new Map() };
    s.posts++; s.likes += p.likes; s.replies += p.replies; s.reposts += p.reposts;
    if (p.author_id) s.authors.add(p.author_id);
    s.cats.set(p.seed_category, (s.cats.get(p.seed_category) ?? 0) + 1);
    stats.set(key, s);
    if (p.author_id && p.tag_id) (authorComms.get(p.author_id) ?? authorComms.set(p.author_id, new Set()).get(p.author_id)).add(p.tag_id);
  }
  const name = id => communities.get(id)?.name ?? '(no community)';
  const commRows = [...stats.entries()].map(([id, s]) => ({
    community: name(id),
    type: communities.get(id)?.type ?? '',
    tag_id: id === '(none)' ? '' : id,
    members: communities.get(id)?.members ?? '',
    posts_seen: s.posts,
    unique_posters: s.authors.size,
    total_likes: s.likes,
    avg_likes: Math.round(s.likes / s.posts),
    total_replies: s.replies,
    total_reposts: s.reposts,
    seed_categories: [...s.cats.entries()].sort((a, b) => b[1] - a[1]).map(([c, n]) => `${c}(${n})`).join(' | '),
  })).sort((a, b) => b.posts_seen - a.posts_seen);
  writeCsv('output/communities.csv', commRows);

  // How many anonymous posters are shared between each pair of communities.
  const pairs = new Map();
  for (const set of authorComms.values()) {
    const ids = [...set].sort();
    for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
      const k = `${ids[i]}|${ids[j]}`;
      pairs.set(k, (pairs.get(k) ?? 0) + 1);
    }
  }
  writeCsv('output/community_overlap.csv', [...pairs.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => {
    const [a, b] = k.split('|');
    return { community_a: name(a), community_b: name(b), shared_posters: n };
  }));

  // Which communities posters from each seed category post in.
  const catRows = [];
  for (const [id, s] of stats) for (const [cat, n] of s.cats) catRows.push({ seed_category: cat, community: name(id), posts: n });
  writeCsv('output/category_by_community.csv', catRows.sort((a, b) => a.seed_category.localeCompare(b.seed_category) || b.posts - a.posts));
  return commRows;
}

const keywords = JSON.parse(fs.readFileSync('keywords.json', 'utf8'));
for (const [category, words] of Object.entries(keywords)) {
  if (ONLY && !ONLY.includes(category)) continue;
  for (const q of words) for (const mode of ['tags', 'default']) queue.search.push({ type: 'search', category, q, mode });
}

// Revisit communities found in earlier runs so each round expands outward from them.
if (args['seed-runs']) {
  const known = readAllCommunities().filter(r => r.type === 'community' && r.tag_id);
  for (const r of known.sort(() => Math.random() - 0.5)) {
    enqueueCommunity(r.tag_id, r.community, `/search?q=${encodeURIComponent(r.community)}&serp_type=tags&tag_id=${r.tag_id}`, 'seed:' + (r.seed_categories.split(/[(|]/)[0].trim() || 'earlier'), true);
  }
}

const next = () => queue.search.shift() ?? queue.community.shift() ?? queue.profile.shift();
const pending = () => queue.search.length + queue.community.length + queue.profile.length;

const t0 = Date.now();
console.log(`Starting: ${queue.search.length} searches, ${TABS} tabs, deep=${DEEP}`);
const browser = await chromium.connectOverCDP('http://localhost:9222');
const ctx = browser.contexts()[0];
let active = 0, done = 0, stopping = false;
process.on('SIGINT', () => { console.log('\nStopping, saving...'); stopping = true; });

async function lightPage() {
  const page = await ctx.newPage();
  await page.route('**/*', route =>
    ['image', 'media', 'font'].includes(route.request().resourceType()) ? route.abort() : route.continue());
  return page;
}

await Promise.all(Array.from({ length: TABS }, async () => {
  const page = await lightPage();
  while (!stopping) {
    const job = next();
    if (!job) { if (active === 0) break; await sleep(1000); continue; }
    active++;
    try {
      const msg = await workers[job.type](page, job);
      console.log(`[${++done}] [${job.category}] ${msg} | posts ${posts.size}, communities ${communities.size}, queued ${pending()}`);
    } catch (e) {
      console.log(`  failed ${job.type}: ${e.message.split('\n')[0]}`);
    }
    active--;
    if (done % 15 === 0) save();
  }
  await page.close().catch(() => {});
}));

// Communities discovered without deep mode still need member counts.
if (!DEEP && !stopping) {
  for (const id of communities.keys()) if (communities.get(id).type === 'community') queue.community.push({ type: 'community', tagId: id, category: communities.get(id).first_category });
  console.log(`Fetching member counts for ${queue.community.length} communities...`);
  await Promise.all(Array.from({ length: TABS }, async () => {
    const page = await lightPage();
    for (let job; !stopping && (job = queue.community.shift());) {
      try { console.log(await workers.community(page, job)); } catch (e) { console.log('  failed:', e.message.split('\n')[0]); }
    }
    await page.close().catch(() => {});
  }));
}

const rows = save();
await browser.close();
console.log(`\nDone in ${Math.round((Date.now() - t0) / 1000)}s. ${posts.size} unique posts, ${communities.size} communities.`);
console.table(rows.slice(0, 30).map(r => ({ community: r.community, members: r.members, posts: r.posts_seen, posters: r.unique_posters, avg_likes: r.avg_likes })));
console.log('Saved output/posts.csv, communities.csv, community_overlap.csv, category_by_community.csv');
process.exit(0);
