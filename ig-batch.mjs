// Runs ig-stats.mjs for many Instagram pages in parallel, one Brave tab per page.
// Usage: node ig-batch.mjs <page|url> [more pages...] [--tabs 10] [--target-male 1500] [--days 14]
//   Pages beyond --tabs wait for a free tab. Status is written to ig-output/batch.json for the dashboard.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { toHandle } from './csv.mjs';

const argv = process.argv.slice(2);
const opts = {};
const pages = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i].startsWith('--')) opts[argv[i].slice(2)] = argv[++i];
  else pages.push(...argv[i].split(/[\s,]+/));
}
const TABS = Math.min(10, Math.max(1, Number(opts.tabs ?? 10)));
const TARGET_MALE = Number(opts['target-male'] ?? 1500);
const DAYS = Number(opts.days ?? 14);
const handles = [...new Set(pages.map(toHandle).filter(Boolean))];
if (!handles.length) { console.log('usage: node ig-batch.mjs <page|url> [...] [--tabs 10] [--target-male 1500] [--days 14]'); process.exit(1); }

const STATUS = 'ig-output/batch.json';
const STOP_FILE = 'ig-output/batch.stop';
fs.mkdirSync('ig-output', { recursive: true });
fs.mkdirSync('logs/ig', { recursive: true });
fs.rmSync(STOP_FILE, { force: true });
const batch = {
  pid: process.pid,
  status: 'running',
  started_at: new Date().toISOString(),
  ended_at: null,
  tabs: TABS,
  target_male: TARGET_MALE,
  days: DAYS,
  items: handles.map(page => ({ page, status: 'queued', started_at: null, ended_at: null, exit_code: null, last: '' })),
};
const save = () => fs.writeFileSync(STATUS, JSON.stringify(batch, null, 2));
save();

const children = new Set();
let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  for (const c of children) c.kill('SIGTERM');
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
// Windows can't deliver SIGTERM to a handler, so the dashboard also asks to stop via a file.
const stopPoll = setInterval(() => { if (fs.existsSync(STOP_FILE)) stop(); }, 2000);

// A killed or crashed run leaves its summary at "running"; mark it so the dashboard shows the truth.
function markRun(page, status) {
  const root = `ig-output/${page}`;
  if (!fs.existsSync(root)) return;
  const runs = fs.readdirSync(root).filter(r => fs.existsSync(path.join(root, r, 'summary.json'))).sort();
  if (!runs.length) return;
  const file = path.join(root, runs.at(-1), 'summary.json');
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (s.status === 'running') fs.writeFileSync(file, JSON.stringify({ ...s, status }, null, 2));
}

function run(item) {
  return new Promise(resolve => {
    item.status = 'running';
    item.started_at = new Date().toISOString();
    save();
    const log = fs.createWriteStream(`logs/ig/${item.page}.log`, { flags: 'a' });
    const args = ['ig-stats.mjs', item.page, '--target-male', String(TARGET_MALE), '--max-comments', '2000'];
    if (DAYS) args.push('--days', String(DAYS));
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    children.add(child);
    const onData = buf => {
      log.write(buf);
      const line = buf.toString().trim().split('\n').filter(Boolean).at(-1);
      if (line) { item.last = line.slice(0, 200); save(); }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('close', code => {
      children.delete(child);
      log.end();
      item.exit_code = code;
      item.ended_at = new Date().toISOString();
      item.status = stopping ? 'stopped' : code === 0 ? 'done' : 'failed';
      if (item.status !== 'done') markRun(item.page, item.status);
      save();
      console.log(`@${item.page}: ${item.status}${item.last ? ' | ' + item.last : ''}`);
      resolve();
    });
  });
}

console.log(`Batch: ${handles.length} pages, ${TABS} tabs, target ${TARGET_MALE} males, last ${DAYS || 'all'} days`);
const queue = [...batch.items];
await Promise.all(Array.from({ length: Math.min(TABS, queue.length) }, async (_, slot) => {
  // Stagger tab starts so Instagram doesn't see 10 profile loads in the same second.
  await new Promise(r => setTimeout(r, slot * 4000));
  for (let item; !stopping && (item = queue.shift());) await run(item);
}));

for (const item of batch.items) if (item.status === 'queued') item.status = 'stopped';
clearInterval(stopPoll);
fs.rmSync(STOP_FILE, { force: true });
batch.status = stopping ? 'stopped' : 'done';
batch.ended_at = new Date().toISOString();
save();
console.log(`Batch ${batch.status}.`);
process.exit(0);
