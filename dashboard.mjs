// Local dashboard for ig-output/. Usage: node dashboard.mjs  ->  http://localhost:4545
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execSync } from 'node:child_process';
import { parseCsv, uniqueUsernames, toHandle } from './csv.mjs';

const ROOT = 'ig-output';
const PORT = 4545;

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
    const postsFile = path.join(latest, 'posts.csv');
    const posts = fs.existsSync(postsFile) ? parseCsv(fs.readFileSync(postsFile, 'utf8')) : [];
    const commentersFile = path.join(latest, 'commenters.csv');
    const commenters = fs.existsSync(commentersFile) ? parseCsv(fs.readFileSync(commentersFile, 'utf8')) : [];
    pages.push({ ...summary, run: runs.at(-1), runs: runs.length, posts, commenters });
  }
  return pages.sort((a, b) => (b.unique_commenters || 0) - (a.unique_commenters || 0));
}

const BATCH_FILE = path.join(ROOT, 'batch.json');
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
function readBatch() {
  if (!fs.existsSync(BATCH_FILE)) return null;
  const b = JSON.parse(fs.readFileSync(BATCH_FILE, 'utf8'));
  if (b.status === 'running' && !alive(b.pid)) b.status = 'stopped';
  return b;
}

function readPageLists() {
  const files = ['onlyfans-instagram.txt', 'mens-niche.txt'];
  const handles = files.flatMap(f => {
    const file = path.join('page-lists', f);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/).map(toHandle).filter(Boolean) : [];
  });
  return [...new Set(handles)];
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
    const fail = why => { clearTimeout(timer); resolve({ error: `The batch crashed on start (${why}). Open Debug below and copy it.\n` + tail('logs/ig-batch.log', 15) }); };
    child.on('error', e => fail(e.message));
    child.on('exit', code => { if (code !== 0) fail(`exit code ${code}`); });
  });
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

function stopBatch() {
  const b = readBatch();
  if (b?.status !== 'running') return { error: 'No batch is running.' };
  fs.writeFileSync(path.join(ROOT, 'batch.stop'), '');
  if (process.platform !== 'win32') process.kill(b.pid, 'SIGTERM');
  return { ok: true };
}

const readBody = req => new Promise(resolve => {
  let s = '';
  req.on('data', d => { s += d; });
  req.on('end', () => { try { resolve(JSON.parse(s || '{}')); } catch { resolve({}); } });
});

