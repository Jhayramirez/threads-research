// Scrapes queued pages continuously, up to --tabs at once (one Brave tab each). When the queue is
// empty it waits, so pages the checker passes (or you add) start on their own.
// Usage: node ig-queue.mjs [--tabs 5] [--target-male 1500] [--days 14]
//   Runs until ig-output/runner.stop appears.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { load, update, now, findItem, markRun } from './pipeline-store.mjs';

const argv = process.argv.slice(2);
const opts = {};
for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) opts[argv[i].slice(2)] = argv[++i];
const TABS = Math.min(10, Math.max(1, Number(opts.tabs ?? 5)));
const TARGET_MALE = Number(opts['target-male'] ?? 1500);
const DAYS = Number(opts.days ?? 14);
const STOP_FILE = 'ig-output/runner.stop';
// Gap between tab starts so Instagram doesn't see many profile loads in the same second.
const START_GAP_MS = 4000;

const sleep = ms => new Promise(r => setTimeout(r, ms));
let stopping = false;
process.on('SIGTERM', () => { stopping = true; });
process.on('SIGINT', () => { stopping = true; });

fs.mkdirSync('ig-output', { recursive: true });
fs.mkdirSync('logs/ig', { recursive: true });
fs.rmSync(STOP_FILE, { force: true });
update(s => {
  s.runner = { pid: process.pid, status: 'running', started_at: now(), tabs: TABS, target_male: TARGET_MALE, days: DAYS, message: 'Starting' };
  for (const it of s.items) if (it.stage === 'queue' && it.status === 'running') it.status = 'queued';
});
const setRunner = patch => update(s => { Object.assign(s.runner, patch); });

const children = new Map();

function start(page) {
  const resume = update(s => {
    const it = findItem(s, page);
    const again = (it.attempts || 0) > 0;
    Object.assign(it, { status: 'running', attempts: (it.attempts || 0) + 1, started_at: now(), ended_at: null, exit_code: null, last: '' });
    return again && fs.existsSync(`ig-output/${page}`);
  });
  const args = ['ig-stats.mjs', page, '--target-male', String(TARGET_MALE), '--max-comments', '2000'];
  if (DAYS) args.push('--days', String(DAYS));
  if (resume) args.push('--resume');
  const log = fs.createWriteStream(`logs/ig/${page}.log`, { flags: 'a' });
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  children.set(page, child);
  let last = '', savedAt = 0;
  const onData = buf => {
    log.write(buf);
    const line = buf.toString().trim().split('\n').filter(Boolean).at(-1);
    if (!line) return;
    last = line.slice(0, 200);
    if (Date.now() - savedAt > 3000) {
      savedAt = Date.now();
      update(s => { const it = findItem(s, page); if (it) it.last = last; });
    }
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('close', code => {
    children.delete(page);
    log.end();
    const status = update(s => {
      const it = findItem(s, page);
      if (!it || it.status !== 'running') return 'removed';
      const result = stopping ? 'stopped' : code === 0 ? 'done' : 'failed';
      Object.assign(it, { status: result, exit_code: code, ended_at: now(), last: last || it.last });
      return result;
    });
    if (status !== 'done') markRun(page, status === 'failed' ? 'failed' : 'stopped');
    console.log(`@${page}: ${status}${last ? ' | ' + last : ''}`);
  });
  console.log(`@${page}: started${resume ? ' (resuming)' : ''}`);
}

let lastStart = 0, lastMessage = '';
while (!stopping && !fs.existsSync(STOP_FILE)) {
  const state = load();
  // Pages removed or reset from the dashboard while scraping are stopped here.
  for (const [page, child] of children) {
    const it = findItem(state, page);
    if (!it || it.status !== 'running') child.kill();
  }
  if (children.size < TABS && Date.now() - lastStart >= START_GAP_MS) {
    const next = state.items.find(i => i.stage === 'queue' && i.status === 'queued' && !children.has(i.page));
    if (next) { start(next.page); lastStart = Date.now(); continue; }
  }
  const waiting = state.items.filter(i => i.stage === 'queue' && i.status === 'queued').length;
  const message = children.size
    ? `Scraping ${children.size} page${children.size === 1 ? '' : 's'}, ${waiting} waiting`
    : 'Waiting for pages in the queue';
  if (message !== lastMessage) { setRunner({ message }); lastMessage = message; }
  await sleep(2000);
}

stopping = true;
setRunner({ message: 'Stopping' });
for (const child of children.values()) child.kill();
while (children.size) await sleep(500);
setRunner({ status: 'stopped', message: '', ended_at: now() });
fs.rmSync(STOP_FILE, { force: true });
console.log('Queue runner stopped.');
process.exit(0);
