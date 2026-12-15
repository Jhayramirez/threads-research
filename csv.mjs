import fs from 'node:fs';
import path from 'node:path';

export function parseCsv(text) {
  const rows = [];
  for (const line of text.split(/\r?\n/).filter(Boolean)) {
    const cells = [];
    let cur = '', q = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (q) { if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch; }
      else if (ch === '"') q = true; else if (ch === ',') { cells.push(cur); cur = ''; } else cur += ch;
    }
    cells.push(cur);
    rows.push(cells);
  }
  const [head, ...body] = rows;
  return body.map(r => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ''])));
}

export function toHandle(input) {
  const s = String(input || '').trim();
  const fromUrl = s.match(/instagram\.com\/([^/?#\s]+)/i)?.[1];
  const h = (fromUrl || s).replace(/^@/, '').replace(/\/+$/, '');
  return /^[A-Za-z0-9._]{1,30}$/.test(h) ? h : '';
}

export function uniqueUsernames(rows, gender) {
  const seen = new Set();
  const list = [];
  for (const r of rows) {
    if (gender && r.gender_guess !== gender) continue;
    const u = String(r.username || '').trim();
    const k = u.toLowerCase();
    if (!u || seen.has(k)) continue;
    seen.add(k);
    list.push(u);
  }
  return list;
}

export function readAllCommunities() {
  const files = fs.existsSync('runs') ? fs.readdirSync('runs').map(d => path.join('runs', d, 'communities.csv')) : [];
  return [...files, 'output/communities.csv'].filter(f => fs.existsSync(f))
    .flatMap(f => parseCsv(fs.readFileSync(f, 'utf8')));
}
