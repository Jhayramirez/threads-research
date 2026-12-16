// Local dashboard for ig-output/. Usage: node dashboard.mjs  ->  http://localhost:4545
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execSync } from 'node:child_process';
import { parseCsv, uniqueUsernames, toHandle } from './csv.mjs';
import { load as loadPipeline, update as updatePipeline, findItem, now, alive, scrapeAlreadyDone, scrapeResume, runSummary, FINAL_STATUSES, OUTCOMES } from './pipeline-store.mjs';
// Same meaning as in ig-queue.mjs: the page has an outcome, not queued or running.
const TERMINAL_STATES = [...OUTCOMES, 'failed', 'stopped'];
import { nicheSummaries, handlesForNiches, NICHES } from './niches.mjs';
import { syncItems, bulkLeads, maleLeadsFromAllRuns, INSTATISTIC_URL } from './instatsistic.mjs';

const ROOT = 'ig-output';
const PORT = 4545;
const HTML_FILE = new URL('./dashboard.html', import.meta.url);

function collect() {
  if (!fs.existsSync(ROOT)) return [];
  const pages = [];
  for (const handle of fs.readdirSync(ROOT)) {
    if (handle === 'archive' || handle === 'exported') continue;
    const dir = path.join(ROOT, handle);
    if (!fs.statSync(dir).isDirectory()) continue;
    const runs = fs.readdirSync(dir).filter(r => fs.existsSync(path.join(dir, r, 'summary.json'))).sort();
    if (!runs.length) continue;
    const latest = path.join(dir, runs.at(-1));
    const summary = JSON.parse(fs.readFileSync(path.join(latest, 'summary.json'), 'utf8'));
    const commentersFile = path.join(latest, 'commenters.csv');
    const commenters = fs.existsSync(commentersFile) ? parseCsv(fs.readFileSync(commentersFile, 'utf8')) : [];
    pages.push({ ...summary, page: summary.page || handle, run: runs.at(-1), commenters });
  }
  return pages;
}

function pageSummaries(pages) {
  return pages.map(p => ({
    page: p.page,
    followers: p.followers || null,
    status: p.status || 'done',
    updated: p.captured_at || null,
    target_male: p.target_male || null,
    days: p.days || null,
    male: uniqueUsernames(p.commenters, 'male').length,
  })).sort((a, b) => b.male - a.male);
}

function maleLeads(pages) {
  const leads = new Map();
  for (const p of pages) {
    for (const c of p.commenters) {
      if (c.gender_guess !== 'male' || !c.username) continue;
      const key = c.username.toLowerCase();
      const lead = leads.get(key) || { username: c.username, name: c.name || '', pages: [], comment: '', commented_at: '' };
      if (!lead.pages.includes(p.page)) lead.pages.push(p.page);
      if (!lead.name && c.name) lead.name = c.name;
      if ((c.commented_at || '') >= lead.commented_at) { lead.commented_at = c.commented_at || ''; lead.comment = c.comment || lead.comment; }
      leads.set(key, lead);
    }
  }
  return [...leads.values()].sort((a, b) => b.commented_at.localeCompare(a.commented_at) || a.username.localeCompare(b.username));
}

const BATCH_FILE = path.join(ROOT, 'batch.json');
function readBatch() {
  if (!fs.existsSync(BATCH_FILE)) return null;
  const b = JSON.parse(fs.readFileSync(BATCH_FILE, 'utf8'));
  if (b.status === 'running' && !alive(b.pid)) b.status = 'stopped';
  return b;
}

const FOCUS_FILE = path.join(ROOT, 'focus.json');
function readFocus() {
  if (!fs.existsSync(FOCUS_FILE)) return null;
  const f = JSON.parse(fs.readFileSync(FOCUS_FILE, 'utf8'));
  if (f.status === 'running' && !alive(f.pid)) f.status = 'stopped';
  return f;
}

