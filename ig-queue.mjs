// Scrapes queued pages continuously, up to --tabs at once (one Brave tab each). When the queue is
// empty it waits, so pages the checker passes (or you add) start on their own.
// Usage: node ig-queue.mjs [--tabs 5] [--target-male 1500] [--days 14] [--cloud 1]
//   --cloud pulls --tabs pending InStatsistic pages when the queue is empty (so 15 tabs = 15 pages),
//   scrapes them, then sends back each page's final status and unique male leads.
//   On start it first resumes whatever a crash or restart left unfinished (local state and the
//   pages InStatsistic still holds for this machine). Runs until ig-output/runner.stop appears.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import {
  load, update, now, findItem, markRun, scrapeResume, scrapeAlreadyDone,
  runSummary, alive, FINAL_STATUSES, OUTCOMES,
} from './pipeline-store.mjs';
import { claimPages, heldPages, completePage, releasePage, maleLeadsFromRun, WORKER } from './instatsistic.mjs';

const argv = process.argv.slice(2);
const opts = {};
for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) opts[argv[i].slice(2)] = argv[++i];
const TABS = Math.min(20, Math.max(1, Number(opts.tabs ?? 15)));
const TARGET_MALE = Number(opts['target-male'] ?? 1500);
const DAYS = Number(opts.days ?? 14);
const CLOUD = opts.cloud != null && opts.cloud !== '0' && opts.cloud !== 'false';
const STOP_FILE = 'ig-output/runner.stop';
// Gap between tab starts so Instagram doesn't see many profile loads in the same second.
const START_GAP_MS = 4000;
// Item states that mean "this page has an outcome" (as opposed to queued or running).
const TERMINAL = [...OUTCOMES, 'failed', 'stopped'];

const sleep = ms => new Promise(r => setTimeout(r, ms));
let stopping = false;
let loginNeeded = false;
process.on('SIGTERM', () => { stopping = true; });
process.on('SIGINT', () => { stopping = true; });

fs.mkdirSync('ig-output', { recursive: true });
fs.mkdirSync('logs/ig', { recursive: true });
fs.rmSync(STOP_FILE, { force: true });
const setRunner = patch => update(s => { Object.assign(s.runner, patch); });
const children = new Map();

// Waits until a process is gone (or the timeout passes).
async function waitGone(pid, timeoutMs) {
  const until = Date.now() + timeoutMs;
  while (alive(pid) && Date.now() < until) await sleep(250);
}

// A restart finds pages still "running": stop any scraper left from the last session, then resume them.
async function stopLeftovers() {
  const state = load();
  const leftovers = state.items.filter(i => i.status === 'running' && alive(i.child_pid));
  for (const it of leftovers) { try { process.kill(it.child_pid, 'SIGTERM'); } catch {} }
  for (const it of leftovers) await waitGone(it.child_pid, 10000);
  return leftovers.length;
}

// Pages still held by this machine on InStatsistic join the queue, even if the local state was lost.
async function mergeHeld() {
  let held = [];
  try { held = (await heldPages()).data || []; }
  catch (e) { console.log(`InStatsistic is unreachable, resuming only local pages (${e.message})`); return 0; }
  update(s => {
    for (const row of held) {
      const it = findItem(s, row.username);
      if (it && (it.status === 'queued' || it.status === 'running')) { it.cloud = true; continue; }
      const fields = { stage: 'queue', status: 'queued', cloud: true, uploaded: false, child_pid: null, claimed_at: row.claimed_at || now(), updated_at: now(), last: '', reason: '' };
      if (it) Object.assign(it, fields);
      else s.items.push({ page: row.username, added_at: now(), ...fields });
    }
  });
  return held.length;
}

// Finished pages whose result never reached InStatsistic (the tool stopped first) are sent now.
// Only items explicitly marked uploaded:false count, so results sent by earlier versions are not repeated.
function pendingUploads() {
  return load().items.filter(i => i.cloud && i.uploaded === false && TERMINAL.includes(i.status));
}

async function recover() {
  const killed = await stopLeftovers();
  update(s => {
    for (const it of s.items) if (it.stage === 'queue' && it.status === 'running') Object.assign(it, { status: 'queued', child_pid: null, last: 'resuming after restart' });
  });
  const held = CLOUD ? await mergeHeld() : 0;
  const unsent = CLOUD ? pendingUploads() : [];
  const resuming = load().items.filter(i => i.stage === 'queue' && i.status === 'queued').length;
  if (killed || held || unsent.length || resuming) {
    console.log(`Resuming after restart: ${resuming} page(s) waiting, ${unsent.length} result(s) to send, ${killed} scrape(s) stopped.`);
  }
  for (const it of unsent) {
    const summary = runSummary(it.page);
    await reportCloud(it.page, it.status, summary?.reason || it.reason, it.last);
  }
}

// Sends a finished page to InStatsistic. Stopped and login-blocked pages go back to the queue.
// The result is remembered on the item, so a failed upload is retried on the next start.
function reportCloud(page, status, reason, last) {
  const remember = patch => update(s => { const it = findItem(s, page); if (it) Object.assign(it, patch); });
  if (status === 'stopped' || status === 'login_required') {
    return releasePage(page)
      .then(() => { remember({ uploaded: true }); console.log(`@${page}: released back to InStatsistic`); })
      .catch(e => { remember({ uploaded: false }); console.log(`@${page}: release failed, will retry (${e.message})`); });
  }
  const finalStatus = FINAL_STATUSES.includes(status) ? status : 'error';
  const leads = finalStatus === 'done' ? maleLeadsFromRun(page) : [];
  return completePage(page, { status: finalStatus, leads, error: finalStatus === 'error' ? (reason || last || status) : '' })
    .then(r => {
      remember({ uploaded: true });
      console.log(`@${page}: ${finalStatus}, saved ${r.leads_added || 0} new male lead(s), ${r.duplicates_skipped || 0} duplicate(s) skipped`);
    })
    .catch(e => { remember({ uploaded: false }); console.log(`@${page}: InStatsistic upload failed, will retry on restart (${e.message})`); });
}

