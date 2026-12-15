// Checks that Instagram pages exist using the public link-preview data (no login, no Brave).
// Usage: node verify-pages.mjs <candidates.txt> <out.csv> [--concurrency 4]
//   candidates.txt: one handle per line; "# category" lines tag the handles below them.
import fs from 'node:fs';
import { parseCsv, toHandle } from './csv.mjs';

const [input, output] = process.argv.slice(2);
if (!input || !output) { console.log('usage: node verify-pages.mjs <candidates.txt> <out.csv> [--concurrency 4]'); process.exit(1); }
const ci = process.argv.indexOf('--concurrency');
const CONCURRENCY = ci > 0 ? Number(process.argv[ci + 1]) : 4;
const UA = 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)';

const items = [];
const seen = new Set();
let category = '';
for (const line of fs.readFileSync(input, 'utf8').split(/\r?\n/)) {
  if (line.startsWith('#')) { category = line.slice(1).trim(); continue; }
  const handle = toHandle(line.trim());
  if (handle && !seen.has(handle.toLowerCase())) { seen.add(handle.toLowerCase()); items.push({ handle, category }); }
}

const decode = s => s.replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(d)).replace(/&quot;/g, '"').replace(/&amp;/g, '&');
const toNum = s => {
  const m = String(s || '').replace(/,/g, '').match(/([\d.]+)\s*([KMB])?/i);
  return m ? Math.round(Number(m[1]) * ({ K: 1e3, M: 1e6, B: 1e9 }[(m[2] || '').toUpperCase()] || 1)) : 0;
};

async function check(item) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const r = await fetch(`https://www.instagram.com/${item.handle}/`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(30000) });
      const html = await r.text();
      if (r.status === 429 || r.status >= 500) throw new Error(`HTTP ${r.status}`);
      const title = html.match(/<meta property="og:title" content="([^"]*)"/)?.[1];
      if (!title) return { ...item, exists: false };
      const name = decode(title).replace(/\s*\(@[^)]*\).*$/, '').trim();
      if (/login/i.test(name)) return { ...item, exists: null, error: 'login-wall' };
      const desc = decode(html.match(/<meta property="og:description" content="([^"]*)"/)?.[1] || '');
      const [, followers, following, posts] = desc.match(/^([\d.,]+[KMB]?) Followers, ([\d.,]+[KMB]?) Following, ([\d.,]+[KMB]?) Posts/i) || [];
      if (!followers) return { ...item, exists: null, error: 'no-og-counts' };
      return { ...item, exists: true, name, followers: followers || '', followers_num: toNum(followers), posts_num: toNum(posts) };
    } catch (e) {
      if (attempt === 4) return { ...item, exists: null, error: e.message };
      await new Promise(r => setTimeout(r, attempt * 15000));
    }
  }
}

const cols = ['handle', 'category', 'exists', 'name', 'followers', 'followers_num', 'posts_num', 'error'];
const cell = v => /[",\n]/.test(String(v ?? '')) ? `"${String(v).replace(/"/g, '""')}"` : String(v ?? '');
const order = new Map(items.map((it, i) => [it.handle, i]));
const save = () => {
  results.sort((a, b) => order.get(a.handle) - order.get(b.handle));
  fs.writeFileSync(output, [cols.join(','), ...results.map(r => cols.map(c => cell(r[c])).join(','))].join('\n') + '\n');
};

// Resume: keep finished rows from a previous run, re-check only errors and unchecked handles.
const results = fs.existsSync(output)
  ? parseCsv(fs.readFileSync(output, 'utf8')).filter(r => (r.exists === 'true' || r.exists === 'false') && order.has(r.handle))
      .map(r => ({ ...r, exists: r.exists === 'true', followers_num: Number(r.followers_num) || 0, posts_num: Number(r.posts_num) || 0 }))
  : [];
const finished = new Set(results.map(r => r.handle));
const queue = items.filter(it => !finished.has(it.handle));
let done = results.length;
await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
  for (let item; (item = queue.shift());) {
    const r = await check(item);
    results.push(r);
    done++;
    if (done % 25 === 0 || done === items.length) { save(); console.log(`${done}/${items.length} checked, ${results.filter(x => x.exists).length} exist`); }
  }
}));
save();
console.log(`Wrote ${output}: ${results.filter(r => r.exists).length} exist, ${results.filter(r => r.exists === false).length} missing, ${results.filter(r => r.exists === null).length} errors`);