async function startFocus(body) {
  const handle = toHandle(body.page);
  if (!handle) return { error: 'Enter one Instagram page.' };
  const cur = readFocus();
  if (cur?.status === 'running') return { error: `Focus is already running @${cur.page}. Stop it first.` };
  const tabs = Math.min(15, Math.max(1, Number(body.tabs) || 10));
  const days = Math.max(1, Number(body.days) || 60);
  return launch('ig-focus.mjs', [handle, '--tabs', String(tabs), '--days', String(days)], 'logs/ig-focus.log', { page: handle, tabs, days });
}

function stopFocus() {
  const f = readFocus();
  if (f?.status !== 'running') return { error: 'Focus is not running.' };
  fs.mkdirSync(ROOT, { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'focus.stop'), '');
  if (process.platform === 'win32') {
    try { execSync(`taskkill /PID ${f.pid} /T /F`, { stdio: 'ignore' }); } catch {}
  } else {
    try { process.kill(f.pid, 'SIGTERM'); } catch {}
  }
  return { ok: true };
}

const LISTS_DIR = 'page-lists';
const readList = name => [...new Set(fs.readFileSync(path.join(LISTS_DIR, name + '.txt'), 'utf8').split(/\r?\n/).map(toHandle).filter(Boolean))];
function pageLists() {
  if (!fs.existsSync(LISTS_DIR)) return [];
  return fs.readdirSync(LISTS_DIR).filter(f => f.endsWith('.txt')).sort()
    .map(f => f.slice(0, -4)).map(name => ({ name, count: readList(name).length }));
}

// What the Run page shows for one page: live counts from its latest run summary.
function pageProgress(page) {
  const s = runSummary(page);
  if (!s) return null;
  const last = Date.parse(s.updated_at || s.captured_at || '') || 0;
  return {
    status: s.status,
    phase: s.phase || '',
    current_post: s.current_post || '',
    posts: s.posts_sampled || 0,
    no_comment: s.posts_no_comment || 0,
    males: s.male || 0,
    comments: s.unique_commenters || 0,
    target_male: s.target_male || null,
    target_reached: s.target_reached ?? null,
    stalled: s.status === 'running' && Date.now() - last > 3 * 60 * 1000,
    reason: s.reason || '',
  };
}

function scrapedPages() {
  if (!fs.existsSync(ROOT)) return [];
  return fs.readdirSync(ROOT).filter(handle => {
    const dir = path.join(ROOT, handle);
    return fs.statSync(dir).isDirectory() && handle !== 'archive' && handle !== 'exported' && handle !== 'tabs';
  });
}

// Pages finished on this machine (done, private, no comments, not found) and their male leads.
function finishedRuns() {
  const out = [];
  for (const handle of scrapedPages()) {
    const s = runSummary(handle);
    if (!FINAL_STATUSES.includes(s?.status)) continue;
    out.push({ page: handle, status: s.status, leads: maleLeadsFromAllRuns(handle) });
  }
  return out;
}

// Male usernames from every past scrape on this computer. A page still running is left alone.
function scrapedLeadRuns() {
  const out = [];
  for (const handle of scrapedPages()) {
    const s = runSummary(handle);
    if (s?.status === 'running') continue;
    const leads = maleLeadsFromAllRuns(handle);
    if (!leads.length) continue;
    out.push({ page: handle, status: FINAL_STATUSES.includes(s?.status) ? s.status : 'done', leads });
  }
  return out;
}

function scrapedLeadCounts() {
  const runs = scrapedLeadRuns();
  return { pages: runs.length, leads: runs.reduce((n, r) => n + r.leads.length, 0) };
}

// Short, plain fields. A comment with a broken character makes PHP drop the whole request,
// and Laravel then says "The items field is required."
const SYNC_LEADS_PER_REQUEST = 40;
const plain = (value, max) => String(value ?? '').replace(/[\u0000-\u001F\uD800-\uDFFF]/g, '').slice(0, max);

