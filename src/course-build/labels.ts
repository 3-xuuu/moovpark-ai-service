/**
 * Nhãn khối cho course-builder, đồng bộ với student.learn.stage.opcode trong moov-app/web/messages.
 * Sinh lại khi moov-app đổi nhãn: đọc vi.json/en.json rồi chép thành bảng này (giữ chữ thường đầu câu như tên in trên khối).
 */
export const COURSE_BLOCK_NAMES: Record<string, { vi: string; en: string }> = {
  "event_whenflagclicked": { vi: "khi bấm vào cờ xanh", en: "when green flag clicked" },
  "event_whenkeypressed": { vi: "khi bấm phím …", en: "when … key pressed" },
  "event_whenthisspriteclicked": { vi: "khi bấm vào nhân vật này", en: "when this sprite clicked" },
  "event_whenstageclicked": { vi: "khi bấm vào phông nền", en: "when stage clicked" },
  "event_whenbroadcastreceived": { vi: "khi nhận tin nhắn …", en: "when I receive …" },
  "event_whenbackdropswitchesto": { vi: "khi phông nền chuyển thành …", en: "when backdrop switches to …" },
  "event_whentouchingobject": { vi: "khi chạm vào …", en: "when touching …" },
  "event_broadcast": { vi: "phát tin …", en: "broadcast …" },
  "event_broadcastandwait": { vi: "phát tin … và đợi", en: "broadcast … and wait" },
  "control_start_as_clone": { vi: "khi tôi bắt đầu là một bản sao", en: "when I start as a clone" },
  "control_create_clone_of": { vi: "tạo bản sao của …", en: "create clone of …" },
  "control_delete_this_clone": { vi: "xóa bản sao này", en: "delete this clone" },
  "control_wait": { vi: "đợi … giây", en: "wait … seconds" },
  "control_wait_until": { vi: "đợi đến khi …", en: "wait until …" },
  "control_repeat": { vi: "lặp lại … lần", en: "repeat … times" },
  "control_forever": { vi: "liên tục", en: "forever" },
  "control_if": { vi: "nếu … thì", en: "if … then" },
  "control_if_else": { vi: "nếu … thì … nếu không thì", en: "if … then … else" },
  "control_repeat_until": { vi: "lặp lại cho đến khi …", en: "repeat until …" },
  "control_stop": { vi: "dừng lại …", en: "stop …" },
  "motion_movesteps": { vi: "di chuyển … bước", en: "move … steps" },
  "motion_turnright": { vi: "xoay phải … độ", en: "turn right … degrees" },
  "motion_turnleft": { vi: "xoay trái … độ", en: "turn left … degrees" },
  "motion_goto": { vi: "đi tới …", en: "go to …" },
  "motion_gotoxy": { vi: "đi tới điểm x: … y: …", en: "go to x: … y: …" },
  "motion_glideto": { vi: "lướt trong … giây tới …", en: "glide … secs to …" },
  "motion_glidesecstoxy": { vi: "lướt trong … giây tới điểm x: … y: …", en: "glide … secs to x: … y: …" },
  "motion_pointindirection": { vi: "đặt hướng bằng …", en: "point in direction …" },
  "motion_pointtowards": { vi: "hướng về phía …", en: "point towards …" },
  "motion_changexby": { vi: "thay đổi x một lượng …", en: "change x by …" },
  "motion_setx": { vi: "đặt x bằng …", en: "set x to …" },
  "motion_changeyby": { vi: "thay đổi y một lượng …", en: "change y by …" },
  "motion_setrotationstyle": { vi: "đặt kiểu xoay …", en: "set rotation style …" },
  "motion_ifonedgebounce": { vi: "bật lại nếu chạm cạnh", en: "if on edge, bounce" },
  "motion_xposition": { vi: "tọa độ x", en: "x position" },
  "motion_yposition": { vi: "tọa độ y", en: "y position" },
  "looks_say": { vi: "nói …", en: "say …" },
  "looks_sayforsecs": { vi: "nói … trong … giây", en: "say … for … seconds" },
  "looks_think": { vi: "nghĩ …", en: "think …" },
  "looks_show": { vi: "hiện", en: "show" },
  "looks_hide": { vi: "ẩn", en: "hide" },
  "looks_nextcostume": { vi: "trang phục kế tiếp", en: "next costume" },
  "looks_switchcostumeto": { vi: "chuyển sang trang phục …", en: "switch costume to …" },
  "looks_changesizeby": { vi: "đổi kích thước một lượng …", en: "change size by …" },
  "looks_setsizeto": { vi: "đặt kích thước thành … %", en: "set size to … %" },
  "looks_changeeffectby": { vi: "thay đổi hiệu ứng … một lượng …", en: "change … effect by …" },
  "looks_seteffectto": { vi: "đặt hiệu ứng … bằng …", en: "set … effect to …" },
  "looks_cleargraphiceffects": { vi: "bỏ các hiệu ứng đồ họa", en: "clear graphic effects" },
  "looks_gotofrontback": { vi: "đi tới lớp (phía trên cùng / phía sau cùng)", en: "go to front / back layer" },
  "looks_nextbackdrop": { vi: "phông nền tiếp theo", en: "next backdrop" },
  "looks_switchbackdropto": { vi: "đổi phông nền thành …", en: "switch backdrop to …" },
  "sound_play": { vi: "bắt đầu âm thanh …", en: "start sound …" },
  "sound_playuntildone": { vi: "phát âm thanh … đến hết", en: "play sound … until done" },
  "sensing_touchingobject": { vi: "đang chạm vào …?", en: "touching …?" },
  "sensing_touchingcolor": { vi: "đang chạm màu …?", en: "touching color …?" },
  "sensing_coloristouchingcolor": { vi: "màu … đang chạm màu …?", en: "color … is touching color …?" },
  "sensing_keypressed": { vi: "phím … được bấm?", en: "key … pressed?" },
  "sensing_askandwait": { vi: "hỏi … và đợi", en: "ask … and wait" },
  "sensing_answer": { vi: "trả lời", en: "answer" },
  "sensing_mousex": { vi: "tọa độ x con trỏ chuột", en: "mouse x position" },
  "sensing_mousey": { vi: "tọa độ y con trỏ chuột", en: "mouse y position" },
  "sensing_resettimer": { vi: "đặt lại đồng hồ bấm giờ", en: "reset timer" },
  "sensing_timer": { vi: "đồng hồ bấm giờ", en: "timer" },
  "operator_add": { vi: "… + …", en: "… + …" },
  "operator_subtract": { vi: "… - …", en: "… - …" },
  "operator_multiply": { vi: "… * …", en: "… * …" },
  "operator_divide": { vi: "… / …", en: "… / …" },
  "operator_random": { vi: "lấy ngẫu nhiên từ … đến …", en: "pick random … to …" },
  "operator_gt": { vi: "… > …", en: "… > …" },
  "operator_lt": { vi: "… < …", en: "… < …" },
  "operator_equals": { vi: "… = …", en: "… = …" },
  "operator_and": { vi: "… và …", en: "… and …" },
  "operator_or": { vi: "… hoặc …", en: "… or …" },
  "operator_not": { vi: "không phải …", en: "not …" },
  "operator_join": { vi: "kết hợp … …", en: "join … …" },
  "operator_mod": { vi: "… chia lấy dư …", en: "… mod …" },
  "operator_round": { vi: "làm tròn …", en: "round …" },
  "data_setvariableto": { vi: "đặt biến … thành …", en: "set variable … to …" },
  "data_changevariableby": { vi: "thay đổi biến … một lượng …", en: "change variable … by …" },
  "data_showvariable": { vi: "hiện biến …", en: "show variable …" },
  "data_hidevariable": { vi: "ẩn biến …", en: "hide variable …" },
  "pen_clear": { vi: "xóa tất cả", en: "erase all" },
  "pen_stamp": { vi: "in hình", en: "stamp" },
  "pen_penDown": { vi: "đặt bút", en: "pen down" },
  "pen_penUp": { vi: "nhấc bút", en: "pen up" },
  "pen_setPenColorToColor": { vi: "chọn bút màu …", en: "set pen color to …" },
  "pen_changePenColorParamBy": { vi: "thay đổi … của bút một lượng …", en: "change pen … by …" },
  "pen_setPenSizeTo": { vi: "đặt kích thước bút vẽ bằng …", en: "set pen size to …" },
  "pen_changePenSizeBy": { vi: "thay đổi độ dày của nét bút …", en: "change pen size by …" },
  "music_playDrumForBeats": { vi: "chơi trống … trong … nhịp", en: "play drum … for … beats" },
  "music_restForBeats": { vi: "nghỉ trong … nhịp", en: "rest for … beats" },
  "music_playNoteForBeats": { vi: "chơi nốt nhạc … trong … nhịp", en: "play note … for … beats" },
  "music_setInstrument": { vi: "đặt nhạc cụ là …", en: "set instrument to …" },
  "music_setTempo": { vi: "thay đổi nhịp độ thành …", en: "set tempo to …" },
  "procedures_definition": { vi: "định nghĩa khối …", en: "define block …" },
  "procedures_call": { vi: "gọi khối tự tạo …", en: "call custom block …" },
  "argument_reporter_string_number": { vi: "tên tham số", en: "parameter name" },
  "motion_sety": { vi: "đặt y bằng …", en: "set y to …" },
  "looks_thinkforsecs": { vi: "nghĩ … trong … giây", en: "think … for … seconds" },
  "sound_stopallsounds": { vi: "ngừng mọi âm thanh", en: "stop all sounds" },
  "sound_changevolumeby": { vi: "thay đổi âm lượng một lượng …", en: "change volume by …" },
  "sound_setvolumeto": { vi: "đặt âm lượng … %", en: "set volume to … %" },
  "sensing_mousedown": { vi: "chuột được nhấn?", en: "mouse down?" },
};

