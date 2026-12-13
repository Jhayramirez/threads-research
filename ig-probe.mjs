import { chromium } from 'playwright-core';
import fs from 'node:fs';

const browser = await chromium.connectOverCDP('http://localhost:9222');
const page = await browser.contexts()[0].newPage();
const caps = [];
page.on('response', async res => {
  if (!/graphql|\/api\/v1\//.test(res.url())) return;
  try {
    const t = await res.text();
    if (/comment/i.test(t)) caps.push({ url: res.url().slice(0, 100), name: res.request().postData()?.match(/fb_api_req_friendly_name=([^&]+)/)?.[1], len: t.length, body: t.slice(0, 1500) });
  } catch {}
});
await page.goto('https://www.instagram.com/usnavy/', { waitUntil: 'domcontentloaded' });
await page.waitForSelector('a[href*="/p/"], a[href*="/reel/"]');
await page.waitForTimeout(2000);
await page.locator('a[href*="/p/"], a[href*="/reel/"]').first().click();
await page.waitForTimeout(4000);

const info = await page.evaluate(() => {
  const dlg = document.querySelector('[role="dialog"]') || document;
  const scrollers = [...dlg.querySelectorAll('*')].filter(e => e.scrollHeight > e.clientHeight + 20 && /(auto|scroll)/.test(getComputedStyle(e).overflowY));
  const btns = [...dlg.querySelectorAll('svg[aria-label]')].map(s => s.getAttribute('aria-label'));
  return { scrollers: scrollers.map(e => ({ tag: e.tagName, h: e.scrollHeight, ch: e.clientHeight, cls: e.className.slice(0, 60) })), btns: [...new Set(btns)] };
});
console.log(JSON.stringify(info, null, 1));

for (let i = 0; i < 6; i++) {
  await page.evaluate(() => {
    const dlg = document.querySelector('[role="dialog"]') || document;
    const s = [...dlg.querySelectorAll('*')].filter(e => e.scrollHeight > e.clientHeight + 20 && /(auto|scroll)/.test(getComputedStyle(e).overflowY));
    for (const e of s) e.scrollTop = e.scrollHeight;
    dlg.querySelector('svg[aria-label="Load more comments"]')?.closest('[role="button"], button')?.click();
  });
  await page.waitForTimeout(2000);
}
fs.writeFileSync('output/ig-caps.json', JSON.stringify(caps, null, 1));
console.log(caps.map(c => `${c.name} ${c.len} ${c.body.slice(0, 150).replace(/\s+/g, ' ')}`).join('\n'));
await page.close();
await browser.close();
