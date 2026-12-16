// Tracks the Brave tab each scrape opens so it can be closed when the scrape ends.
// Tabs left behind by scrapes that were killed (Stop.bat, a crash) are closed the next time a scrape starts.
import fs from 'node:fs';
import path from 'node:path';

const DIR = 'ig-output/tabs';
const DEVTOOLS = 'http://127.0.0.1:9222';
const fileFor = pid => path.join(DIR, `${pid}.json`);

function readTrack() {
  try { return JSON.parse(fs.readFileSync(fileFor(process.pid), 'utf8')); } catch { return { pid: process.pid, targetIds: [] }; }
}

function writeTrack(ids, targetId) {
  fs.mkdirSync(DIR, { recursive: true });
  const targetIds = [...new Set(ids.filter(Boolean))];
  fs.writeFileSync(fileFor(process.pid), JSON.stringify({ pid: process.pid, targetId: targetId || targetIds[0] || null, targetIds }));
}

// One file per scrape process, so parallel scrapes never write the same file.
export function trackTab(targetId) {
  const prev = readTrack();
  const ids = [...(prev.targetIds || []), prev.targetId, targetId];
  writeTrack(ids, targetId);
}

export function trackTabs(targetIds) {
  writeTrack(targetIds);
}

export function untrackTab() {
  fs.rmSync(fileFor(process.pid), { force: true });
}

export async function closeTab(targetId) {
  if (!targetId) return false;
  try {
    const res = await fetch(`${DEVTOOLS}/json/close/${targetId}`, { signal: AbortSignal.timeout(3000) });
    return res.ok;
  } catch {
    return false;
  }
}

const alive = pid => {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};

export async function closeOrphanTabs() {
  if (!fs.existsSync(DIR)) return 0;
  let closed = 0;
  for (const name of fs.readdirSync(DIR)) {
    const pid = Number(name.replace(/\.json$/, ''));
    if (!pid || pid === process.pid || alive(pid)) continue;
    const full = path.join(DIR, name);
    try {
      const rec = JSON.parse(fs.readFileSync(full, 'utf8'));
      const ids = [...new Set([rec.targetId, ...(rec.targetIds || [])].filter(Boolean))];
      for (const id of ids) if (await closeTab(id)) closed++;
    } catch {}
    fs.rmSync(full, { force: true });
  }
  return closed;
}