export const COURSE_EVENT_IDS = [
  "event_whenflagclicked", "event_whenkeypressed", "event_whenthisspriteclicked", "event_whenstageclicked",
  "event_whenbroadcastreceived", "event_whenbackdropswitchesto", "event_whentouchingobject", "control_start_as_clone",
];
const COURSE_EVENT_SET = new Set<string>(COURSE_EVENT_IDS);
export const COURSE_ALL_IDS = Object.keys(COURSE_BLOCK_NAMES);
export const COURSE_BLOCK_IDS = COURSE_ALL_IDS.filter((id) => !COURSE_EVENT_SET.has(id));

/** Các lần nhắc khối Scratch 3 trong chữ, dùng nhãn hiện hành của Moov App. */
export function courseBlockMentions(text: string): string[][] {
  const names = COURSE_BLOCK_NAMES;
  const ids = COURSE_ALL_IDS;
  const norm = (s: string) => s.normalize('NFC').toLowerCase();
  const patterns = ids.flatMap((id) => [names[id]?.vi, names[id]?.en].filter((x): x is string => !!x).map((label) => {
    const normalized = norm(label);
    const parts = normalized.split(/…|\.\.\./u).map((part) => part.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    return { id, length: label.length, edgeSlot: /^(?:…|\.\.\.)|(?:…|\.\.\.)$/u.test(normalized), stripped: normalized.replace(/…|\.\.\./gu, '').replace(/\s+/gu, ' ').trim(), re: new RegExp(`^${parts.join('\\s*.{0,40}?\\s*')}$`, 'u') };
  })).sort((a, b) => b.length - a.length);
  const rawIds = new RegExp(`(?<![\\w])(?:${ids.join('|')})(?![\\w])`, 'gu');
  const heads = ids.flatMap((id) => [names[id]?.vi, names[id]?.en].filter((x): x is string => !!x && /…|\.\.\./u.test(x))
    .map((label) => ({ id, head: norm(label).split(/…|\.\.\./u)[0]!.trim() })).filter((x) => x.head));
  const t = norm(text);
  const mentions: string[][] = (t.match(rawIds) ?? []).map((id) => [id]);
  const quoted = [/"([^"\n]{1,80})"/gu, /“([^”\n]{1,80})”/gu, /'([^'\n]{1,80})'/gu, /‘([^’\n]{1,80})’/gu].flatMap((re) => [...t.matchAll(re)].map((m) => ({ text: m[1]!.trim(), quoted: true })));
  const whole = t.trim().replace(/^["“'‘]|["”'’]$/gu, '').replace(/[.!?:]+$/u, '').trim();
  const segments = [...quoted, ...(whole.length <= 40 && !/["“”'‘’]/u.test(whole) ? [{ text: whole, quoted: false }] : [])];
  for (const { text: segment, quoted: isQuoted } of segments) {
    const matched = patterns.filter((p) => (!p.edgeSlot || isQuoted || /…|\.\.\./u.test(segment) || segment === p.stripped) && p.re.test(segment));
    const longest = Math.max(0, ...matched.map((p) => p.length));
    const found = [...new Set([...matched.filter((p) => p.length === longest).map((p) => p.id), ...heads.filter((h) => h.head === segment).map((h) => h.id)])];
    if (found.length) mentions.push(found);
  }
  return mentions;
}

export const courseOpcodesInText = (text: string): string[] => [...new Set(courseBlockMentions(text).flat())];