function slimLead(lead) {
  const username = plain(lead.username, 30);
  if (!/^[a-z0-9._]{1,30}$/i.test(username)) return null;
  return {
    username,
    name: plain(lead.name, 80),
    comment: plain(lead.comment, 140),
    commented_at: plain(lead.commented_at, 32),
    gender: 'male',
  };
}

function packRuns(runs) {
  const pieces = [];
  for (const r of runs) {
    const leads = [];
    for (const lead of r.leads || []) {
      const slim = slimLead(lead);
      if (slim) leads.push(slim);
    }
    if (!leads.length) { pieces.push({ page: r.page, status: r.status, leads: [] }); continue; }
    for (let i = 0; i < leads.length; i += SYNC_LEADS_PER_REQUEST) {
      pieces.push({ page: r.page, status: r.status, leads: leads.slice(i, i + SYNC_LEADS_PER_REQUEST) });
    }
  }
  const chunks = [];
  let cur = [], curLeads = 0;
  for (const piece of pieces) {
    if (cur.length && (cur.length >= 10 || curLeads + piece.leads.length > SYNC_LEADS_PER_REQUEST)) {
      chunks.push(cur);
      cur = [];
      curLeads = 0;
    }
    cur.push(piece);
    curLeads += piece.leads.length;
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

function addTotals(totals, res) {
  for (const k of Object.keys(totals)) totals[k] += res[k] || 0;
}

// A rejected batch is cut in half and sent again, down to one lead.
async function sendChunk(chunk, totals) {
  try {
    addTotals(totals, await syncItems(chunk));
  } catch (e) {
    if (chunk.length > 1) {
      const mid = Math.ceil(chunk.length / 2);
      await sendChunk(chunk.slice(0, mid), totals);
      await sendChunk(chunk.slice(mid), totals);
      return;
    }
    const item = chunk[0];
    if (!item || (item.leads?.length || 0) <= 1) throw e;
    const mid = Math.ceil(item.leads.length / 2);
    await sendChunk([{ ...item, leads: item.leads.slice(0, mid) }], totals);
    await sendChunk([{ ...item, leads: item.leads.slice(mid) }], totals);
  }
}

async function sendRuns(runs) {
  const chunks = packRuns(runs);
  const totals = { pages_created: 0, pages_updated: 0, leads_added: 0, duplicates_skipped: 0, invalid: 0 };
  try {
    for (const chunk of chunks) await sendChunk(chunk, totals);
  } catch (e) {
    return { error: `Sync stopped: ${e.message}. Saved ${totals.leads_added} new male lead(s) before the error. Press the button again. Usernames already saved are skipped.`, pages: runs.length, ...totals };
  }
  return { ok: true, pages: runs.length, ...totals };
}

// The finished-pages button marks every finished target page (done, private, no comments,
// not found) and uploads its male leads in stepped 2,000-lead batches, just like syncLeads.
const BULK_LEADS = 2000;
let finishedPush = null;
let leadPush = null;

function bulkPieces(runs, includeEmpty = false) {
  const pieces = [];
  for (const r of runs) {
    const leads = [];
    for (const lead of r.leads || []) {
      const slim = slimLead(lead);
      if (slim) leads.push(slim);
    }
    if (!leads.length) {
      if (includeEmpty) pieces.push({ page: r.page, status: r.status, leads: [] });
      continue;
    }
    for (let i = 0; i < leads.length; i += BULK_LEADS) {
      pieces.push({ page: r.page, status: r.status, leads: leads.slice(i, i + BULK_LEADS) });
    }
  }
  return pieces;
}

async function stepPush(jobRef, runsFn, includeEmpty, emptyMsg) {
  let job = jobRef.get();
  if (!job) {
    const runs = runsFn();
    const pieces = bulkPieces(runs, includeEmpty);
    const total = pieces.reduce((n, piece) => n + piece.leads.length, 0);
    if (!pieces.length) return { ok: true, done: true, message: emptyMsg, pages: 0, leads: 0, leads_added: 0, duplicates_skipped: 0 };
    job = { pieces, index: 0, pages: runs.length, total, totals: { leads_added: 0, duplicates_skipped: 0 } };
    jobRef.set(job);
  }
  if (job.index >= job.pieces.length) {
    const done = { ok: true, done: true, pages: job.pages, leads: job.total, ...job.totals, message: `Finished ${job.pages} page(s). ${job.totals.leads_added} new male lead(s), ${job.totals.duplicates_skipped} already in InStatsistic.` };
    jobRef.set(null);
    return done;
  }
  const piece = job.pieces[job.index];
  try {
    const res = await bulkLeads(piece.page, piece.status, piece.leads);
    job.totals.leads_added += res.leads_added || 0;
    job.totals.duplicates_skipped += res.duplicates_skipped || 0;
    job.index++;
  } catch (e) {
    const left = job.pieces.length - job.index;
    return { error: `Batch failed: ${e.message}. ${left} batches left. Press the button again to continue. Already-saved usernames are skipped.`, done: false, pages: job.pages, leads: job.total, ...job.totals };
  }
  const left = job.pieces.length - job.index;
  if (!left) {
    const done = { ok: true, done: true, pages: job.pages, leads: job.total, ...job.totals, message: `Finished ${job.pages} page(s). ${job.totals.leads_added} new male lead(s), ${job.totals.duplicates_skipped} already in InStatsistic.` };
    jobRef.set(null);
    return done;
  }
  return { ok: true, done: false, pages: job.pages, leads: job.total, ...job.totals, message: `Saved ${job.totals.leads_added} new, skipped ${job.totals.duplicates_skipped} duplicates. ${left} batches left.` };
}

function syncFinished() {
  return stepPush({ get: () => finishedPush, set: v => { finishedPush = v; } }, finishedRuns, true, 'Nothing finished to sync yet.');
}

function syncLeads() {
  return stepPush({ get: () => leadPush, set: v => { leadPush = v; } }, scrapedLeadRuns, false, 'No scraped male leads on this computer yet.');
}

// The Run page's view: a local batch if one is running, else the InStatsistic queue run, else the last local batch.
function batchView() {
  const withProgress = items => items.map(it => ({ ...it, progress: pageProgress(it.page) }));
  const local = readBatch();
  if (local?.status === 'running') return { ...local, items: withProgress(local.items) };

  const p = pipelineState();
  const r = p.runner;
  if (r?.cloud && r.started_at) {
    const since = Date.parse(r.started_at);
    // Unfinished pages stay listed across restarts; finished ones show only if claimed in this run.
    const rows = p.items
      .filter(i => i.cloud && (!TERMINAL_STATES.includes(i.status) || (i.claimed_at && Date.parse(i.claimed_at) >= since)))
      .slice(-300)
      .map(it => ({ page: it.page, status: it.status, last: it.last || it.reason || '' }));
    return {
      status: r.status === 'running' ? 'running' : 'stopped',
      cloud: true,
      tabs: r.tabs,
      target_male: r.target_male,
      days: r.days,
      started_at: r.started_at,
      message: r.message || '',
      items: withProgress(rows),
    };
  }
  return local ? { ...local, items: withProgress(local.items) } : null;
}

function startBatch({ pages, tabs, target_male, days, cloud }) {
  const current = readBatch();
  if (current?.status === 'running') return { error: 'A batch is already running. Stop it first.' };
  const handles = [...new Set(String(pages || '').split(/[\s,]+/).map(toHandle).filter(Boolean))];
  if (cloud || !handles.length) {
    return startWorker('runner', { tabs: tabs || 15, target_male, days, cloud: true });
  }
  const skipped = handles.filter(scrapeAlreadyDone).length;
  const resuming = handles.filter(scrapeResume).length;
  return launch('ig-batch.mjs', [...handles,
    '--tabs', String(Math.min(20, Math.max(1, Number(tabs) || 10))),
    '--target-male', String(Math.max(1, Number(target_male) || 1500)),
    '--days', String(Math.max(0, Number(days) || 0))], 'logs/ig-batch.log', { pages: handles, skipped, resuming });
}

// Starts a background script that outlives the dashboard; reports it if it dies in the first 3 seconds.
function launch(script, args, logFile, okResult = {}) {
  fs.mkdirSync('logs', { recursive: true });
  const out = fs.openSync(logFile, 'a');
  const child = spawn(process.execPath, [script, ...args], { detached: true, stdio: ['ignore', out, out], windowsHide: true });
  child.unref();
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve({ ok: true, ...okResult }), 3000);
    const fail = why => { clearTimeout(timer); resolve({ error: `${script} crashed on start (${why}). Open Debug and copy it.\n` + tail(logFile, 15) }); };
    child.on('error', e => fail(e.message));
    child.on('exit', code => { if (code !== 0) fail(`exit code ${code}`); });
  });
}

