// Chạy TRONG trang Sân khấu Khối thật (moov.html, bản moov-app ghim): dựng kịch bản khối bằng chính khối của phần mềm rồi trả vùng cần chụp.
// Dựa trên `anh/blocklib-4.js` của BE (khoá mẫu Scratch 3). Thêm cho T8:
// - chữ hiển thị viết `$t(khoá)`, chữ thật lấy từ `strings` theo ngôn ngữ đang dựng; menu có sẵn ghi bằng mã nội bộ (`_mouse_`, `space`);
// - tên người dùng đặt (nhân vật, trang phục, phông nền, tin nhắn) khai trong frame thay cho danh sách cố định;
// - `canonical` đổi DSL tiếng Việt cũ của BE sang dạng trên (chạy trên trang ?lang=vi).
window.MB = (() => {
  let defaults = {};
  let live = {};
  // Tên người dùng đặt của frame đang dựng, thêm vào menu nhân vật/trang phục/phông nền (phần mềm chỉ liệt kê thứ có trong dự án).
  let extra = [];
  // Ô trống "___" của bài tìm lỗi/điền khối: thêm vào mọi menu của frame đang dựng (phần mềm không có lựa chọn này).
  let blanks = [];
  // Khối có `blank: true` (bài che đáp án): nhãn in trên khối (vd dấu ">" của khối so sánh) hiện "___"; id gắn lúc dựng XML để tìm lại khối.
  let blankIds = [];
  const BLANK = /^_{2,}$/;
  const USER_MENUS = new Set(['TOUCHINGOBJECTMENU', 'TO', 'TOWARDS', 'CLONE_OPTION', 'COSTUME', 'BACKDROP', 'OBJECT', 'DISTANCETOMENU']);
  const PLAIN_SHADOWS = ['note', 'math_number', 'text', 'math_whole_number', 'math_positive_number', 'math_integer', 'math_angle', 'colour_picker'];
  const BROADCAST_OPS = ['event_broadcast', 'event_broadcastandwait', 'event_whenbroadcastreceived'];
  const VAR_OPS = /^data_(setvariableto|changevariableby|showvariable|hidevariable)$/;
  const q = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const ws0 = () => Blockly.getMainWorkspace();
  const collect = () => { for (const b of ws0().getFlyout().getWorkspace().getTopBlocks(false)) { defaults[b.type] = Blockly.Xml.blockToDom(b); live[b.type] = b; } };

  // names = tên mặc định theo ngôn ngữ trang (hiện ở menu khi frame không ghi giá trị), vd {sprite:'Mèo', costume:'Mèo', backdrop:'Công viên'}.
  async function init(names = {}) {
    await vm.loadProject(await (await fetch('starter.sb3')).arrayBuffer());
    const stg0 = vm.runtime.targets.find(t => t.isStage);
    const spr0 = vm.runtime.targets.find(t => !t.isStage);
    vm.setEditingTarget(stg0.id); if (names.backdrop) vm.renameCostume(0, names.backdrop);
    vm.setEditingTarget(spr0.id); if (names.costume) vm.renameCostume(0, names.costume);
    if (names.sprite) vm.renameSprite(spr0.id, names.sprite);
    const orig = Blockly.FieldDropdown.prototype.getOptions;
    Blockly.FieldDropdown.prototype.getOptions = function () {
      const r = orig.apply(this, arguments);
      const add = USER_MENUS.has(this.name) ? [...extra, ...blanks] : blanks;
      if (!add.length) return r;
      const have = new Set(r.map(x => x[1]));
      return r.concat(add.filter(n => !have.has(n)).map(n => [n, n]));
    };
    await vm.extensionManager.loadExtensionURL('pen');
    await vm.extensionManager.loadExtensionURL('music');
    await sleep(3000);
    defaults = {}; live = {};
    collect();
    // Khối riêng của Sân khấu (event_whenstageclicked…) chỉ hiện khi chọn Sân khấu.
    const stg = vm.runtime.targets.find(t => t.isStage); const spr = vm.editingTarget;
    vm.setEditingTarget(stg.id); await sleep(2500);
    for (const b of ws0().getFlyout().getWorkspace().getTopBlocks(false)) { if (!defaults[b.type]) { defaults[b.type] = Blockly.Xml.blockToDom(b); live[b.type] = b; } }
    vm.setEditingTarget(spr.id); await sleep(1500);
    collect();
    return Object.keys(defaults).length;
  }

  function plan(op) {
    const b = live[op]; if (!b) return null;
    const out = [];
    for (const inp of b.inputList) {
      for (const f of inp.fieldRow) {
        if (f.name && f.EDITABLE !== false && f.name !== '') {
          let pairs = null; try { pairs = f.getOptions ? f.getOptions().filter(o => typeof o[0] === 'string') : null; } catch (e) {}
          out.push({ kind: 'field', name: f.name, options: pairs && pairs.map(o => o[0]), pairs, default: f.getText ? f.getText() : '' });
        }
      }
      if (inp.type === 1) {
        const dv = defaults[op].querySelector(`:scope > value[name="${inp.name}"]`);
        const sh = dv && dv.querySelector('shadow,block');
        const chk = inp.connection && inp.connection.check_;
        out.push({ kind: 'value', name: inp.name, check: chk, shadow: sh && sh.getAttribute('type'), default: sh && (sh.querySelector('field') || {}).textContent });
      } else if (inp.type === 3) out.push({ kind: 'statement', name: inp.name });
    }
    return out;
  }
  /** Lựa chọn của menu dạng ô tròn (shadow), vd sensing_touchingobjectmenu. */
  function shadowOptions(type, fieldName) {
    const tmp = ws0().newBlock(type); const opts = tmp.getField(fieldName).getOptions().filter(o => typeof o[0] === 'string'); tmp.dispose();
    return opts;
  }
  /** Khớp giá trị menu: mã nội bộ trước, rồi nhãn (DSL cũ ghi nhãn tiếng Việt). */
  const pick = (opts, v) => opts.find(o => o[1] === v) || opts.find(o => String(o[0]).trim().toLowerCase() === v.trim().toLowerCase());

  function xmlFor(spec, vars) {
    // `blank` chỉ dựng được ở nhánh khối thường phía dưới (gắn id rồi che nhãn): khối biến/tham số/khối tự tạo thì báo lỗi, không lặng lẽ bỏ qua.
    if (spec.blank && (['var', 'param', 'define', 'call'].includes(spec.op) || VAR_OPS.test(spec.op))) throw new Error(`${spec.op}: khối này không che được nhãn (blank)`);
    if (spec.op === 'var') { vars.add(spec.name); return `<block type="data_variable"><field name="VARIABLE">${q(spec.name)}</field></block>`; }
    if (spec.op === 'param') return `<block type="argument_reporter_string_number"><field name="VALUE">${q(spec.name)}</field></block>`;
    if (spec.op === 'define') {
      const names = spec.args || [];
      const ids = names.map((_, i) => 'arg' + i);
      const mut = `<mutation proccode="${q(spec.name)}" argumentids='${q(JSON.stringify(ids))}' argumentnames='${q(JSON.stringify(names))}' argumentdefaults='${q(JSON.stringify(names.map(() => '')))}' warp="false"></mutation>`;
      const reps = names.map((n, i) => `<value name="arg${i}"><shadow type="argument_reporter_string_number"><field name="VALUE">${q(n)}</field></shadow></value>`);
      const proto = `<shadow type="procedures_prototype">${mut}${reps.join('')}</shadow>`;
      return `<block type="procedures_definition"><statement name="custom_block">${proto}</statement>${(spec.body || []).length ? '<next>' + chain(spec.body, vars) + '</next>' : ''}</block>`;
    }
    if (spec.op === 'call') {
      const parts = spec.name.split(/(%s|%b)/).filter(x => x === '%s' || x === '%b');
      const ids = parts.map((_, i) => 'arg' + i);
      const mut = `<mutation proccode="${q(spec.name)}" argumentids='${q(JSON.stringify(ids))}' warp="false"></mutation>`;
      const vals = parts.map((p, i) => {
        const a = (spec.a || [])[i];
        const inner = (a && typeof a === 'object') ? xmlFor(a, vars) : `<shadow type="text"><field name="TEXT">${q(a ?? '')}</field></shadow>`;
        return `<value name="arg${i}">${inner}</value>`;
      });
      return `<block type="procedures_call">${mut}${vals.join('')}</block>`;
    }
    if (VAR_OPS.test(spec.op)) {
      const a = spec.a || []; vars.add(String(a[0]));
      const fv = `<field name="VARIABLE" variabletype="">${q(a[0])}</field>`;
      if (spec.op === 'data_showvariable' || spec.op === 'data_hidevariable') return `<block type="${spec.op}">${fv}</block>`;
      const isSet = spec.op === 'data_setvariableto';
      const v = a[1] ?? (isSet ? 0 : 1);
      const inner = (v && typeof v === 'object') ? xmlFor(v, vars) : `<shadow type="${isSet ? 'text' : 'math_number'}"><field name="${isSet ? 'TEXT' : 'NUM'}">${q(v)}</field></shadow>`;
      return `<block type="${spec.op}">${fv}<value name="VALUE">${inner}</value></block>`;
    }
    const d = defaults[spec.op];
    if (!d) throw new Error('opcode không có trong khung khối: ' + spec.op);
    const pl = plan(spec.op);
    const a = spec.a || [], sub = spec.sub || [];
    const nVal = pl.filter(p => p.kind !== 'statement').length;
    if (a.length > nVal) throw new Error(`${spec.op}: thừa tham số (có ${nVal} ô, nhận ${a.length})`);
    let ai = 0, si = 0, inner = '';
    const ser = n => new XMLSerializer().serializeToString(n);
    for (const p of pl) {
      if (p.kind === 'field') {
        const v = a[ai++];
        if (v === undefined || v === null) { // giữ mặc định
          const df = d.querySelector(`:scope > field[name="${p.name}"]`);
          if (df) inner += ser(df);
          continue;
        }
        let val = String(v);
        if (p.options) {
          const hit = pick(p.pairs, val);
          if (!hit) throw new Error(`${spec.op}: "${val}" không có trong ${p.name}: ${p.pairs.map(o => o[1]).join(' | ')}`);
          val = hit[1];
        }
        const bc = p.name === 'BROADCAST_OPTION';
        inner += `<field name="${p.name}"${bc ? ` variabletype="broadcast_msg" id="${q(val)}"` : ''}>${q(val)}</field>`;
      } else if (p.kind === 'value') {
        const v = a[ai++];
        const dv = d.querySelector(`:scope > value[name="${p.name}"]`);
        const sh = dv && dv.querySelector('shadow,block');
        if (v && typeof v === 'object') inner += `<value name="${p.name}">${xmlFor(v, vars)}${sh && sh.tagName === 'shadow' ? ser(sh) : ''}</value>`;
        else if (v === undefined || v === null) { if (dv) inner += ser(dv); }
        else {
          let cl;
          if (sh) cl = sh.cloneNode(true);
          else { const t = (p.check || []).includes('Number') ? 'math_number' : 'text'; cl = new DOMParser().parseFromString(`<shadow type="${t}"><field name="${t === 'text' ? 'TEXT' : 'NUM'}"></field></shadow>`, 'text/xml').documentElement; }
          const f = cl.querySelector('field');
          let val = String(v);
          const st = cl.getAttribute('type');
          if (!PLAIN_SHADOWS.includes(st)) {
            const opts = shadowOptions(st, f.getAttribute('name'));
            const hit = pick(opts, val);
            if (!hit) throw new Error(`${spec.op}: "${val}" không có trong menu ${st}: ${opts.map(o => o[1]).join(' | ')}`);
            val = hit[1];
          }
          f.textContent = val;
          if (f.getAttribute('variabletype') === 'broadcast_msg') f.setAttribute('id', val);
          inner += `<value name="${p.name}">${ser(cl)}</value>`;
        }
      } else {
        inner += `<statement name="${p.name}">${chain(sub[si++] || [], vars)}</statement>`;
      }
    }
    if (spec.op === 'control_stop') inner = `<mutation hasnext="${/other scripts|___/.test(inner) ? 'true' : 'false'}"></mutation>` + inner;
    let id = '';
    if (spec.blank) { blankIds.push(`blank-${blankIds.length + 1}`); id = ` id="${blankIds.at(-1)}"`; }
    return `<block type="${spec.op}"${id}>${inner}</block>`.replace(/ xmlns="[^"]*"/g, '');
  }
  function chain(list, vars) {
    if (!list.length) return '';
    const [h, ...t] = list;
    let x = xmlFor(h, vars);
    if (t.length) x = x.replace(/<\/block>$/, `<next>${chain(t, vars)}</next></block>`);
    return x;
  }

  /** Thay mọi `$t(khoá)` trong chuỗi của frame bằng chữ của ngôn ngữ đang dựng; thiếu khoá là lỗi (không được ra ảnh có "$t(…)"). */
  function localize(o, strings) {
    if (typeof o === 'string') return o.replace(/\$t\(([^()\s]+)\)/g, (_m, k) => {
      if (!Object.prototype.hasOwnProperty.call(strings, k)) throw new Error(`thiếu chữ cho khoá ${k}`);
      return strings[k];
    });
    if (Array.isArray(o)) return o.map(x => localize(x, strings));
    if (o && typeof o === 'object') return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, localize(v, strings)]));
    return o;
  }
  function broadcastsOf(frame) {
    const out = new Set();
    const walk = o => { if (Array.isArray(o)) o.forEach(walk); else if (o && typeof o === 'object') { if (BROADCAST_OPS.includes(o.op) && o.a && typeof o.a[0] === 'string') out.add(o.a[0]); Object.values(o).forEach(walk); } };
    walk(frame.stacks);
    return [...out];
  }
  async function ensureBroadcasts(ws, names) {
    let made = false;
    names.forEach(n => { if (!ws.getVariableById(n)) { ws.createVariable(n, 'broadcast_msg', n); made = true; } });
    if (!made) return;
    await sleep(1000);
    collect();
  }

  // frame = {layout:'h'|'v'|'grid2', stacks:[{caption?, blocks:[...]}], sprites?, costumes?, backdrops?, scale?}
  async function render(rawFrame, strings) {
    const frame = localize(rawFrame, strings || {});
    extra = [...(frame.sprites || []), ...(frame.costumes || []), ...(frame.backdrops || [])].map(String);
    blanks = []; blankIds = [];
    const walkBlank = o => { if (typeof o === 'string') { if (BLANK.test(o) && !blanks.includes(o)) blanks.push(o); } else if (o && typeof o === 'object') Object.values(o).forEach(walkBlank); };
    walkBlank(frame.stacks);
    const ws = ws0();
    const broadcasts = broadcastsOf(frame);
    await ensureBroadcasts(ws, broadcasts);
    ws.getTopBlocks(false).forEach(t => t.dispose(false));
    document.querySelectorAll('.bl-cap').forEach(n => n.remove());
    const vars = new Set();
    const walkV = o => { if (Array.isArray(o)) o.forEach(walkV); else if (o && typeof o === 'object') { if (o.op === 'var') vars.add(o.name); if (VAR_OPS.test(o.op)) vars.add(String(o.a[0])); Object.values(o).forEach(walkV); } };
    walkV(frame.stacks);
    vars.forEach(n => { if (!ws.getVariable(n)) ws.createVariable(n); });
    await sleep(300);
    await ensureBroadcasts(ws, broadcasts);
    collect();
    const xmls = frame.stacks.map(s => chain(s.blocks, vars));
    ws.setScale(frame.scale || 1);
    const els = [];
    frame.stacks.forEach((s, i) => {
      const dom = Blockly.Xml.textToDom(`<xml xmlns="http://www.w3.org/1999/xhtml">${xmls[i]}</xml>`);
      const ids = Blockly.Xml.domToWorkspace(dom, ws);
      els.push(ws.getBlockById(ids[0]));
    });
    blankIds.forEach(id => {
      const b = ws.getBlockById(id);
      const labels = b.inputList.flatMap(inp => inp.fieldRow).filter(f => f instanceof Blockly.FieldLabel && f.getText().trim());
      if (!labels.length) throw new Error(`${b.type}: khối không có nhãn để che (blank)`);
      labels.forEach(f => f.setText('___'));
      b.render();
    });
    await sleep(50);
    const gap = 36, cap = 44; let x = 0, y = 0, rowH = 0, col = 0;
    const lay = frame.layout || 'h';
    const caps = [];
    els.forEach((b, i) => {
      const hw = b.getHeightWidth();
      if (lay === 'grid2' && col === 2) { col = 0; x = 0; y += rowH + gap + cap; rowH = 0; }
      b.moveBy(x - b.getRelativeToSurfaceXY().x, y + cap - b.getRelativeToSurfaceXY().y);
      if (frame.stacks[i].caption) caps.push({ t: frame.stacks[i].caption, x, y: y + 14 });
      if (lay === 'v') { y += hw.height + gap + cap; }
      else if (lay === 'grid2') { x += hw.width + gap * 2; rowH = Math.max(rowH, hw.height); col++; }
      else { x += hw.width + gap * 2; }
    });
    caps.forEach(c => {
      const t = document.createElementNS('http://www.w3.org/2000/svg', 'text');
      t.setAttribute('x', c.x); t.setAttribute('y', c.y); t.setAttribute('class', 'bl-cap');
      t.setAttribute('style', 'font:700 14px sans-serif;fill:#575e75');
      t.textContent = c.t; ws.getCanvas().appendChild(t);
    });
    await sleep(50);
    const bb = ws.getBlocksBoundingBox();
    const sc = ws.scale;
    ws.translate(-bb.x * sc + 500, -bb.y * sc + 120);
    // Nền trắng, ẩn lưới, khung khối, nút phóng to.
    if (!document.getElementById('bl-css')) {
      const st = document.createElement('style'); st.id = 'bl-css';
      st.textContent = '.blocklyMainBackground{fill:#fff!important;stroke:none!important}.blocklyGridPattern,pattern{display:none}.blocklyFlyout,.blocklyFlyoutBackground,.blocklyToolboxDiv,.blocklyZoom,.blocklyScrollbarVertical,.blocklyScrollbarHorizontal,.blocklyBlockMenu{display:none}';
      document.head.appendChild(st);
    }
    await sleep(100);
    let L = 1e9, T = 1e9, R = -1e9, B = -1e9;
    // Đo cả chữ chú thích (code BE trừ cứng 24 px nên cắt mất nửa trên chú thích).
    [...ws.getAllBlocks().map(b => b.getSvgRoot()), ...document.querySelectorAll('.bl-cap')].forEach(el => { const r = el.getBoundingClientRect(); L = Math.min(L, r.left); T = Math.min(T, r.top); R = Math.max(R, r.right); B = Math.max(B, r.bottom); });
    // Tin nhắn đôi khi hiện tên tin nhắn khác (phần mềm chọn tin nhắn đầu tiên): server so và dựng lại.
    const shown = ws.getAllBlocks().map(b => b.getField('BROADCAST_OPTION')).filter(Boolean).map(f => f.getText()).sort();
    const want = [];
    const walkB = o => { if (Array.isArray(o)) o.forEach(walkB); else if (o && typeof o === 'object') { if (BROADCAST_OPS.includes(o.op) && o.a && o.a[0] != null) want.push(String(o.a[0])); Object.values(o).forEach(walkB); } };
    walkB(frame.stacks);
    // Kịch bản rộng/cao hơn vùng khối (bên phải là sân khấu): server nới cửa sổ thêm `overflow` rồi dựng lại.
    const area = ws.getParentSvg().getBoundingClientRect();
    const overflow = { x: Math.max(0, Math.ceil(R + 14 - area.right)), y: Math.max(0, Math.ceil(B + 10 - area.bottom)) };
    return { clip: { x: Math.floor(L - 14), y: Math.floor(T - 10), width: Math.ceil(R - L + 28), height: Math.ceil(B - T + 20) }, overflow, broadcastsOk: JSON.stringify(shown) === JSON.stringify(want.sort()) };
  }

  /**
   * DSL cũ (nhãn và chữ tiếng Việt) → DSL không phụ thuộc ngôn ngữ + `strings` (khoá → chữ gốc). Chạy trên trang ?lang=vi.
   * Menu có sẵn → mã nội bộ; chữ người dùng (lời nói, tên biến, tin nhắn, nhân vật, trang phục, phông nền, khối tự tạo) → `$t(khoá)`;
   * số, màu, "___" (ô trống của bài tìm lỗi) giữ nguyên. Khoá = băm của chữ, nên cùng chữ ở nhiều ảnh dùng chung một khoá.
   */
  function canonical(frame0) {
    const strings = {};
    const sprites = new Set(), costumes = new Set(), backdrops = new Set();
    extra = []; blanks = []; // menu chỉ còn lựa chọn của phần mềm + tên trong dự án mở sẵn
    // Tên nhân vật/trang phục/phông nền của dự án mở sẵn đổi theo ngôn ngữ trang, nên trùng tên đó vẫn là chữ người dùng.
    const projectNames = new Set(vm.runtime.targets.flatMap(tg => [tg.getName(), ...tg.getCostumes().map(c => c.name)]));
    const key = s => { let h = 5381; for (const c of s) h = ((h * 33) ^ c.codePointAt(0)) >>> 0; return 't' + h.toString(36); };
    const t = s => {
      s = String(s); if (/^\s*$/.test(s) || BLANK.test(s)) return s;
      const k = key(s);
      if (strings[k] !== undefined && strings[k] !== s) throw new Error(`trùng khoá ${k}: "${strings[k]}" / "${s}"`);
      strings[k] = s; return `$t(${k})`;
    };
    const numeric = v => typeof v === 'number' || /^-?\d+([.,]\d+)?$/.test(String(v).trim());
    const proc = name => name.split(/(%[sb])/).map(p => (p === '%s' || p === '%b' || !p.trim() ? p : p.replace(/\S(.*\S)?/, m => t(m)))).join('');
    const userValue = (fieldName, v) => {
      const out = t(v);
      if (fieldName === 'COSTUME') costumes.add(out); else if (fieldName === 'BACKDROP') backdrops.add(out); else sprites.add(out);
      return out;
    };
    const menuValue = (fieldName, opts, v, op) => {
      if (BLANK.test(String(v))) return String(v);
      const hit = pick(opts, String(v));
      if (hit && !projectNames.has(hit[1])) return hit[1];
      if (USER_MENUS.has(fieldName)) return userValue(fieldName, v);
      if (hit) return hit[1];
      throw new Error(`${op}: "${v}" không có trong ${fieldName}: ${opts.map(o => o[1]).join(' | ')}`);
    };
    function block(spec) {
      if (spec.op === 'var' || spec.op === 'param') return { ...spec, name: t(spec.name) };
      if (spec.op === 'define') return { ...spec, name: proc(spec.name), args: (spec.args || []).map(t), body: (spec.body || []).map(block) };
      if (spec.op === 'call') return { ...spec, name: proc(spec.name), a: (spec.a || []).map(v => (v && typeof v === 'object' ? block(v) : numeric(v) ? v : t(v))) };
      if (VAR_OPS.test(spec.op)) { const a = [...(spec.a || [])]; a[0] = t(a[0]); if (a.length > 1) a[1] = a[1] && typeof a[1] === 'object' ? block(a[1]) : numeric(a[1]) ? a[1] : t(a[1]); return { ...spec, a }; }
      const pl = plan(spec.op);
      if (!pl) throw new Error('opcode không có trong khung khối: ' + spec.op);
      const a = [...(spec.a || [])];
      let ai = 0;
      for (const p of pl) {
        if (p.kind === 'statement') continue;
        const i = ai++;
        const v = a[i];
        if (v === undefined || v === null) continue;
        if (typeof v === 'object') { a[i] = block(v); continue; }
        if (p.kind === 'field') {
          if (p.name === 'BROADCAST_OPTION') { a[i] = t(v); continue; }
          if (!p.options) { a[i] = numeric(v) ? v : t(v); continue; }
          a[i] = menuValue(p.name, p.pairs, v, spec.op);
          continue;
        }
        if (p.shadow === 'event_broadcast_menu') { a[i] = t(v); continue; }
        if (p.shadow && !PLAIN_SHADOWS.includes(p.shadow)) {
          const d = defaults[spec.op].querySelector(`:scope > value[name="${p.name}"] shadow field`);
          const fieldName = d && d.getAttribute('name');
          a[i] = menuValue(fieldName, shadowOptions(p.shadow, fieldName), v, spec.op);
          continue;
        }
        a[i] = numeric(v) || p.shadow === 'colour_picker' ? v : t(v);
      }
      return { ...spec, a, ...(spec.sub ? { sub: spec.sub.map(list => list.map(block)) } : {}) };
    }
    const out = { ...frame0, stacks: frame0.stacks.map(s => ({ ...s, ...(s.caption ? { caption: t(s.caption) } : {}), blocks: s.blocks.map(block) })) };
    for (const c of frame0.costumes || []) costumes.add(t(c));
    for (const b of frame0.backdrops || []) backdrops.add(t(b));
    delete out.costumes; delete out.backdrops;
    if (sprites.size) out.sprites = [...sprites];
    if (costumes.size) out.costumes = [...costumes];
    if (backdrops.size) out.backdrops = [...backdrops];
    return { frame: out, strings };
  }

  return { init, render, canonical, slots: plan, ops: () => Object.keys(defaults) };
})();
