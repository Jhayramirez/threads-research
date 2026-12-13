import { chromium } from 'playwright-core';

const browser = await chromium.connectOverCDP('http://localhost:9222');
const page = await browser.contexts()[0].newPage();
await page.goto(process.argv[2], { waitUntil: "domcontentloaded", timeout: 90000 });
await page.waitForTimeout(8000);
console.log(page.url());
await page.screenshot({ path: 'output/sheet.png' });
await browser.close();
