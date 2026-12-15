// Four selectable niches, built from the page-lists CSVs. Each handle is in exactly one niche.
import fs from 'node:fs';
import path from 'node:path';
import { parseCsv, toHandle } from './csv.mjs';

export const NICHES = [
  { id: 'mens', name: "Men's", blurb: 'Gym, cars, hunting, fishing, gaming, crypto, fashion' },
  { id: 'sports', name: 'Sports', blurb: 'MMA, soccer, NBA, NFL, boxing, athletes' },
  { id: 'of', name: 'OnlyFans', blurb: 'OF creator Instagram pages' },
  { id: 'of-adjacent', name: 'OF-adjacent', blurb: 'Gym girls, bikini, cosplay, model pages' },
];

const SPORTS = new Set(['soccer', 'mma', 'nba-teams', 'boxing', 'nfl-teams', 'golf-other', 'combat sports', 'sports', 'athletes', 'wrestling']);
const OF = new Set(['of-models']);
const ADJ = new Set(['female-fitness', 'colombian-models', 'bikini-models', 'cosplay', 'brazilian-models']);

function nicheFor(category) {
  if (OF.has(category)) return 'of';
  if (ADJ.has(category)) return 'of-adjacent';
  if (SPORTS.has(category)) return 'sports';
  return 'mens';
}

function add(buckets, seen, id, handle) {
  const h = toHandle(handle);
  if (!h) return;
  const key = h.toLowerCase();
  if (seen.has(key)) return;
  seen.add(key);
  buckets[id].push(h);
}

let cache;
export function nichePages() {
  if (cache) return cache;
  const buckets = { mens: [], sports: [], of: [], 'of-adjacent': [] };
  const seen = new Set();
  const dir = 'page-lists';
  const read = file => {
    const p = path.join(dir, file);
    return fs.existsSync(p) ? parseCsv(fs.readFileSync(p, 'utf8')) : [];
  };
  for (const row of read('onlyfans-models-2.csv')) add(buckets, seen, nicheFor(row.category), row.handle);
  for (const row of read('onlyfans-instagram.csv')) add(buckets, seen, 'of', row.instagram);
  for (const row of read('mens-niche-2.csv')) add(buckets, seen, nicheFor(row.category), row.handle);
  for (const row of read('mens-niche.csv')) add(buckets, seen, nicheFor(row.category), row.instagram);
  for (const row of read('more-pages.csv')) add(buckets, seen, nicheFor(row.category), row.handle);
  cache = buckets;
  return cache;
}

export function nicheSummaries() {
  const pages = nichePages();
  return NICHES.map(n => ({ ...n, count: pages[n.id].length }));
}

export function handlesForNiches(ids) {
  const pages = nichePages();
  const out = [];
  const seen = new Set();
  for (const id of ids) {
    for (const h of pages[id] || []) {
      const key = h.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(h);
    }
  }
  return out;
}
