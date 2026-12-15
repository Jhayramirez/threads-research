// Finds new pages among commenters already scraped. Looks up each account's public
// follower and post counts (no login, no Brave), then adds matches to the checker queue.
// Usage: node ig-finder.mjs [--min-followers 20000] [--min-posts 10] [--concurrency 4]
//   Runs until ig-output/finder.stop appears, waiting for new commenters when caught up.
import fs from 'node:fs';
import path from 'node:path';
import { parseCsv, toHandle } from './csv.mjs';
import { load, update, now, findItem } from './pipeline-store.mjs';
import { lookupProfile } from './ig-profile.mjs';

const argv = process.argv.slice(2);
const opts = {};
for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) opts[argv[i].slice(2)] = argv[++i];
const MIN_FOLLOWERS = Number(opts['min-followers'] ?? 20000);
const MIN_POSTS = Number(opts['min-posts'] ?? 10);
const CONCURRENCY = Math.min(8, Math.max(1, Number(opts.concurrency ?? 4)));
const STOP_FILE = 'ig-output/finder.stop';
const LOOKUPS_FILE = 'ig-output/finder-lookups.json';
const LISTS_DIR = 'page-lists';
const ROOT = 'ig-output';
const SKIP_DIRS = new Set(['archive', 'exported']);

const sleep = ms => new Promise(r => setTimeout(r, ms));
let stopping = false;
const stopRequested = () => stopping || fs.existsSync(STOP_FILE);
process.on('SIGTERM', () => { stopping = true; });
process.on('SIGINT', () => { stopping = true; });

fs.mkdirSync(ROOT, { recursive: true });
fs.rmSync(STOP_FILE, { force: true });
update(s => {
  s.finder = {
    pid: process.pid, status: 'running', started_at: now(),
    min_followers: MIN_FOLLOWERS, min_posts: MIN_POSTS, concurrency: CONCURRENCY,
    current: null, looked_up: 0, passed: 0, added: 0, total: 0, message: 'Starting',
  };
});
const setFinder = patch => update(s => { Object.assign(s.finder, patch); });
function finish(status, message) {
  setFinder({ status, current: null, message, ended_at: now() });
  fs.rmSync(STOP_FILE, { force: true });
  console.log(`Finder ${status}${message ? ': ' + message : ''}`);
  process.exit(0);
}

function loadLookups() {
  try { return fs.existsSync(LOOKUPS_FILE) ? JSON.parse(fs.readFileSync(LOOKUPS_FILE, 'utf8')) : {}; }
  catch { return {}; }
}
function saveLookups(lookups) {
  const tmp = `${LOOKUPS_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(lookups));
  fs.renameSync(tmp, LOOKUPS_FILE);
}

function scrapedHandles() {
  const out = new Set();
  if (!fs.existsSync(ROOT)) return out;
  for (const name of fs.readdirSync(ROOT)) {
    if (SKIP_DIRS.has(name)) continue;
    const dir = path.join(ROOT, name);
    if (fs.statSync(dir).isDirectory()) out.add(name.toLowerCase());
  }
  return out;
}

function listedHandles() {
  const out = new Set();
  if (!fs.existsSync(LISTS_DIR)) return out;
  for (const f of fs.readdirSync(LISTS_DIR).filter(x => x.endsWith('.txt'))) {
    for (const line of fs.readFileSync(path.join(LISTS_DIR, f), 'utf8').split(/\r?\n/)) {
      const h = toHandle(line);
      if (h) out.add(h.toLowerCase());
    }
  }
  return out;
}

function knownHandles() {
  const out = scrapedHandles();
  for (const h of listedHandles()) out.add(h);
  for (const it of load().items) out.add(it.page.toLowerCase());
  return out;
}

function collectCommenters() {
  const seen = new Set();
  const list = [];
  if (!fs.existsSync(ROOT)) return list;
  for (const handle of fs.readdirSync(ROOT)) {
    if (SKIP_DIRS.has(handle)) continue;
    const dir = path.join(ROOT, handle);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const run of fs.readdirSync(dir)) {
      const file = path.join(dir, run, 'commenters.csv');
      if (!fs.existsSync(file)) continue;
      for (const row of parseCsv(fs.readFileSync(file, 'utf8'))) {
        const h = toHandle(row.username);
        if (!h) continue;
        const key = h.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        list.push(h);
      }
    }
  }
  return list;
}

function passes(row) {
  return row.exists === true && row.followers_num >= MIN_FOLLOWERS && row.posts_num >= MIN_POSTS;
}

function needsLookup(prev) {
  if (!prev) return true;
  if (prev.exists === true || prev.exists === false) return false;
  const last = Date.parse(prev.checked_at || 0);
  return !last || Date.now() - last > 30 * 60 * 1000;
}

function addIfNew(handle, row) {
  return update(s => {
    if (findItem(s, handle)) return false;
    s.items.push({
      page: handle,
      stage: 'check',
      status: 'pending',
      added_at: now(),
      updated_at: now(),
      source: 'finder',
      lookup: { name: row.name || '', followers: row.followers_num, posts: row.posts_num },
    });
    s.finder.added = (s.finder.added || 0) + 1;
    s.finder.passed = (s.finder.passed || 0) + 1;
    return true;
  });
}

let lookups = loadLookups();
let idle = false;

while (!stopRequested()) {
  const known = knownHandles();
  const commenters = collectCommenters();
  const candidates = commenters.filter(h => !known.has(h.toLowerCase()));
  const todo = [];
  let queuedFromCache = 0;
  let cached = 0;
  for (const h of candidates) {
    const prev = lookups[h.toLowerCase()];
    if (!needsLookup(prev)) {
      cached++;
      if (passes(prev) && addIfNew(h, prev)) queuedFromCache++;
      continue;
    }
    todo.push(h);
  }

  let lookedUp = cached;
  setFinder({
    total: candidates.length,
    looked_up: lookedUp,
    current: null,
    message: todo.length
      ? `Looking up ${todo.length} of ${candidates.length} commenters`
      : `Caught up · ${candidates.length} commenters checked · waiting for new scrapes`,
  });
  if (queuedFromCache) console.log(`Queued ${queuedFromCache} from earlier lookups`);

  if (!todo.length) {
    if (!idle) console.log('Caught up, waiting for new commenters');
    idle = true;
    await sleep(15000);
    continue;
  }
  idle = false;

  let i = 0;
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, todo.length) }, async () => {
    for (;;) {
      if (stopRequested()) return;
      const handle = todo[i++];
      if (!handle) return;
      setFinder({ current: handle, message: `Looking up @${handle}` });
      const row = await lookupProfile(handle);
      lookups[handle.toLowerCase()] = { ...row, checked_at: now() };
      lookedUp++;
      if (lookedUp % 10 === 0) {
        saveLookups(lookups);
        setFinder({ looked_up: lookedUp, current: handle, message: `Looking up @${handle}` });
      }
      if (passes(row)) {
        const added = addIfNew(handle, row);
        console.log(`@${handle}: ${row.followers || row.followers_num} followers, ${row.posts_num} posts${added ? ' → checker' : ' (already in list)'}`);
      } else if (row.exists === false) {
        console.log(`@${handle}: not found`);
      } else if (row.exists == null) {
        console.log(`@${handle}: ${row.error || 'lookup failed'}`);
      }
    }
  }));
  saveLookups(lookups);
  setFinder({ looked_up: lookedUp, current: null });
}

saveLookups(lookups);
finish('stopped', '');