const WORKERS = {
  checker: { script: 'ig-checker.mjs', log: 'logs/ig-checker.log', stop: 'ig-output/checker.stop' },
  runner: { script: 'ig-queue.mjs', log: 'logs/ig-queue.log', stop: 'ig-output/runner.stop' },
  finder: { script: 'ig-finder.mjs', log: 'logs/ig-finder.log', stop: 'ig-output/finder.stop' },
};
const WORKER_LABEL = { checker: 'checker', runner: 'scraper queue', finder: 'page finder' };
const clampNum = (v, min, max, dflt) => String(Math.min(max, Math.max(min, Number.isFinite(Number(v)) && v !== '' ? Number(v) : dflt)));
function workerArgs(kind, body) {
  if (kind === 'checker') return ['--min-comments', clampNum(body.min_comments, 0, 1e7, 100), '--days', clampNum(body.days, 0, 3650, 14)];
  if (kind === 'finder') return ['--min-followers', clampNum(body.min_followers, 0, 1e9, 20000), '--min-posts', clampNum(body.min_posts, 0, 1e7, 10)];
  const args = ['--tabs', clampNum(body.tabs, 1, 20, 15), '--target-male', clampNum(body.target_male, 1, 1e7, 1500), '--days', clampNum(body.days, 0, 3650, 14)];
  if (kind === 'runner' && body.cloud) args.push('--cloud', '1');
  return args;
}

