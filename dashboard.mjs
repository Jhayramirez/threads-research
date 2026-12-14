// Local dashboard for ig-output/. Usage: node dashboard.mjs  ->  http://localhost:4545
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execSync } from 'node:child_process';
import { parseCsv, uniqueUsernames, toHandle } from './csv.mjs';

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
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
function readBatch() {
  if (!fs.existsSync(BATCH_FILE)) return null;
  const b = JSON.parse(fs.readFileSync(BATCH_FILE, 'utf8'));
  if (b.status === 'running' && !alive(b.pid)) b.status = 'stopped';
  return b;
}

const LISTS_DIR = 'page-lists';
const readList = name => [...new Set(fs.readFileSync(path.join(LISTS_DIR, name + '.txt'), 'utf8').split(/\r?\n/).map(toHandle).filter(Boolean))];
function pageLists() {
  if (!fs.existsSync(LISTS_DIR)) return [];
  return fs.readdirSync(LISTS_DIR).filter(f => f.endsWith('.txt')).sort()
    .map(f => f.slice(0, -4)).map(name => ({ name, count: readList(name).length }));
}

function startBatch({ pages, tabs, target_male, days }) {
  const current = readBatch();
  if (current?.status === 'running') return { error: 'A batch is already running. Stop it first.' };
  const handles = [...new Set(String(pages || '').split(/[\s,]+/).map(toHandle).filter(Boolean))];
  if (!handles.length) return { error: 'Add at least one Instagram page or URL.' };
  const args = ['ig-batch.mjs', ...handles,
    '--tabs', String(Math.min(10, Math.max(1, Number(tabs) || 10))),
    '--target-male', String(Math.max(1, Number(target_male) || 1500)),
    '--days', String(Math.max(0, Number(days) || 0))];
  fs.mkdirSync('logs', { recursive: true });
  const out = fs.openSync('logs/ig-batch.log', 'a');
  const child = spawn(process.execPath, args, { detached: true, stdio: ['ignore', out, out], windowsHide: true });
  child.unref();
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve({ ok: true, pages: handles }), 3000);
    const fail = why => { clearTimeout(timer); resolve({ error: `The batch crashed on start (${why}). Open Debug and copy it.\n` + tail('logs/ig-batch.log', 15) }); };
    child.on('error', e => fail(e.message));
    child.on('exit', code => { if (code !== 0) fail(`exit code ${code}`); });
  });
}

function stopBatch() {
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
  if (u === '/api/batch' && req.method === 'GET') return json(readBatch());
  if (u === '/api/batch' && req.method === 'POST') return json(await startBatch(await readBody(req)));
  if (u === '/api/batch/stop' && req.method === 'POST') return json(stopBatch());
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
  res.end(fs.readFileSync(HTML_FILE));
}).listen(PORT, () => console.log(`Dashboard: http://localhost:${PORT}`));
