// Renders PWA / touch icons from the brand icon (the mark itself is not redrawn).
import { chromium } from 'playwright-core';
import fs from 'node:fs';
const svg = fs.readFileSync('public/brand/ttu-icon.svg', 'base64');
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
const page = await browser.newPage();
const out = [['icon-192.png', 192, 1], ['icon-512.png', 512, 1], ['icon-maskable-512.png', 512, 0.72], ['apple-touch-icon.png', 180, 0.86]];
for (const [name, size, scale] of out) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<body style="margin:0;width:${size}px;height:${size}px;display:grid;place-items:center;background:${scale < 1 ? '#000' : 'transparent'}"><img src="data:image/svg+xml;base64,${svg}" style="width:${size * scale}px;height:${size * scale}px"></body>`);
  await page.waitForTimeout(100);
  await page.screenshot({ path: `public/brand/${name}`, omitBackground: scale === 1 });
}
await browser.close();