function pipelineState() {
  const s = loadPipeline();
  for (const k of Object.keys(WORKERS)) if (s[k].status === 'running' && !alive(s[k].pid)) s[k].status = 'stopped';
  return s;
}

function addToPipeline({ pages, niches, stage }) {
  const nicheIds = [...new Set([].concat(niches || []).filter(id => NICHES.some(n => n.id === id)))];
  const handles = [];
  const seen = new Set();
  const push = (page, niche) => {
    const h = toHandle(page);
    if (!h || seen.has(h.toLowerCase())) return;
    seen.add(h.toLowerCase());
    handles.push({ page: h, niche });
  };
  if (nicheIds.length) {
    for (const id of nicheIds) for (const page of handlesForNiches([id])) push(page, id);
  } else {
    for (const page of String(pages || '').split(/[\s,]+/)) push(page, null);
  }
  if (!handles.length) return { error: niches?.length ? 'Pick at least one niche.' : 'Add at least one Instagram page or URL.' };
  const toQueue = stage === 'queue';
  return updatePipeline(s => {
    let added = 0;
    for (const { page, niche } of handles) {
      if (findItem(s, page)) continue;
      s.items.push({ page, stage: toQueue ? 'queue' : 'check', status: toQueue ? 'queued' : 'pending', added_at: now(), updated_at: now(), ...(niche ? { niche } : {}) });
      added++;
    }
    return { ok: true, added, skipped: handles.length - added };
  });
}

function pipelineItem({ page, action }) {
  return updatePipeline(s => {
    const it = findItem(s, page);
    if (!it) return { error: `@${page} is not in the list.` };
    if (action === 'remove') s.items = s.items.filter(x => x !== it);
    else if (action === 'retry') it.status = it.stage === 'check' ? 'pending' : 'queued';
    else if (action === 'queue') Object.assign(it, { stage: 'queue', status: 'queued', queued_at: now() });
    else return { error: 'Unknown action.' };
    it.updated_at = now();
    return { ok: true };
  });
}

