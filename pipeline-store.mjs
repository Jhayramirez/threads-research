// Shared state for the checker -> queue -> scraper pipeline, kept in ig-output/pipeline.json.
// The dashboard, ig-checker.mjs and ig-queue.mjs all read-modify-write it, so writes go through
// a temp file + rename: readers never see a half-written file.
import fs from 'node:fs';
import path from 'node:path';

export const FILE = 'ig-output/pipeline.json';
const sleepSync = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const retry = fn => {
  for (let i = 0; ; i++) {
    try { return fn(); } catch (e) { if (i >= 40) throw e; sleepSync(25); }
  }
};

export function load() {
  const state = retry(() => fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, 'utf8')) : {});
  return { checker: {}, runner: {}, finder: {}, items: [], ...state };
}

export function update(fn) {
  const state = load();
  const result = fn(state);
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const tmp = `${FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 1));
  retry(() => fs.renameSync(tmp, FILE));
  return result;
}

export const now = () => new Date().toISOString();
export const findItem = (state, page) => state.items.find(i => i.page.toLowerCase() === String(page).toLowerCase());
export const alive = pid => {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};

export function latestRunDir(page) {
  const root = `ig-output/${page}`;
  if (!fs.existsSync(root)) return null;
  const runs = fs.readdirSync(root).filter(r => fs.existsSync(path.join(root, r, 'summary.json'))).sort();
  return runs.length ? path.join(root, runs.at(-1)) : null;
}

function latestSummary(page) {
  const dir = latestRunDir(page);
  if (!dir) return null;
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'summary.json'), 'utf8')); }
  catch { return null; }
}

// Final answers. A page with one of these is never scraped again.
export const FINAL_STATUSES = ['done', 'no_comments', 'private', 'not_found'];
// Every status a finished scrape can end with (login_required and no_posts are retried later).
export const OUTCOMES = [...FINAL_STATUSES, 'no_posts', 'login_required'];

export function runSummary(page) {
  return latestSummary(page);
}

export function runStatus(page) {
  return latestSummary(page)?.status ?? null;
}

export function scrapeAlreadyDone(page) {
  return FINAL_STATUSES.includes(latestSummary(page)?.status);
}

export function scrapeResume(page) {
  const s = latestSummary(page)?.status;
  return Boolean(s) && !FINAL_STATUSES.includes(s);
}

// A killed or crashed scrape leaves its run summary at "running"; mark it so the dashboard shows the truth.
export function markRun(page, status) {
  const dir = latestRunDir(page);
  if (!dir) return;
  const file = path.join(dir, 'summary.json');
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (s.status === 'running') fs.writeFileSync(file, JSON.stringify({ ...s, status }, null, 2));
}