function start(page) {
  const resume = scrapeResume(page);
  update(s => {
    const it = findItem(s, page);
    Object.assign(it, { status: 'running', attempts: (it.attempts || 0) + 1, started_at: now(), ended_at: null, exit_code: null, last: resume ? 'resuming' : '', reason: '' });
  });
  const args = ['ig-stats.mjs', page, '--target-male', String(TARGET_MALE), '--max-comments', '2000'];
  if (DAYS) args.push('--days', String(DAYS));
  if (resume) args.push('--resume');
  const log = fs.createWriteStream(`logs/ig/${page}.log`, { flags: 'a' });
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  children.set(page, child);
  update(s => { const it = findItem(s, page); if (it) it.child_pid = child.pid; });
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
    const summary = runSummary(page);
    // A clean exit reports the scrape's own status (done, private, ...); a crash is a failure.
    const ran = code !== 0 ? 'failed' : OUTCOMES.includes(summary?.status) ? summary.status : 'done';
    const outcome = stopping ? 'stopped' : ran;
    const status = update(s => {
      const it = findItem(s, page);
      if (!it || it.status !== 'running') return 'removed';
      Object.assign(it, { status: outcome, exit_code: code, ended_at: now(), child_pid: null, last: last || it.last, reason: summary?.reason || '', uploaded: false });
      return outcome;
    });
    if (status === 'failed' || status === 'stopped') markRun(page, status);
    console.log(`@${page}: ${status}${summary?.reason ? ' (' + summary.reason + ')' : ''}${last ? ' | ' + last : ''}`);
    if (status === 'login_required') {
      loginNeeded = true;
      fs.writeFileSync(STOP_FILE, '');
    }
    if (CLOUD && status !== 'removed') reportCloud(page, status, summary?.reason, last);
  });
  console.log(`@${page}: started${resume ? ' (resuming)' : ''}`);
}

// Pages that were already finished (scraped earlier from the dashboard) are not scraped again.
function settleExisting(page) {
  const summary = runSummary(page);
  const status = OUTCOMES.includes(summary?.status) ? summary.status : 'done';
  update(s => {
    const it = findItem(s, page);
    if (it) Object.assign(it, { status, last: 'already scraped', reason: summary?.reason || '', ended_at: now(), uploaded: false });
  });
  console.log(`@${page}: already ${status}, not scraped again`);
  if (CLOUD) reportCloud(page, status, summary?.reason, 'already scraped');
}

async function claimCloud() {
  try {
    const res = await claimPages(TABS);
    const claimed = res.data || [];
    update(s => {
      for (const row of claimed) {
        const it = findItem(s, row.username);
        const fields = { stage: 'queue', status: 'queued', cloud: true, uploaded: false, claimed_at: now(), updated_at: now(), last: '', reason: '' };
        if (it) Object.assign(it, fields);
        else s.items.push({ page: row.username, added_at: now(), ...fields });
      }
    });
    if (claimed.length) console.log(`InStatsistic: claimed ${claimed.length} page(s)`);
    return claimed.length;
  } catch (e) {
    console.log(`InStatsistic claim failed: ${e.message}`);
    return -1;
  }
}

update(s => {
  s.runner = { pid: process.pid, status: 'running', started_at: now(), tabs: TABS, target_male: TARGET_MALE, days: DAYS, cloud: CLOUD, worker: WORKER, message: 'Starting' };
});
await recover();

let lastStart = 0, lastMessage = '', lastClaim = 0;
while (!stopping && !fs.existsSync(STOP_FILE)) {
  const state = load();
  // Pages removed or reset from the dashboard while scraping are stopped here.
  for (const [page, child] of children) {
    const it = findItem(state, page);
    if (!it || it.status !== 'running') child.kill();
  }
  const waiting = state.items.filter(i => i.stage === 'queue' && i.status === 'queued').length;
  if (CLOUD && children.size === 0 && waiting === 0 && Date.now() - lastClaim > 4000) {
    lastClaim = Date.now();
    if ((await claimCloud()) > 0) continue;
  }
  if (children.size < TABS && Date.now() - lastStart >= START_GAP_MS) {
    const next = state.items.find(i => i.stage === 'queue' && i.status === 'queued' && !children.has(i.page));
    // A cloud page that already has a finished scrape on this machine is settled, not scraped again.
    if (next && next.cloud && scrapeAlreadyDone(next.page)) { settleExisting(next.page); continue; }
    if (next) { start(next.page); lastStart = Date.now(); continue; }
  }
  const message = children.size
    ? `Scraping ${children.size} page${children.size === 1 ? '' : 's'}, ${waiting} waiting`
    : CLOUD ? 'Waiting for InStatsistic pages' : 'Waiting for pages in the queue';
  if (message !== lastMessage) { setRunner({ message }); lastMessage = message; }
  await sleep(2000);
}

stopping = true;
setRunner({ message: 'Stopping' });
for (const child of children.values()) child.kill();
while (children.size) await sleep(500);
setRunner({
  status: 'stopped',
  message: loginNeeded ? 'Instagram asked for a login. Log in in Brave, then press Start again.' : '',
  ended_at: now(),
});
fs.rmSync(STOP_FILE, { force: true });
console.log('Queue runner stopped.');
process.exit(0);
