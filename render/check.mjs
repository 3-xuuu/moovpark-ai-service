// Tự kiểm dịch vụ dựng ảnh: node check.mjs <url> [thư mục frame canonical] [strings.vi.json] [strings.en.json] [thư mục ghi PNG]
// Không có thư mục frame thì chỉ chạy mấy frame mẫu bên dưới. Thoát mã 1 nếu có ca hỏng.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

const [url = 'http://127.0.0.1:8091', dir, viFile, enFile, outDir] = process.argv.slice(2);
const post = async body => {
  const r = await fetch(url + '/render', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, type: r.headers.get('content-type'), buf: Buffer.from(await r.arrayBuffer()) };
};
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

// Frame mẫu: menu ghi mã nội bộ, chữ người dùng qua $t(), tên nhân vật khai trong `sprites`, ô trống "___".
const strings = {
  vi: { hi: 'Xin chào!', fish: 'Cá', win: 'thắng', draw: 'vẽ %s', side: 'cạnh', score: 'điểm' },
  en: { hi: 'Hello!', fish: 'Fish', win: 'win', draw: 'draw %s', side: 'side', score: 'score' },
};
const samples = [
  { layout: 'h', sprites: ['$t(fish)'], stacks: [{ blocks: [{ op: 'event_whenflagclicked' }, { op: 'looks_sayforsecs', a: ['$t(hi)', 2] }, { op: 'control_if', a: [{ op: 'sensing_touchingobject', a: ['$t(fish)'] }], sub: [[{ op: 'event_broadcast', a: ['$t(win)'] }]] }] }] },
  { layout: 'v', stacks: [{ caption: '(A)', blocks: [{ op: 'event_whenkeypressed', a: ['space'] }, { op: 'data_changevariableby', a: ['$t(score)', 1] }] }, { caption: '(B)', blocks: [{ op: 'control_stop', a: ['___'] }] }] },
  { layout: 'h', stacks: [{ blocks: [{ op: 'define', name: '$t(draw)', args: ['$t(side)'], body: [{ op: 'pen_penDown' }, { op: 'control_repeat', a: [4], sub: [[{ op: 'motion_movesteps', a: [{ op: 'param', name: '$t(side)' }] }, { op: 'motion_turnright', a: [90] }]] }] }] }] },
];

const health = await (await fetch(url + '/healthz')).json();
assert.equal(health.ok, true);
for (const locale of ['vi', 'en']) {
  for (const frame of samples) {
    const r = await post({ frame, strings: strings[locale], locale });
    assert.equal(r.status, 200, `${locale}: ${r.buf.toString().slice(0, 200)}`);
    assert.ok(r.buf.subarray(0, 4).equals(PNG));
  }
}
// Lỗi frame → 422 kèm lý do; sai dạng → 400.
assert.equal((await post({ frame: samples[0], strings: {}, locale: 'vi' })).status, 422, 'thiếu chữ cho $t() phải 422');
assert.equal((await post({ frame: { stacks: [{ blocks: [{ op: 'motion_nope' }] }] }, strings: {}, locale: 'vi' })).status, 422);
assert.equal((await post({ frame: { stacks: [{ blocks: [{ op: 'event_whenkeypressed', a: ['phím cách lạ'] }] }] }, locale: 'en' })).status, 422);
assert.equal((await post({ frame: samples[0], strings: strings.vi, locale: 'fr' })).status, 400);
assert.equal((await post({ frame: { stacks: [] }, locale: 'vi' })).status, 400);
console.log('mẫu: đạt');

if (dir) {
  const sv = JSON.parse(fs.readFileSync(viFile, 'utf8'));
  const se = JSON.parse(fs.readFileSync(enFile, 'utf8'));
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.json'));
  for (const [locale, s] of [['vi', sv], ['en', se]]) {
    if (outDir) fs.mkdirSync(path.join(outDir, locale), { recursive: true });
    let ok = 0; const bad = []; const t0 = Date.now();
    for (const f of files) {
      const r = await post({ frame: JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')), strings: s, locale });
      if (r.status === 200) { ok++; if (outDir) fs.writeFileSync(path.join(outDir, locale, f.replace(/\.json$/, '.png')), r.buf); }
      else bad.push(`${f}: ${r.status} ${r.buf.toString().slice(0, 160)}`);
    }
    console.log(`${locale}: ${ok}/${files.length} ảnh, ${Math.round((Date.now() - t0) / files.length)} ms/ảnh (cả lượt mở trình duyệt)`);
    bad.forEach(b => console.log('  !', b));
    if (bad.length) process.exitCode = 1;
  }
}
