// Dịch vụ dựng ảnh khối (T8): POST /render {frame, strings, locale} → PNG, dựng bằng Sân khấu Khối thật (bản moov-app ghim, stage.lock.json).
// Chạy trong container riêng, chỉ mạng nội bộ. Trình duyệt chỉ mở khi có việc, rảnh IDLE_MS thì đóng để trả RAM.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';

const PORT = Number(process.env.PORT || 8091);
// Mặc định chỉ nghe máy này (chạy `node` trần thì không lộ ra mạng LAN); Dockerfile đặt HOST=0.0.0.0 cho container.
const HOST = process.env.HOST || '127.0.0.1';
const STAGE_DIR = process.env.STAGE_DIR || '/opt/stage';
const CHROME = process.env.CHROME_PATH || '/usr/bin/chromium';
const IDLE_MS = Number(process.env.RENDER_IDLE_MS || 120_000);
const TIMEOUT_MS = Number(process.env.RENDER_TIMEOUT_MS || 30_000);
const QUEUE_MAX = Number(process.env.RENDER_QUEUE_MAX || 40);
const BODY_MAX = 256 * 1024;
const LIB = path.join(path.dirname(new URL(import.meta.url).pathname), 'blocks.js');
const STARTER = path.join(path.dirname(new URL(import.meta.url).pathname), 'starter.sb3');
// Tên mặc định của dự án mở sẵn theo ngôn ngữ (hiện ở menu nhân vật/trang phục/phông nền khi frame không ghi).
const LOCALES = { vi: { sprite: 'Mèo', costume: 'Mèo', backdrop: 'Công viên' }, en: { sprite: 'Cat', costume: 'Cat', backdrop: 'Park' } };
const VIEWPORT = { width: 2600, height: 1500 };

// Phục vụ file Sân khấu Khối cho trình duyệt, chỉ 127.0.0.1.
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.wasm': 'application/wasm', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.sb3': 'application/octet-stream' };
const stageServer = http.createServer((req, res) => {
  let rel;
  try { rel = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { res.writeHead(400).end(); return; }
  const file = rel === '/starter.sb3' ? STARTER : path.join(STAGE_DIR, path.normalize(rel));
  if (file !== STARTER && !file.startsWith(STAGE_DIR + path.sep)) { res.writeHead(403).end(); return; }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' }).end(buf);
  });
});
await new Promise(r => stageServer.listen(0, '127.0.0.1', r));
const STAGE_URL = `http://127.0.0.1:${stageServer.address().port}/moov.html`;

let browser = null;
const pages = new Map(); // locale → Promise<page>
let idleTimer = null;

async function closeBrowser() {
  const b = browser; browser = null; pages.clear();
  if (b) await b.close().catch(() => {});
}
async function pageFor(locale) {
  if (!browser) browser = await chromium.launch({ executablePath: CHROME, args: ['--disable-dev-shm-usage', '--no-sandbox'] });
  if (!pages.has(locale)) {
    // Mỗi lúc chỉ giữ một trang (một ngôn ngữ): hai trang cùng mở đo được ~840 MiB, sát trần 1 GB.
    for (const [other, pending] of pages) { pages.delete(other); pending.then(p => p.close()).catch(() => {}); }
    pages.set(locale, (async () => {
      const p = await browser.newPage({ viewport: VIEWPORT, deviceScaleFactor: 2 });
      await p.goto(`${STAGE_URL}?lang=${locale}`, { waitUntil: 'networkidle' });
      await p.waitForFunction(() => window.vm && window.Blockly && Blockly.getMainWorkspace && Blockly.getMainWorkspace(), null, { timeout: 30_000 });
      await p.waitForTimeout(1500);
      await p.addScriptTag({ path: LIB });
      await p.evaluate(names => MB.init(names), LOCALES[locale]);
      return p;
    })().catch(e => { pages.delete(locale); throw e; }));
  }
  return pages.get(locale);
}
async function resize(p, size) {
  await p.setViewportSize(size);
  await p.evaluate(() => { window.dispatchEvent(new Event('resize')); Blockly.svgResize(Blockly.getMainWorkspace()); });
  await p.waitForTimeout(300);
}
async function render({ frame, strings, locale }) {
  const p = await pageFor(locale);
  // Tin nhắn đôi khi hiện tên tin nhắn khác (phần mềm chọn tin đầu tiên): dựng lại tới 6 lần như code BE, ở cả lượt dựng sau khi nới cửa sổ.
  const draw = async () => {
    for (let i = 0; i < 6; i++) {
      const r = await p.evaluate(([f, s]) => MB.render(f, s), [frame, strings]);
      if (r.broadcastsOk) return r;
    }
    throw new SpecError('tin nhắn hiện sai tên sau 6 lần dựng');
  };
  let r = await draw();
  if (!r.overflow.x && !r.overflow.y) return p.screenshot({ clip: r.clip });
  await resize(p, { width: VIEWPORT.width + r.overflow.x + 100, height: VIEWPORT.height + r.overflow.y + 100 });
  try {
    r = await draw();
    if (r.overflow.x || r.overflow.y) throw new Error('khung khối vẫn tràn sau khi nới cửa sổ');
    return await p.screenshot({ clip: r.clip });
  } finally { await resize(p, VIEWPORT); }
}

