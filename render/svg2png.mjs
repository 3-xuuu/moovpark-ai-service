// SVG → PNG như anh/svg2png.mjs của BE (khung 480×360, deviceScaleFactor 2), chạy trong image moov-block-render.
// Dùng: node svg2png.mjs <thư mục svg> <thư mục png>
import { chromium } from '/app/node_modules/playwright-core/index.mjs';
import fs from 'node:fs';
import path from 'node:path';

const [inD, outD] = process.argv.slice(2);
fs.mkdirSync(outD, { recursive: true });
const b = await chromium.launch({ executablePath: '/usr/bin/chromium', args: ['--disable-dev-shm-usage', '--no-sandbox'] });
const p = await b.newPage({ viewport: { width: 480, height: 360 }, deviceScaleFactor: 2 });
let n = 0;
for (const f of fs.readdirSync(inD).filter((f) => f.endsWith('.svg')).sort()) {
  await p.goto('file://' + path.resolve(inD, f));
  await p.screenshot({ path: path.join(outD, f.replace(/\.svg$/, '.png')) });
  n++;
}
await b.close();
console.log(`${n} ảnh`);