function clearPipeline({ stage, statuses }) {
  const drop = new Set([].concat(statuses || []));
  return updatePipeline(s => {
    const before = s.items.length;
    s.items = s.items.filter(i => !(i.stage === stage && drop.has(i.status)));
    return { ok: true, removed: before - s.items.length };
  });
}

async function startWorker(kind, body) {
  if (!WORKERS[kind]) return { error: 'Unknown worker.' };
  if (pipelineState()[kind].status === 'running') return { error: `The ${WORKER_LABEL[kind]} is already running.` };
  const result = await launch(WORKERS[kind].script, workerArgs(kind, body), WORKERS[kind].log);
  return body.cloud ? { ...result, cloud: true } : result;
}

function stopWorker(kind) {
  const w = pipelineState()[kind];
  if (w.status !== 'running') return { error: 'It is not running.' };
  fs.writeFileSync(WORKERS[kind].stop, '');
  if (process.platform !== 'win32') { try { process.kill(w.pid, 'SIGTERM'); } catch {} }
  return { ok: true };
}

function stopBatch() {
  const p = pipelineState();
  if (p.runner?.cloud && p.runner.status === 'running') return stopWorker('runner');
  const b = readBatch();
  if (b?.status !== 'running') return { error: 'No batch is running.' };
  fs.writeFileSync(path.join(ROOT, 'batch.stop'), '');
  if (process.platform !== 'win32') process.kill(b.pid, 'SIGTERM');
  return { ok: true };
}

const tail = (file, n) => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trimEnd().split(/\r?\n/).slice(-n).join('\n') : `(no ${file})`;

