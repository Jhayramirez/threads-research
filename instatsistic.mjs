// Talks to 21snaps InStatsistic: claim 10 target pages, upload unique male leads.
import fs from 'node:fs';
import path from 'node:path';
import { parseCsv } from './csv.mjs';
import { latestRunDir } from './pipeline-store.mjs';

export const INSTATISTIC_URL = (process.env.INSTATISTIC_URL || 'https://21snaps.laravel.cloud').replace(/\/+$/, '');

async function call(pathname, { method = 'GET', body } = {}) {
  const res = await fetch(`${INSTATISTIC_URL}${pathname}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json', Accept: 'application/json' } : { Accept: 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = {};
  try { json = text ? JSON.parse(text) : {}; } catch { json = { message: text.slice(0, 200) }; }
  if (!res.ok || json.success === false) {
    throw new Error(json.message || `InStatsistic ${res.status} ${pathname}`);
  }
  return json;
}

export function addPages(pages) {
  return call('/api/instatsistic/pages', { method: 'POST', body: { pages } });
}

export function claimPages(limit = 10) {
  const q = new URLSearchParams({ limit: String(Math.min(10, Math.max(1, limit))) });
  return call(`/api/instatsistic/claim?${q}`);
}

export function completePage(page, { status = 'done', leads = [], error = '' } = {}) {
  return call('/api/instatsistic/complete', {
    method: 'POST',
    body: { page, status, error: error || undefined, leads },
  });
}

export function maleLeadsFromRun(page) {
  const dir = latestRunDir(page);
  if (!dir) return [];
  const file = path.join(dir, 'commenters.csv');
  if (!fs.existsSync(file)) return [];
  const seen = new Map();
  for (const row of parseCsv(fs.readFileSync(file, 'utf8'))) {
    if (row.gender_guess !== 'male' || !row.username) continue;
    const key = String(row.username).toLowerCase();
    const prev = seen.get(key);
    if (!prev || (row.commented_at || '') >= (prev.commented_at || '')) {
      seen.set(key, {
        username: row.username,
        name: row.name || '',
        comment: row.comment || '',
        commented_at: row.commented_at || '',
        gender: 'male',
      });
    }
  }
  return [...seen.values()];
}
