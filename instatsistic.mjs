// Talks to 21snaps InStatsistic: claim 10 target pages, upload unique male leads.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseCsv } from './csv.mjs';
import { latestRunDir } from './pipeline-store.mjs';

export const INSTATISTIC_URL = (process.env.INSTATISTIC_URL || 'https://21snaps.laravel.cloud').replace(/\/+$/, '');

async function call(pathname, { method = 'GET', body } = {}) {
  const payload = body ? JSON.stringify(body) : undefined;
  const res = await fetch(`${INSTATISTIC_URL}${pathname}`, {
    method,
    headers: payload ? { 'Content-Type': 'application/json', Accept: 'application/json' } : { Accept: 'application/json' },
    body: payload,
  });
  const text = await res.text();
  let json = {};
  try { json = text ? JSON.parse(text) : {}; } catch { json = { message: text.slice(0, 200) }; }
  if (!res.ok || json.success === false) {
    throw new Error(`${res.status} ${json.message || pathname} (${payload ? payload.length : 0} bytes)`);
  }
  return json;
}

export function addPages(pages) {
  return call('/api/instatsistic/pages', { method: 'POST', body: { pages } });
}

// Names this machine on InStatsistic, so a restarted tool can find the pages it still holds.
export const WORKER = `threads-research-${os.hostname()}`;

// Pulls up to `limit` pending pages (the server allows up to 50) and marks them processing.
export function claimPages(limit = 10) {
  const q = new URLSearchParams({ limit: String(Math.min(50, Math.max(1, limit))), worker: WORKER });
  return call(`/api/instatsistic/claim?${q}`);
}

// Pages this machine claimed and has not finished (used on restart).
export function heldPages() {
  const q = new URLSearchParams({ worker: WORKER });
  return call(`/api/instatsistic/held?${q}`);
}

export function releasePage(page) {
  return call('/api/instatsistic/release', { method: 'POST', body: { page } });
}

// Sends finished pages (already scraped locally) and their male leads. Idempotent on the server.
export function syncItems(items) {
  return call('/api/instatsistic/sync', { method: 'POST', body: { items } });
}

// One page, up to 5000 male leads. Safe to repeat.
// Until the bulk route is deployed, the same batch goes through the older sync route.
export async function bulkLeads(page, status, leads) {
  try {
    return await call('/api/instatsistic/leads/bulk', { method: 'POST', body: { page, status, leads } });
  } catch (e) {
    if (!String(e.message).startsWith('404')) throw e;
    const res = await syncItems([{ page, status, leads }]);
    return { leads_added: res.leads_added || 0, duplicates_skipped: res.duplicates_skipped || 0 };
  }
}

export function completePage(page, { status = 'done', leads = [], error = '' } = {}) {
  return call('/api/instatsistic/complete', {
    method: 'POST',
    body: { page, status, error: error || undefined, leads },
  });
}

function addMaleRows(file, seen) {
  if (!fs.existsSync(file)) return;
  for (const row of parseCsv(fs.readFileSync(file, 'utf8'))) {
    if (row.gender_guess !== 'male' || !row.username) continue;
    const key = String(row.username).toLowerCase();
    const prev = seen.get(key);
    if (!prev || (row.commented_at || '') >= (prev.commented_at || '')) {
      seen.set(key, {
        username: String(row.username).slice(0, 255),
        name: String(row.name || '').slice(0, 255),
        comment: String(row.comment || '').slice(0, 2000),
        commented_at: String(row.commented_at || '').slice(0, 32),
        gender: 'male',
      });
    }
  }
}

export function maleLeadsFromRun(page) {
  const dir = latestRunDir(page);
  if (!dir) return [];
  const seen = new Map();
  addMaleRows(path.join(dir, 'commenters.csv'), seen);
  return [...seen.values()];
}

// Every past run for this page, not only the latest. Used when pushing leads that were scraped earlier.
export function maleLeadsFromAllRuns(page) {
  const root = path.join('ig-output', page);
  if (!fs.existsSync(root)) return [];
  const seen = new Map();
  for (const run of fs.readdirSync(root).sort()) {
    addMaleRows(path.join(root, run, 'commenters.csv'), seen);
  }
  return [...seen.values()];
}
