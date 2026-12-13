import { chromium } from 'playwright-core';
import fs from 'node:fs';

const browser = await chromium.connectOverCDP('http://localhost:9222');
const ctx = browser.contexts()[0];

for (let i = 0; i < 100; i++) {
  const cookies = await ctx.cookies('https://www.threads.com');
  if (cookies.some(c => c.name === 'sessionid')) break;
  if (i === 0) console.log('waiting for login...');
  await new Promise(r => setTimeout(r, 3000));
}
console.log('logged in');

const page = await ctx.newPage();
const bodies = [];
page.on('response', async res => {
  if (!/graphql|api/.test(res.url())) return;
  try { bodies.push({ url: res.url(), body: await res.text() }); } catch {}
});
await page.goto('https://www.threads.com/search/?q=momthreads&serp_type=tags&hl=en', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(5000);
for (let i = 0; i < 3; i++) { await page.mouse.wheel(0, 4000); await page.waitForTimeout(2000); }

const info = await page.evaluate(() => [...document.querySelectorAll('a[href]')]
  .map(a => ({ href: a.getAttribute('href'), text: a.innerText.trim().slice(0, 60) }))
  .filter(l => !/^\/@[^/]+(\/post\/[^/]+(\/media)?)?\/?$/.test(l.href)));
fs.mkdirSync('output', { recursive: true });
fs.writeFileSync('output/probe-links.json', JSON.stringify(info, null, 1));
fs.writeFileSync('output/probe-net.json', JSON.stringify(bodies, null, 1));
const html = await page.content();
fs.writeFileSync('output/probe.html', html);
console.log('links', info.length, 'net', bodies.length);
await page.close();
await browser.close();