const HTML = String.raw`<!doctype html>
<html><head><meta charset="utf-8"><title>IG Audience Gender Dashboard</title>
<script src="https://cdn.jsdelivr.net/npm/chart.js@4"></script>
<style>
  :root { --bg:#0f1115; --card:#181b22; --muted:#8a90a0; --text:#e8eaf0; --male:#4f8cff; --female:#ff5fa2; --unk:#59606e; }
  * { box-sizing:border-box; } body { margin:0; font:14px/1.45 -apple-system,system-ui,sans-serif; background:var(--bg); color:var(--text); }
  header { padding:20px 28px; display:flex; justify-content:space-between; align-items:baseline; border-bottom:1px solid #232733; }
  h1 { font-size:18px; margin:0; } .muted { color:var(--muted); font-size:12px; }
  main { padding:24px 28px; display:grid; gap:20px; }
  .cards { display:grid; grid-template-columns:repeat(auto-fill,minmax(260px,1fr)); gap:16px; }
  .card { background:var(--card); border-radius:12px; padding:16px; cursor:pointer; border:1px solid transparent; }
  .card.sel { border-color:var(--male); }
  .card h2 { margin:0 0 2px; font-size:16px; } .big { font-size:26px; font-weight:600; margin:8px 0 4px; }
  .bar { display:flex; height:10px; border-radius:6px; overflow:hidden; background:#262a35; margin:10px 0 6px; }
  .bar span { display:block; height:100%; }
  .badge { font-size:11px; padding:2px 8px; border-radius:10px; background:#2a3a24; color:#9be37b; margin-left:6px; }
  .badge.run { background:#3a3220; color:#ffd36b; }
  .panel { background:var(--card); border-radius:12px; padding:16px; }
  table { width:100%; border-collapse:collapse; font-size:13px; } th,td { text-align:left; padding:7px 8px; border-bottom:1px solid #232733; vertical-align:top; }
  th { color:var(--muted); font-weight:500; } a { color:var(--male); }
  .grid2 { display:grid; grid-template-columns:2fr 1fr; gap:20px; } @media (max-width:1000px){ .grid2{ grid-template-columns:1fr; } }
  .legend span { display:inline-block; width:10px; height:10px; border-radius:2px; margin:0 4px 0 12px; }
  .empty { color:var(--muted); padding:40px; text-align:center; }
  .scroll { max-height:420px; overflow:auto; }
  .g { font-size:11px; padding:1px 7px; border-radius:8px; }
  .g.male { background:#1c2e4a; color:#8cb4ff; } .g.female { background:#3a1c2e; color:#ff9dc4; } .g.unknown { background:#2a2e38; color:#9aa0ac; }
  .toolbar { display:flex; gap:10px; align-items:center; margin:0 0 10px; }
  input[type=search] { background:#11141b; border:1px solid #2a2e38; color:var(--text); border-radius:8px; padding:6px 10px; width:260px; }
  textarea, input[type=number] { background:#11141b; border:1px solid #2a2e38; color:var(--text); border-radius:8px; padding:8px 10px; font:inherit; }
  textarea { width:100%; min-height:110px; resize:vertical; }
  input[type=number] { width:90px; }
  .runrow { display:flex; flex-wrap:wrap; gap:16px; align-items:center; margin-top:10px; }
  .runrow label { color:var(--muted); font-size:12px; display:flex; gap:6px; align-items:center; }
  button { background:var(--male); color:#fff; border:0; border-radius:8px; padding:8px 16px; font:inherit; font-weight:600; cursor:pointer; }
  button.stop { background:#e5484d; } button:disabled { opacity:.45; cursor:default; }
  .st { font-size:11px; padding:1px 8px; border-radius:8px; background:#2a2e38; color:#9aa0ac; }
  .st.running { background:#3a3220; color:#ffd36b; } .st.done { background:#2a3a24; color:#9be37b; }
  .st.failed, .st.stopped { background:#3a1c22; color:#ff8f96; }
  #batchMsg { font-size:13px; font-weight:600; }
</style></head>
<body>
<header><h1>Instagram audience gender (commenters)</h1><div class="muted" id="updated"></div></header>
<main>
  <div class="panel">
    <b>Run pages</b> <span class="muted">One Instagram page or URL per line (or comma separated). Up to 10 run at once, one Brave tab each; the rest wait for a free tab.</span>
    <textarea id="pagesInput" placeholder="Paste Instagram pages here, one per line (handles, @handles or profile URLs)" style="margin-top:10px"></textarea>
    <div class="runrow">
      <label>Male target <input type="number" id="targetMale" value="1500" min="1"></label>
      <label>Comments from last <input type="number" id="days" value="14" min="0"> days</label>
      <label>Tabs <input type="number" id="tabs" value="10" min="1" max="10"></label>
      <button id="startBtn" onclick="startBatch()">Start</button>
      <button id="stopBtn" class="stop" onclick="stopBatch()">Stop</button>
      <button onclick="loadPageLists(true)">Load OnlyFans + men's niche lists</button>
      <span id="batchMsg" class="muted" style="white-space:pre-wrap"></span>
    </div>
    <div id="batch" style="margin-top:12px"></div>
  </div>
  <details class="panel" id="debugPanel" ontoggle="if (this.open) loadDebug()">
    <summary><b>Debug</b> <span class="muted">If something doesn't work, press Copy and paste it to the chat.</span></summary>
    <div class="runrow"><button onclick="copyDebug()">Copy debug info</button><button onclick="loadDebug()">Refresh</button><span id="debugMsg" class="muted"></span></div>
    <pre id="debugOut" style="white-space:pre-wrap;font-size:12px;max-height:420px;overflow:auto;background:#11141b;padding:10px;border-radius:8px"></pre>
  </details>
  <div class="cards" id="cards"></div>
  <div class="grid2">
    <div class="panel"><b>Comparison across pages</b> <span class="muted">(% of commenters with a guessable gender)</span>
      <div class="legend muted"><span style="background:var(--male)"></span>Male<span style="background:var(--female)"></span>Female</div>
      <canvas id="compare" height="120"></canvas></div>
    <div class="panel"><b id="pieTitle">Selected page</b><canvas id="pie" height="220"></canvas></div>
  </div>
  <div class="panel"><b id="postsTitle">Posts</b><table id="posts"></table></div>
  <div class="panel">
    <div class="toolbar">
      <b id="commentsTitle">Comments</b>
      <input type="search" id="q" placeholder="Filter username, name, comment" oninput="renderComments()">
    </div>
    <div class="scroll"><table id="comments"></table></div>
  </div>
  <div class="muted">Gender is guessed from display names (unknown = unisex, non-name or brand accounts). Commenters are the active audience, not all followers. Username, display name, and comment text are stored in commenters.csv.</div>
</main>
<script>
let selected = null, compareChart, pieChart, pagesCache = [];
const fmt = n => n == null || n === '' ? '–' : n;
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function msg(t, isError) {
  const el = document.getElementById('batchMsg');
  el.textContent = t || '';
  el.style.color = isError ? '#ff8f96' : '#9be37b';
}
async function startBatch() {
  const body = {
    pages: document.getElementById('pagesInput').value,
    target_male: document.getElementById('targetMale').value,
    days: document.getElementById('days').value,
    tabs: document.getElementById('tabs').value,
  };
  if (!body.pages.trim()) {
    msg('The pages box is empty. Paste at least one Instagram page first.', true);
    document.getElementById('pagesInput').focus();
    return;
  }
  msg('Starting…');
  let r;
  try {
    r = await (await fetch('/api/batch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
  } catch (e) {
    return msg('Could not reach the dashboard (' + e.message + '). Is the black Start.bat window / node still running?', true);
  }
  msg(r.error || 'Started ' + r.pages.length + ' page(s). Brave tabs open a few seconds apart.', Boolean(r.error));
  if (r.error) { document.getElementById('debugPanel').open = true; loadDebug(); }
  if (r.ok) document.getElementById('pagesInput').value = '';
  setTimeout(loadBatch, 1500);
}
async function stopBatch() {
  if (!confirm('Stop all running pages? Progress so far is kept.')) return;
  const r = await (await fetch('/api/batch/stop', { method: 'POST' })).json();
  msg(r.error || 'Stopping…', Boolean(r.error));
  setTimeout(loadBatch, 1500);
}
async function loadBatch() {
  const b = await (await fetch('/api/batch')).json();
  const running = b?.status === 'running';
  document.getElementById('startBtn').disabled = running;
  document.getElementById('stopBtn').disabled = !running;
  if (!b) { document.getElementById('batch').innerHTML = ''; return; }
  const counts = {};
  for (const it of b.items) counts[it.status] = (counts[it.status] || 0) + 1;
  document.getElementById('batch').innerHTML =
    '<div class="muted" style="margin-bottom:6px">Batch <span class="st ' + b.status + '">' + b.status + '</span> · ' + b.items.length + ' pages · ' + b.tabs + ' tabs · target ' + b.target_male + ' males · last ' + (b.days || 'all') + ' days · ' +
    Object.entries(counts).map(([k, v]) => v + ' ' + k).join(', ') + '</div>' +
    '<table><tr><th>Page</th><th>Status</th><th>Latest</th></tr>' +
    b.items.map(it => '<tr><td>@' + esc(it.page) + '</td><td><span class="st ' + it.status + '">' + it.status + '</span></td><td class="muted">' + esc(it.last) + '</td></tr>').join('') + '</table>';
}
function renderComments() {
  const p = pagesCache.find(x => x.page === selected);
  const q = (document.getElementById('q').value || '').toLowerCase();
  const rows = (p?.commenters || []).filter(r => {
    if (!q) return true;
    return [r.username, r.name, r.comment, r.post_code].join(' ').toLowerCase().includes(q);
  });
  const stored = (p?.commenters || []).some(r => r.username || r.name || r.comment);
  document.getElementById('commentsTitle').textContent = 'Comments for @' + (p?.page || '') + ' (' + (stored ? rows.length + (q ? ' of ' + (p?.commenters?.length || 0) : '') : '0') + ')';
  if (!stored) {
    document.getElementById('comments').innerHTML = '<tr><td class="muted">This run did not store comments. Re-run: node ig-stats.mjs ' + esc(p?.page || 'page') + ' --target 1500</td></tr>';
    return;
  }
  if (!rows.length) {
    document.getElementById('comments').innerHTML = '<tr><td class="muted">No comments match.</td></tr>';
    return;
  }
  document.getElementById('comments').innerHTML = '<tr><th>Username</th><th>Name</th><th>Comment</th><th>Commented</th><th>Gender</th><th>Post</th></tr>' +
    rows.slice(0, 500).map(r => '<tr><td>' + (r.username ? '<a href="https://www.instagram.com/' + encodeURIComponent(r.username) + '/" target="_blank">@' + esc(r.username) + '</a>' : '') + '</td><td>' + esc(r.name) + '</td><td>' + esc(r.comment) + '</td><td class="muted">' + esc((r.commented_at || '').slice(0, 10)) + '</td><td><span class="g ' + esc(r.gender_guess) + '">' + esc(r.gender_guess) + '</span></td><td>' + (r.post_code ? '<a href="https://www.instagram.com/p/' + encodeURIComponent(r.post_code) + '/" target="_blank">' + esc(r.post_code) + '</a>' : '') + '</td></tr>').join('') +
    (rows.length > 500 ? '<tr><td colspan="6" class="muted">Showing first 500. Filter to narrow.</td></tr>' : '');
}
async function load() {
  const pages = await (await fetch('/api/data')).json();
  pagesCache = pages;
  document.getElementById('updated').textContent = 'Updated ' + new Date().toLocaleTimeString() + ' · auto-refresh 10s';
  if (!pages.length) { document.getElementById('cards').innerHTML = '<div class="empty">No pages yet. Paste Instagram pages above and press Start.</div>'; return; }
  if (!selected || !pages.find(p => p.page === selected)) selected = pages[0].page;

  document.getElementById('cards').innerHTML = pages.map(p => {
    const t = p.unique_commenters || 1;
    const prog = p.target_male ? ' · M ' + p.male + ' / ' + p.target_male : (p.target ? ' / ' + p.target : '');
    return '<div class="card' + (p.page === selected ? ' sel' : '') + '" onclick="selected=\'' + p.page + '\';load()">' +
      '<h2>@' + p.page + (p.status === 'running' ? '<span class="badge run">running</span>' : '<span class="badge">done</span>') + '</h2>' +
      '<div class="muted">' + fmt(p.followers) + ' followers · ' + p.posts_sampled + ' posts</div>' +
      '<div class="big">' + fmt(p.male_pct_of_known) + '% <span class="muted" style="font-size:13px">male of known</span></div>' +
      '<div class="bar"><span style="width:' + (100*p.male/t) + '%;background:var(--male)"></span><span style="width:' + (100*p.female/t) + '%;background:var(--female)"></span><span style="width:' + (100*p.unknown/t) + '%;background:var(--unk)"></span></div>' +
      '<div class="muted">' + p.unique_commenters + ' respondents' + prog + ' · F ' + p.female + ' · ? ' + p.unknown + '</div>' +
      '<div class="muted" style="margin-top:8px"><a href="/usernames/' + encodeURIComponent(p.page) + '.txt" download="' + esc(p.page) + '-male-usernames.txt" onclick="event.stopPropagation()">Download male usernames.txt</a></div></div>';
  }).join('');

  const labels = pages.map(p => '@' + p.page);
  const data = { labels, datasets: [
    { label: 'Male', data: pages.map(p => p.male_pct_of_known), backgroundColor: '#4f8cff' },
    { label: 'Female', data: pages.map(p => p.female_pct_of_known), backgroundColor: '#ff5fa2' } ] };
  const opts = { indexAxis: 'y', plugins: { legend: { display: false } }, scales: { x: { stacked: true, max: 100, ticks: { color: '#8a90a0' } }, y: { stacked: true, ticks: { color: '#e8eaf0' } } }, animation: false };
  if (compareChart) { compareChart.data = data; compareChart.update(); } else compareChart = new Chart(document.getElementById('compare'), { type: 'bar', data, options: opts });

  const p = pages.find(x => x.page === selected);
  document.getElementById('pieTitle').textContent = '@' + p.page + ' – ' + p.unique_commenters + ' respondents';
  const pd = { labels: ['Male', 'Female', 'Unknown'], datasets: [{ data: [p.male, p.female, p.unknown], backgroundColor: ['#4f8cff', '#ff5fa2', '#59606e'], borderWidth: 0 }] };
  if (pieChart) { pieChart.data = pd; pieChart.update(); } else pieChart = new Chart(document.getElementById('pie'), { type: 'doughnut', data: pd, options: { plugins: { legend: { labels: { color: '#e8eaf0' } } }, animation: false } });

  document.getElementById('postsTitle').textContent = 'Posts sampled for @' + p.page + ' (run ' + p.run + ')';
  document.getElementById('posts').innerHTML = '<tr><th>#</th><th>Post</th><th>Posted</th><th>Comments read / reported</th><th>Commenters</th><th>Male</th><th>Female</th><th>Unknown</th><th>Male % of known</th></tr>' +
    p.posts.map((r, i) => '<tr><td>' + (i + 1) + '</td><td><a href="' + r.post_url + '" target="_blank">' + r.post_url.split('/p/')[1].replace('/', '') + '</a></td><td>' + (r.posted_at || '').slice(0, 10) + '</td><td>' + r.comments_read + ' / ' + r.comments_reported + '</td><td>' + r.unique_commenters + '</td><td>' + r.male + '</td><td>' + r.female + '</td><td>' + r.unknown + '</td><td>' + fmt(r.male_pct_of_known) + '%</td></tr>').join('');
  renderComments();
}
async function loadDebug() {
  const out = document.getElementById('debugOut');
  try { out.textContent = await (await fetch('/api/debug')).text(); }
  catch (e) { out.textContent = 'Dashboard not reachable: ' + e.message; }
  return out.textContent;
}
async function copyDebug() {
  const text = await loadDebug();
  try { await navigator.clipboard.writeText(text); document.getElementById('debugMsg').textContent = 'Copied. Paste it in the chat.'; }
  catch { getSelection().selectAllChildren(document.getElementById('debugOut')); document.getElementById('debugMsg').textContent = 'Selected. Press Ctrl+C to copy.'; }
}
async function loadPageLists(force) {
  const box = document.getElementById('pagesInput');
  if (box.value.trim() && !force) return;
  const handles = await (await fetch('/api/page-lists')).json();
  box.value = handles.join('\n');
  if (force) msg('Loaded ' + handles.length + ' pages.');
}
load(); setInterval(load, 10000);
loadPageLists();
loadBatch(); setInterval(loadBatch, 3000);
</script></body></html>`;

http.createServer(async (req, res) => {
  const u = req.url.split('?')[0];
  const json = obj => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(obj)); };
  if (u === '/api/data') return json(collect());
  if (u === '/api/batch' && req.method === 'GET') return json(readBatch());
  if (u === '/api/batch' && req.method === 'POST') return json(await startBatch(await readBody(req)));
  if (u === '/api/batch/stop' && req.method === 'POST') return json(stopBatch());
  if (u === '/api/page-lists') return json(readPageLists());
  if (u === '/api/debug') { res.setHeader('Content-Type', 'text/plain; charset=utf-8'); return res.end(await debugInfo()); }
  const want = u.match(/^\/usernames\/([^/]+)\.txt$/);
  if (want) {
    const handle = decodeURIComponent(want[1]);
    const page = collect().find(p => p.page === handle);
    if (!page) { res.writeHead(404); return res.end('not found'); }
    const body = uniqueUsernames(page.commenters, 'male').join('\n') + '\n';
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${handle}-male-usernames.txt"`);
    return res.end(body);
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(HTML);
}).listen(PORT, () => console.log(`Dashboard: http://localhost:${PORT}`));
