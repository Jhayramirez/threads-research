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

// A killed or crashed scrape leaves its run summary at "running"; mark it so the dashboard shows the truth.
export function markRun(page, status) {
  const root = `ig-output/${page}`;
  if (!fs.existsSync(root)) return;
  const runs = fs.readdirSync(root).filter(r => fs.existsSync(path.join(root, r, 'summary.json'))).sort();
  if (!runs.length) return;
  const file = path.join(root, runs.at(-1), 'summary.json');
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (s.status === 'running') fs.writeFileSync(file, JSON.stringify({ ...s, status }, null, 2));
}