async function debugInfo() {
  const lines = [];
  const add = (k, v) => lines.push(`${k}: ${v}`);
  const run = cmd => { try { return execSync(cmd, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { return '(failed)'; } };
  add('time', new Date().toISOString());
  add('platform', `${process.platform} ${os.release()} ${process.arch}`);
  add('node', process.version);
  add('folder', process.cwd());
  add('git', run('git log -1 --format="%h %s"'));
  add('playwright-core installed', fs.existsSync('node_modules/playwright-core'));
  add('ig-output exists', fs.existsSync(ROOT));
  for (const host of ['127.0.0.1', 'localhost']) {
    try {
      const r = await fetch(`http://${host}:9222/json/version`, { signal: AbortSignal.timeout(2000) });
      add(`brave ${host}:9222`, `OK ${(await r.json()).Browser}`);
    } catch (e) { add(`brave ${host}:9222`, `NOT REACHABLE (${e.cause?.code || e.message})`); }
  }
  const b = readBatch();
  lines.push('', '--- batch.json ---', b ? JSON.stringify({ ...b, items: undefined }, null, 1) : '(no batch yet)');
  if (b) for (const it of b.items) lines.push(`@${it.page} ${it.status} exit=${it.exit_code ?? ''} ${it.last}`);
  lines.push('', '--- logs/ig-batch.log (last 30) ---', tail('logs/ig-batch.log', 30));
  const p = pipelineState();
  const counts = {};
  for (const it of p.items) counts[`${it.stage}:${it.status}`] = (counts[`${it.stage}:${it.status}`] || 0) + 1;
  lines.push('', '--- queue ---', `checker: ${JSON.stringify(p.checker)}`, `runner: ${JSON.stringify(p.runner)}`, `finder: ${JSON.stringify(p.finder)}`, `items: ${JSON.stringify(counts)}`);
  for (const it of p.items.filter(i => ['checking', 'running', 'failed'].includes(i.status)).slice(0, 15)) {
    lines.push(`@${it.page} ${it.stage}:${it.status} ${it.check?.reason || ''} ${it.last || ''}`);
  }
  lines.push('', '--- logs/ig-checker.log (last 20) ---', tail('logs/ig-checker.log', 20));
  lines.push('', '--- logs/ig-queue.log (last 20) ---', tail('logs/ig-queue.log', 20));
  lines.push('', '--- logs/ig-finder.log (last 20) ---', tail('logs/ig-finder.log', 20));
  const focus = readFocus();
  lines.push('', '--- focus.json ---', focus ? JSON.stringify(focus, null, 1) : '(no focus run yet)');
  lines.push('', '--- logs/ig-focus.log (last 20) ---', tail('logs/ig-focus.log', 20));
  for (const it of (b?.items || []).filter(it => it.status !== 'queued').slice(0, 10)) {
    lines.push('', `--- logs/ig/${it.page}.log (last 12) ---`, tail(`logs/ig/${it.page}.log`, 12));
  }
  return lines.join('\n');
}

const readBody = req => new Promise(resolve => {
  let s = '';
  req.on('data', d => { s += d; });
  req.on('end', () => { try { resolve(JSON.parse(s || '{}')); } catch { resolve({}); } });
});

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const u = url.pathname;
  const json = obj => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(obj)); };
  const text = (body, filename) => {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    if (filename) res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.end(body);
  };
  if (u === '/api/pages') return json(pageSummaries(collect()));
  if (u === '/api/leads') return json(maleLeads(collect()));
  if (u === '/api/batch' && req.method === 'GET') return json(batchView());
  if (u === '/api/instatsistic/sync-finished' && req.method === 'POST') return json(await syncFinished());
  if (u === '/api/instatsistic/sync-leads' && req.method === 'GET') return json(scrapedLeadCounts());
  if (u === '/api/instatsistic/sync-leads' && req.method === 'POST') return json(await syncLeads());
  if (u === '/api/batch' && req.method === 'POST') return json(await startBatch(await readBody(req)));
  if (u === '/api/batch/stop' && req.method === 'POST') return json(stopBatch());
  if (u === '/api/focus' && req.method === 'GET') return json(readFocus() || { status: 'idle' });
  if (u === '/api/focus' && req.method === 'POST') return json(await startFocus(await readBody(req)));
  if (u === '/api/focus/stop' && req.method === 'POST') return json(stopFocus());
  if (u === '/api/pipeline' && req.method === 'GET') return json(pipelineState());
  if (u === '/api/pipeline/add' && req.method === 'POST') return json(addToPipeline(await readBody(req)));
  if (u === '/api/pipeline/item' && req.method === 'POST') return json(pipelineItem(await readBody(req)));
  if (u === '/api/pipeline/clear' && req.method === 'POST') return json(clearPipeline(await readBody(req)));
  const worker = u.match(/^\/api\/(checker|runner|finder)\/(start|stop)$/);
  if (worker && req.method === 'POST') {
    const [, kind, verb] = worker;
    return json(verb === 'start' ? await startWorker(kind, await readBody(req)) : stopWorker(kind));
  }
  if (u === '/api/niches') return json(nicheSummaries());
  if (u === '/api/page-lists') return json(pageLists());
  const list = u.match(/^\/api\/page-lists\/([\w.-]+)$/);
  if (list) return pageLists().some(l => l.name === list[1]) ? json(readList(list[1])) : json([]);
  if (u === '/api/debug') return text(await debugInfo());
  if (u === '/leads.txt') {
    const leads = maleLeads(collect());
    return text(leads.map(l => l.username).join('\n') + '\n', `ig-lead-${leads.length}.txt`);
  }
  const want = u.match(/^\/usernames\/([^/]+)\.txt$/);
  if (want) {
    const handle = decodeURIComponent(want[1]);
    const page = collect().find(p => p.page === handle);
    if (!page) { res.writeHead(404); return res.end('not found'); }
    return text(uniqueUsernames(page.commenters, 'male').join('\n') + '\n', `${handle}-male-usernames.txt`);
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(fs.readFileSync(HTML_FILE));
}).listen(PORT, () => console.log(`Dashboard: http://localhost:${PORT}`));
