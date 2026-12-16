// Tracks the Brave tab each scrape opens so it can be closed when the scrape ends.
// Tabs left behind by scrapes that were killed (Stop.bat, a crash) are closed the next time a scrape starts.
import fs from 'node:fs';
import path from 'node:path';

const DIR = 'ig-output/tabs';
const DEVTOOLS = 'http://127.0.0.1:9222';
const fileFor = pid => path.join(DIR, `${pid}.json`);

// One file per scrape process, so parallel scrapes never write the same file.
export function trackTab(targetId) {
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(fileFor(process.pid), JSON.stringify({ pid: process.pid, targetId }));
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
      const { targetId } = JSON.parse(fs.readFileSync(full, 'utf8'));
      if (await closeTab(targetId)) closed++;
    } catch {}
    fs.rmSync(full, { force: true });
  }
  return closed;
}