class SpecError extends Error {}
// Lỗi do frame (opcode lạ, giá trị menu không có, thiếu chữ) → 422; lỗi khác → 500.
const SPEC_ERR = /không có trong|thiếu chữ|thừa tham số|trùng khoá|không có nhãn|không che được/;

let queue = Promise.resolve();
let waiting = 0;
function enqueue(job) {
  waiting++;
  const run = queue.then(async () => {
    clearTimeout(idleTimer);
    let timer;
    try {
      return await Promise.race([job(), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('RENDER_TIMEOUT')), TIMEOUT_MS); })]);
    } catch (e) {
      // Quá giờ có thể để trang dở dang: đóng hẳn trình duyệt, lượt sau mở lại.
      if (e.message === 'RENDER_TIMEOUT') await closeBrowser();
      throw e;
    } finally {
      clearTimeout(timer); waiting--;
      idleTimer = setTimeout(closeBrowser, IDLE_MS);
    }
  });
  queue = run.catch(() => {});
  return run;
}

function badRequest(body) {
  if (!body || typeof body !== 'object') return 'body phải là JSON object';
  if (!Object.hasOwn(LOCALES, body.locale)) return `locale phải là ${Object.keys(LOCALES).join('|')}`;
  const f = body.frame;
  if (!f || typeof f !== 'object' || !Array.isArray(f.stacks) || !f.stacks.length || f.stacks.length > 12) return 'frame.stacks phải có 1–12 chuỗi khối';
  if (f.stacks.some(s => !s || !Array.isArray(s.blocks) || !s.blocks.length)) return 'mỗi chuỗi cần blocks';
  if (f.layout !== undefined && !['h', 'v', 'grid2'].includes(f.layout)) return 'layout phải là h|v|grid2';
  if (f.scale !== undefined && !(typeof f.scale === 'number' && f.scale >= 0.5 && f.scale <= 2)) return 'scale 0.5–2';
  const s = body.strings ?? {};
  if (typeof s !== 'object' || Array.isArray(s) || Object.values(s).some(v => typeof v !== 'string' || v.length > 500)) return 'strings phải là {khoá: chữ ≤ 500 ký tự}';
  return null;
}

const send = (res, code, obj) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(obj));
http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/healthz') return send(res, 200, { ok: true, browser: !!browser, waiting });
  if (req.method !== 'POST' || req.url !== '/render') return send(res, 404, { error: 'NOT_FOUND' });
  let size = 0; const chunks = [];
  req.on('data', c => {
    size += c.length;
    if (size <= BODY_MAX) return void chunks.push(c);
    if (res.headersSent) return;
    // Cắt kết nối sau khi trả xong 413, để bên gọi đọc được mã lỗi thay vì ECONNRESET.
    res.on('finish', () => req.destroy());
    res.writeHead(413, { 'content-type': 'application/json', connection: 'close' }).end(JSON.stringify({ error: 'BODY_TOO_LARGE' }));
  });
  req.on('end', async () => {
    if (size > BODY_MAX) return;
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return send(res, 400, { error: 'BAD_JSON' }); }
    const bad = badRequest(body);
    if (bad) return send(res, 400, { error: 'BAD_REQUEST', message: bad });
    if (waiting >= QUEUE_MAX) return send(res, 503, { error: 'BUSY' });
    try {
      const png = await enqueue(() => render({ frame: body.frame, strings: body.strings ?? {}, locale: body.locale }));
      res.writeHead(200, { 'content-type': 'image/png' }).end(png);
    } catch (e) {
      const msg = String(e.message || e).split('\n')[0].replace(/^page\.evaluate: (Error: )?/, '');
      if (e instanceof SpecError || SPEC_ERR.test(msg)) return send(res, 422, { error: 'FRAME_INVALID', message: msg.slice(0, 300) });
      if (msg === 'RENDER_TIMEOUT') return send(res, 504, { error: 'RENDER_TIMEOUT' });
      console.error('render failed', msg.slice(0, 300));
      send(res, 500, { error: 'RENDER_FAILED' });
    }
  });
}).listen(PORT, HOST, () => console.log(`block-render listening on ${HOST}:${PORT}`));

for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, async () => { await closeBrowser(); process.exit(0); });
