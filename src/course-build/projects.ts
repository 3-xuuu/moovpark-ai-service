import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";
import type { DslBlock } from "./schema.js";
import slotTable from "./stage-slots.json" with { type: "json" };

// T9 (A8): dựng dự án mẫu từ mô tả khối (cùng DSL với ảnh khối) và chấm bằng bản chép luật moov-app:
// Sb3Inspector.facts + ActivityScorer.scoreStage (Sân khấu Khối), JrInspector.project + ActivityScorer.scoreJr (Sân khấu Bé).
// moov-app đổi luật chấm/đếm khối thì chép lại hai hàm *Facts và score*.

export type SpriteSpec = { name: string; scripts: DslBlock[][] };
export type ProjectSpec = { sprites: SpriteSpec[]; pages?: number };
export type Facts = { sprites: string[]; opcodes: Record<string, number>; blocks: number; pages?: number };
export type Check = { kind: "SPRITE" | "SPRITES" | "PAGES" | "BLOCK" | "EVENT" | "MIN_BLOCKS"; name: string; ok: boolean };
export type Score = { score: number; checks: Check[] };

type Slot = { kind: "field"; name: string; choices: Record<string, string>; default: string } | { kind: "value"; name: string; shadow?: string; default?: string } | { kind: "statement"; name: string };
const SLOTS = slotTable.opcodes as Record<string, Slot[]>;
const PRIMITIVE: Record<string, number> = { math_number: 4, math_positive_number: 5, math_whole_number: 6, math_integer: 7, math_angle: 8, colour_picker: 9, text: 10 };
// Tên field trong khối menu (bóng) khác tên ô của khối cha ở vài khối.
const MENU_FIELD: Record<string, string> = {
    motion_goto_menu: "TO", motion_glideto_menu: "TO", motion_pointtowards_menu: "TOWARDS", looks_costume: "COSTUME", looks_backdrops: "BACKDROP",
    sound_sounds_menu: "SOUND_MENU", event_broadcast_menu: "BROADCAST_OPTION", control_create_clone_of_menu: "CLONE_OPTION", sensing_touchingobjectmenu: "TOUCHINGOBJECTMENU",
    sensing_distancetomenu: "DISTANCETOMENU", sensing_of_object_menu: "OBJECT", sensing_keyoptions: "KEY_OPTION", pen_menu_colorParam: "colorParam",
    music_menu_DRUM: "DRUM", music_menu_INSTRUMENT: "INSTRUMENT", note: "NOTE",
};
const VARIABLE_OPS = new Set(["data_setvariableto", "data_changevariableby", "data_showvariable", "data_hidevariable", "data_variable"]);
const MAX_SHORT = 60;
// Khối tròn/lục giác (chỉ nằm trong ô giá trị); khối mũ chỉ đứng đầu chuỗi; khối nắp chỉ đứng cuối chuỗi.
const REPORTERS = new Set([
    "data_variable", "looks_backdropnumbername", "looks_costumenumbername", "looks_size", "motion_direction", "motion_xposition", "motion_yposition", "music_getTempo",
    "sensing_answer", "sensing_coloristouchingcolor", "sensing_current", "sensing_dayssince2000", "sensing_distanceto", "sensing_keypressed", "sensing_loudness",
    "sensing_mousedown", "sensing_mousex", "sensing_mousey", "sensing_of", "sensing_online", "sensing_timer", "sensing_touchingcolor", "sensing_touchingobject",
    "sensing_username", "sound_volume",
]);
const isReporter = (opcode: string) => opcode.startsWith("operator_") || REPORTERS.has(opcode);
const isHat = (opcode: string) => opcode.startsWith("event_when") || opcode === "control_start_as_clone";
const STOP_ENDS = new Set(["all", "this script"]);
// Mỗi nhân vật có đúng một âm thanh "pop" (file WAV dựng sẵn) để khối phát âm thanh kêu thật.
export const STAGE_SOUND = "pop";
const KEY_CHOICES = (SLOTS.event_whenkeypressed?.[0] as { choices: Record<string, string> }).choices;

export const supportedStageOpcode = (opcode: string) => !!SLOTS[opcode] || VARIABLE_OPS.has(opcode);

/** Các ô của một khối Sân khấu Khối như model cần biết (gửi trong dữ liệu prompt): tên tin nhắn/phông nền tự đặt, âm thanh chỉ "pop". */
export function stageInputs(opcode: string): unknown {
    if (VARIABLE_OPS.has(opcode)) return opcode === "data_setvariableto" || opcode === "data_changevariableby" ? "VARIABLE (name), VALUE" : "VARIABLE (name)";
    return (SLOTS[opcode] ?? []).map((slot) => {
        if (slot.name === "BROADCAST_OPTION" || (slot.kind === "value" && slot.shadow === "event_broadcast_menu")) return { name: slot.name, takes: "a short message name; sender and receiver use the same name" };
        if (slot.kind === "field" && slot.name === "BACKDROP") return { name: slot.name, takes: "a short backdrop name" };
        if (slot.kind === "value" && slot.shadow === "sound_sounds_menu") return { name: slot.name, choices: [STAGE_SOUND] };
        if (slot.kind === "value" && slot.shadow === "sensing_keyoptions") return { name: slot.name, choices: KEY_CHOICES };
        return slot;
    });
}

type SbBlock = { opcode: string; next: string | null; parent: string | null; inputs: Record<string, unknown>; fields: Record<string, unknown>; shadow: boolean; topLevel: boolean; x?: number; y?: number; mutation?: Record<string, unknown> };

/** WAV PCM 16-bit mono 22.050 Hz, 0,15 giây tiếng "pop" (sin 660 Hz tắt dần). */
function popWav(): { data: Buffer; rate: number; samples: number } {
    const rate = 22050;
    const samples = Math.round(rate * 0.15);
    const data = Buffer.alloc(44 + samples * 2);
    data.write("RIFF", 0); data.writeUInt32LE(36 + samples * 2, 4); data.write("WAVEfmt ", 8); data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22);
    data.writeUInt32LE(rate, 24); data.writeUInt32LE(rate * 2, 28); data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34); data.write("data", 36); data.writeUInt32LE(samples * 2, 40);
    for (let i = 0; i < samples; i++) data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 660 * i) / rate) * 12000 * (1 - i / samples)), 44 + i * 2);
    return { data, rate, samples };
}

/** project.json của Sân khấu Khối. Ném lỗi (câu tiếng Anh gửi lại model sửa) khi khối/ô/menu không có thật. */
export function compileStage(spec: ProjectSpec): { project: Record<string, unknown>; assets: Map<string, string | Buffer> } {
    if (!spec.sprites.length) throw new Error("the project needs at least one sprite");
    const names = new Set<string>();
    let counter = 0;
    const newId = () => `b${++counter}`;
    const variables = new Map<string, string>();
    const broadcasts = new Map<string, string>();
    const assets = new Map<string, string | Buffer>();
    const extensions = new Set<string>();
    const varId = (name: string) => {
        if (!variables.has(name)) variables.set(name, `v${variables.size + 1}`);
        return variables.get(name)!;
    };
    // Tin nhắn lưu theo tên (VM khớp khối mũ theo tên), id chỉ để nối ô với bảng broadcasts của sân khấu.
    const broadcastId = (name: string) => {
        if (!broadcasts.has(name)) broadcasts.set(name, `m${broadcasts.size + 1}`);
        return broadcasts.get(name)!;
    };
    // Nhân vật: hình tròn 60×60; phông nền: hình chữ nhật 480×360 (cỡ sân khấu), tâm xoay ở giữa.
    const costume = (name: string, hue: number, backdrop = false) => {
        const [w, h] = backdrop ? [480, 360] : [60, 60];
        const shape = backdrop ? `<rect width="480" height="360" fill="hsl(${hue},60%,88%)"/>` : `<circle cx="30" cy="30" r="26" fill="hsl(${hue},70%,55%)" stroke="#333" stroke-width="2"/>`;
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${shape}</svg>`;
        const md5 = createHash("md5").update(svg).digest("hex");
        assets.set(`${md5}.svg`, svg);
        return { name, assetId: md5, md5ext: `${md5}.svg`, dataFormat: "svg", bitmapResolution: 1, rotationCenterX: w / 2, rotationCenterY: h / 2 };
    };
    const wav = popWav();
    const wavMd5 = createHash("md5").update(wav.data).digest("hex");
    const sound = { name: STAGE_SOUND, assetId: wavMd5, md5ext: `${wavMd5}.wav`, dataFormat: "wav", format: "", rate: wav.rate, sampleCount: wav.samples };
    const targets: Record<string, unknown>[] = [];
    const stageBackdrops = new Set<string>(["backdrop1"]);

    const compileTarget = (scripts: DslBlock[][], where: string) => {
        const blocks: Record<string, SbBlock> = {};
        const costumes = new Set<string>(["costume1"]);
        const compile = (block: DslBlock, parent: string | null, at: string, depth: number): string => {
            if (depth > 12) throw new Error(`${at}: blocks nest too deep`);
            const { opcode } = block;
            if (opcode.startsWith("pen_")) extensions.add("pen");
            if (opcode.startsWith("music_")) extensions.add("music");
            const id = newId();
            const out: SbBlock = { opcode, next: null, parent, inputs: {}, fields: {}, shadow: false, topLevel: parent === null };
            blocks[id] = out;
            const given = block.inputs ?? {};
            const text = (value: unknown, name: string) => {
                if (typeof value !== "string" && typeof value !== "number") throw new Error(`${at}: ${opcode}.${name} must be a number or short text`);
                const s = String(value);
                if (s.length > MAX_SHORT) throw new Error(`${at}: ${opcode}.${name} is longer than ${MAX_SHORT} characters`);
                return s;
            };
            if (VARIABLE_OPS.has(opcode)) {
                const name = text(given.VARIABLE, "VARIABLE");
                out.fields.VARIABLE = [name, varId(name)];
                if (opcode === "data_setvariableto" || opcode === "data_changevariableby") {
                    const value = given.VALUE ?? (opcode === "data_setvariableto" ? 0 : 1);
                    const primitive = opcode === "data_setvariableto" ? 10 : 4;
                    out.inputs.VALUE = value && typeof value === "object" && !Array.isArray(value)
                        ? [3, reporterInput(value as DslBlock, id, `${at}.VALUE`, depth + 1), [primitive, ""]]
                        : [1, [primitive, text(value, "VALUE")]];
                }
                const unknown = Object.keys(given).filter((k) => k !== "VARIABLE" && k !== "VALUE");
                if (unknown.length) throw new Error(`${at}: ${opcode} has no input ${unknown.join(", ")}`);
                return id;
            }
            const slots = SLOTS[opcode];
            if (!slots) throw new Error(`${at}: ${opcode} is not a Sân khấu Khối block`);
            const unknown = Object.keys(given).filter((k) => !slots.some((slot) => slot.name === k));
            if (unknown.length) throw new Error(`${at}: ${opcode} has no input ${unknown.join(", ")} (inputs: ${slots.map((s) => s.name).join(", ") || "none"})`);
            for (const slot of slots) {
                const value = given[slot.name];
                if (slot.kind === "statement") {
                    if (value === undefined) continue;
                    if (!Array.isArray(value)) throw new Error(`${at}: ${opcode}.${slot.name} must be a list of blocks`);
                    const first = chain(value, id, `${at}.${slot.name}`, depth + 1);
                    if (first) out.inputs[slot.name] = [2, first];
                } else if (slot.kind === "field" && slot.name === "BROADCAST_OPTION") {
                    const name = value === undefined ? "tin nhắn 1" : text(value, slot.name);
                    out.fields[slot.name] = [name, broadcastId(name)];
                } else if (slot.kind === "field" && slot.name === "BACKDROP") {
                    const name = value === undefined ? "backdrop1" : text(value, slot.name);
                    stageBackdrops.add(name);
                    out.fields[slot.name] = [name, null];
                } else if (slot.kind === "field") {
                    const raw = value === undefined ? slot.default : text(value, slot.name);
                    const choices = Object.keys(slot.choices);
                    const internal = choices.length ? choices.find((c) => c === raw || slot.choices[c] === raw) : raw;
                    if (internal === undefined) throw new Error(`${at}: ${opcode}.${slot.name} "${raw}" is not a menu choice (${choices.slice(0, 12).join(", ")})`);
                    out.fields[slot.name] = [internal, null];
                } else if (slot.shadow === "event_broadcast_menu") {
                    if (value !== undefined && typeof value === "object") throw new Error(`${at}: ${opcode}.${slot.name} takes a message name, not a block`);
                    const name = value === undefined ? "tin nhắn 1" : text(value, slot.name);
                    out.inputs[slot.name] = [1, [11, name, broadcastId(name)]];
                } else if (value && typeof value === "object" && !Array.isArray(value)) {
                    const reporter = reporterInput(value as DslBlock, id, `${at}.${slot.name}`, depth + 1);
                    const shadow = slot.shadow && PRIMITIVE[slot.shadow] !== undefined ? [PRIMITIVE[slot.shadow], slot.default ?? ""] : slot.shadow ? menu(slot.shadow, menuValue(slot.shadow, undefined, slot.default, at), id) : null;
                    out.inputs[slot.name] = shadow ? [3, reporter, shadow] : [2, reporter];
                } else if (Array.isArray(value)) {
                    throw new Error(`${at}: ${opcode}.${slot.name} takes one value or reporter block, not a list`);
                } else if (slot.shadow && PRIMITIVE[slot.shadow] !== undefined) {
                    out.inputs[slot.name] = [1, [PRIMITIVE[slot.shadow], value === undefined ? slot.default ?? "" : text(value, slot.name)]];
                } else if (slot.shadow) {
                    const chosen = menuValue(slot.shadow, value === undefined ? undefined : text(value, slot.name), slot.default, `${at}: ${opcode}.${slot.name}`);
                    if (slot.shadow === "looks_costume") costumes.add(chosen);
                    if (slot.shadow === "looks_backdrops") stageBackdrops.add(chosen);
                    out.inputs[slot.name] = [1, menu(slot.shadow, chosen, id)];
                } else if (value !== undefined) {
                    throw new Error(`${at}: ${opcode}.${slot.name} takes a condition block, not a value`);
                }
            }
            // scratch-blocks đọc hình dạng khối "dừng" từ mutation: "các kịch bản khác" còn nối tiếp được.
            if (opcode === "control_stop") out.mutation = { tagName: "mutation", children: [], hasnext: String(!STOP_ENDS.has(String((out.fields.STOP_OPTION as unknown[])[0]))) };
            return id;
        };
        // Khối giá trị trong ô. Biến lưu dạng mảng [12, tên, id] như scratch-vm lưu, nên Sb3Inspector không đếm nó là khối (giống bài học sinh nộp).
        const reporterInput = (block: DslBlock, parent: string, at: string, depth: number): string | [number, string, string] => {
            if (typeof block.opcode !== "string" || !isReporter(block.opcode)) throw new Error(`${at}: ${block.opcode} is a stack block; a value input takes a number, a short text or a reporter block`);
            if (block.opcode === "data_variable") {
                const unknown = Object.keys(block.inputs ?? {}).filter((k) => k !== "VARIABLE");
                if (unknown.length) throw new Error(`${at}: data_variable has no input ${unknown.join(", ")}`);
                const raw = block.inputs?.VARIABLE;
                if (typeof raw !== "string" && typeof raw !== "number") throw new Error(`${at}: data_variable.VARIABLE must be the variable name`);
                const name = String(raw);
                if (!name.trim() || name.length > MAX_SHORT) throw new Error(`${at}: data_variable.VARIABLE must be a name of 1-${MAX_SHORT} characters`);
                return [12, name, varId(name)];
            }
            return compile(block, parent, at, depth);
        };
        const menuValue = (shadow: string, value: string | undefined, fallback: string | undefined, at: string): string => {
            if (shadow === "sound_sounds_menu") {
                if (value !== undefined && value !== STAGE_SOUND) throw new Error(`${at} "${value}" is not a sound of this sprite (only "${STAGE_SOUND}")`);
                return STAGE_SOUND;
            }
            if (shadow === "sensing_keyoptions") {
                const raw = value ?? fallback ?? "space";
                const key = Object.keys(KEY_CHOICES).find((k) => k === raw || KEY_CHOICES[k] === raw);
                if (key === undefined) throw new Error(`${at} "${raw}" is not a key (${Object.keys(KEY_CHOICES).slice(0, 12).join(", ")})`);
                return key;
            }
            return value ?? fallback ?? "";
        };
        const menu = (shadow: string, value: string, parent: string): string => {
            const id = newId();
            blocks[id] = { opcode: shadow, next: null, parent, inputs: {}, fields: { [MENU_FIELD[shadow] ?? shadow]: [value, null] }, shadow: true, topLevel: false };
            return id;
        };
        const chain = (list: DslBlock[], parent: string | null, at: string, depth: number): string | null => {
            let first: string | null = null;
            let previous: string | null = null;
            for (const [i, block] of list.entries()) {
                const here = `${at}[${i}]`;
                if (typeof block?.opcode !== "string") throw new Error(`${here} is not a block`);
                if (isReporter(block.opcode)) throw new Error(`${here}: ${block.opcode} is a reporter; put it inside a value input, not in a stack`);
                if (isHat(block.opcode) && (i > 0 || parent !== null)) throw new Error(`${here}: ${block.opcode} is a hat block; it can only start a script`);
                const id = compile(block, previous ?? parent, here, depth);
                if (previous) {
                    blocks[previous]!.next = id;
                    blocks[id]!.topLevel = false;
                } else first = id;
                const stop = block.opcode === "control_stop" && blocks[id]!.mutation?.hasnext === "false";
                if (i < list.length - 1 && (block.opcode === "control_forever" || block.opcode === "control_delete_this_clone" || stop)) throw new Error(`${here}: nothing can follow ${block.opcode}; it must be the last block of its stack`);
                previous = id;
            }
            // Chuỗi không có khối mũ không bao giờ chạy (không có khối "gọi" chuỗi khác). Chuỗi chỉ có khối mũ vẫn nhận: bài đầu khoá chỉ dạy khối mũ.
            if (parent === null && list.length && !isHat(list[0]!.opcode)) throw new Error(`${at}: a script must start with a hat block (event_…); a script without one never runs`);
            return first;
        };
        scripts.forEach((script, i) => {
            const first = chain(script, null, `${where} script ${i + 1}`, 0);
            if (first) Object.assign(blocks[first]!, { topLevel: true, x: 40, y: 40 + i * 220 });
        });
        return { blocks, costumes };
    };

    spec.sprites.forEach((sprite, index) => {
        const name = sprite.name.trim();
        if (!name || name.length > 40 || names.has(name) || name === "Stage") throw new Error(`sprite ${index + 1}: names must be unique, 1-40 characters, not "Stage"`);
        names.add(name);
        const { blocks, costumes } = compileTarget(sprite.scripts, `sprite "${name}"`);
        targets.push({
            isStage: false, name, variables: {}, lists: {}, broadcasts: {}, blocks, comments: {}, currentCostume: 0,
            costumes: [...costumes].map((c, i) => costume(c, (index * 67 + i * 40) % 360)), sounds: [sound], volume: 100, layerOrder: index + 1,
            visible: true, x: -150 + index * 100, y: 0, size: 100, direction: 90, draggable: false, rotationStyle: "all around",
        });
    });
    const stage = {
        isStage: true, name: "Stage", variables: Object.fromEntries([...variables].map(([n, id]) => [id, [n, 0]])), lists: {},
        broadcasts: Object.fromEntries([...broadcasts].map(([n, id]) => [id, n])), blocks: {}, comments: {}, currentCostume: 0,
        costumes: [...stageBackdrops].map((b, i) => costume(b, (200 + i * 50) % 360, true)), sounds: [], volume: 100, layerOrder: 0,
        tempo: 60, videoTransparency: 50, videoState: "on", textToSpeechLanguage: null,
    };
    assets.set(sound.md5ext, wav.data);
    return { project: { targets: [stage, ...targets], monitors: [], extensions: [...extensions], meta: { semver: "3.0.0", vm: "0.2.0", agent: "moovpark-ai course-build" } }, assets };
}

/** Zip "stored" (không nén): đủ cho Sb3Inspector (đọc theo luồng, tên mục project.json và <md5>.svg). */
export function zipStored(files: Map<string, Buffer>): Buffer {
    const parts: Buffer[] = [];
    const central: Buffer[] = [];
    let offset = 0;
    for (const [name, data] of files) {
        const nameBytes = Buffer.from(name, "utf8");
        const crc = crc32(data);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(0, 8);
        local.writeUInt32LE(0, 10); local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22);
        local.writeUInt16LE(nameBytes.length, 26); local.writeUInt16LE(0, 28);
        const entry = Buffer.alloc(46);
        entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(20, 6); entry.writeUInt16LE(0x0800, 8); entry.writeUInt16LE(0, 10);
        entry.writeUInt32LE(0, 12); entry.writeUInt32LE(crc, 16); entry.writeUInt32LE(data.length, 20); entry.writeUInt32LE(data.length, 24);
        entry.writeUInt16LE(nameBytes.length, 28); entry.writeUInt32LE(offset, 42);
        parts.push(local, nameBytes, data);
        central.push(entry, nameBytes);
        offset += 30 + nameBytes.length + data.length;
    }
    const size = central.reduce((n, b) => n + b.length, 0);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.size, 8); end.writeUInt16LE(files.size, 10); end.writeUInt32LE(size, 12); end.writeUInt32LE(offset, 16);
    return Buffer.concat([...parts, ...central, end]);
}

export function sb3(spec: ProjectSpec): Buffer {
    const { project, assets } = compileStage(spec);
    return zipStored(new Map([["project.json", Buffer.from(JSON.stringify(project))], ...[...assets].map(([n, s]) => [n, Buffer.from(s)] as [string, Buffer])]));
}

/** Bản chép Sb3Inspector.facts: tên sprite (không gồm sân khấu), số lần dùng từng opcode, số khối = mọi object trong blocks (kể cả khối menu bóng). */
export function stageFacts(project: Record<string, unknown>): Facts {
    const sprites: string[] = [];
    const opcodes: Record<string, number> = {};
    let blocks = 0;
    for (const target of (project.targets as Record<string, unknown>[]) ?? []) {
        if (!target.isStage) sprites.push(String(target.name));
        for (const block of Object.values((target.blocks as Record<string, unknown>) ?? {})) {
            if (!block || typeof block !== "object" || Array.isArray(block)) continue;
            const opcode = String((block as { opcode?: unknown }).opcode ?? "");
            opcodes[opcode] = (opcodes[opcode] ?? 0) + 1;
            blocks++;
        }
    }
    return { sprites, opcodes, blocks };
}

// ActivityScorer.spriteKey: bỏ dấu, chữ thường, chỉ giữ chữ và số.
const spriteKey = (name: string) => name.trim().toLowerCase().replace(/đ/gu, "d").normalize("NFD").replace(/[^\p{L}\p{N}]|\p{M}/gu, "");

/** Bản chép ActivityScorer.scoreStage. */
export function scoreStage(rubric: { requiredSprites?: string[]; minSprites?: number; requiredOpcodes: string[]; requiredEvents: string[]; minBlocks: number }, facts: Facts): Score {
    const checks: Check[] = [];
    const sprites = new Set(facts.sprites.map(spriteKey));
    for (const sprite of rubric.requiredSprites ?? []) checks.push({ kind: "SPRITE", name: sprite, ok: sprites.has(spriteKey(sprite)) });
    if ((rubric.minSprites ?? 0) > 0) checks.push({ kind: "SPRITES", name: String(rubric.minSprites), ok: facts.sprites.length >= rubric.minSprites! });
    for (const opcode of rubric.requiredOpcodes) checks.push({ kind: "BLOCK", name: opcode, ok: (facts.opcodes[opcode] ?? 0) > 0 });
    for (const event of rubric.requiredEvents) checks.push({ kind: "EVENT", name: event, ok: (facts.opcodes[event] ?? 0) > 0 });
    if (rubric.minBlocks > 0) checks.push({ kind: "MIN_BLOCKS", name: String(rubric.minBlocks), ok: facts.blocks >= rubric.minBlocks });
    return { score: checks.length ? checks.filter((c) => c.ok).length / checks.length : 1, checks };
}

// ── Sân khấu Bé (ScratchJr): moov-jr v1 = {"v":1,"project":{pages,currentPage,<trang>:{sprites,<tên>:{name,md5,scripts}}}} ──

// Tham số từng khối theo BlockSpecs.js của ScratchJr (commit ghim ff15b0f của moov-app tools/jr-build): kiểu, giá trị mặc định, khoảng số.
type JrArg = { kind: "none" } | { kind: "number"; value: number; min: number; max: number } | { kind: "speed" | "colour" | "sound" | "text" | "page"; value: number | string };
const num = (value: number, min: number, max: number): JrArg => ({ kind: "number", value, min, max });
const NONE: JrArg = { kind: "none" };
const JR_ARGS: Record<string, JrArg> = {
    onflag: NONE, onclick: NONE, ontouch: NONE, onmessage: { kind: "colour", value: "Orange" }, message: { kind: "colour", value: "Orange" },
    forward: num(1, -20, 20), back: num(1, -20, 20), up: num(1, -15, 15), down: num(1, -15, 15), right: num(1, -12, 12), left: num(1, -12, 12), hop: num(2, -15, 15), home: NONE,
    wait: num(10, 0, 50), setspeed: { kind: "speed", value: 1 }, stopmine: NONE, repeat: num(4, 0, 24),
    say: { kind: "text", value: "chào" }, show: NONE, hide: NONE, grow: num(2, -10, 10), shrink: num(2, -10, 10), same: NONE,
    playsnd: { kind: "sound", value: "moov-pop.wav" }, endstack: NONE, forever: NONE, gotopage: { kind: "page", value: 2 },
};
const JR_HATS = new Set(["onflag", "onclick", "ontouch", "onmessage"]);
const JR_ENDS = new Set(["endstack", "forever", "gotopage"]);
const JR_COLOURS = ["Orange", "Red", "Yellow", "Green", "Blue", "Purple"];
// Khoá của trang trong file ScratchJr: tên nhân vật trùng thì đè mất phần của trang (JrInspector.RESERVED).
const JR_RESERVED = new Set(["pages", "currentPage", "sprites", "num", "bkg", "md5", "layers", "lastSprite", "textstartat"]);
const JR_MAX_TEXT = 200;
// Tên thư viện của trình soạn Sân khấu Bé (moov-app tools/jr-build/art: "<id>.svg", âm thanh "<id>.wav"). Mèo: hình 140×140, âm thanh = moov-pop + 2 âm của mèo.
export const JR_CHARACTER = "moov-cat.svg";
export const JR_SOUNDS = ["moov-pop.wav", "moov-ding.wav", "moov-boing.wav"];

/** Ô tham số của một khối Sân khấu Bé như model cần biết (gửi trong dữ liệu prompt). */
export function jrInputs(opcode: string): string {
    const arg = JR_ARGS[opcode];
    if (!arg) return "not available";
    const extra = opcode === "repeat" ? ", SUBSTACK (list of blocks)" : "";
    if (arg.kind === "none") return "no input";
    if (arg.kind === "number") return `VALUE: whole number ${arg.min}..${arg.max}${extra}`;
    if (arg.kind === "speed") return "VALUE: 0 (slow), 1 (medium) or 2 (fast)";
    if (arg.kind === "colour") return `VALUE: one of ${JR_COLOURS.join(", ")}`;
    if (arg.kind === "sound") return `VALUE: one of ${JR_SOUNDS.join(", ")}`;
    if (arg.kind === "page") return "VALUE: page number";
    return `VALUE: short text (at most ${JR_MAX_TEXT} characters)`;
}

export function compileJr(spec: ProjectSpec): Record<string, unknown> {
    if (!spec.sprites.length) throw new Error("the project needs at least one character");
    if (spec.sprites.length > 8) throw new Error("a page holds at most 8 characters");
    const pages = Math.max(1, Math.min(8, spec.pages ?? 1));
    const page: Record<string, unknown> = { textstartat: 36, sprites: [] as string[], num: 1, lastSprite: spec.sprites[0]?.name.trim() ?? null };
    const names = new Set<string>();
    const argOf = (block: DslBlock, at: string): number | string => {
        const spec = JR_ARGS[block.opcode]!;
        const given = block.inputs?.VALUE;
        // File ScratchJr thật lưu khối không tham số là chuỗi "null" (mẫu Star của moov-app).
        if (spec.kind === "none") return "null";
        if (given !== undefined && typeof given !== "string" && typeof given !== "number") throw new Error(`${at}: ${block.opcode}.VALUE must be a number or short text`);
        if (spec.kind === "text") {
            const text = given === undefined ? String(spec.value) : String(given);
            if (!text.trim() || text.length > JR_MAX_TEXT) throw new Error(`${at}: ${block.opcode}.VALUE must be 1-${JR_MAX_TEXT} characters`);
            return text;
        }
        if (spec.kind === "colour") {
            const colour = JR_COLOURS.find((c) => c.toLowerCase() === String(given ?? spec.value).trim().toLowerCase());
            if (!colour) throw new Error(`${at}: ${block.opcode}.VALUE "${String(given)}" is not a message colour (${JR_COLOURS.join(", ")})`);
            return colour;
        }
        if (spec.kind === "sound") {
            const sound = String(given ?? spec.value);
            if (!JR_SOUNDS.includes(sound)) throw new Error(`${at}: ${block.opcode}.VALUE "${sound}" is not a sound of this character (${JR_SOUNDS.join(", ")})`);
            return sound;
        }
        const value = given === undefined ? Number(spec.value) : typeof given === "number" ? given : Number(given.trim());
        const [min, max] = spec.kind === "number" ? [spec.min, spec.max] : spec.kind === "speed" ? [0, 2] : [1, pages];
        if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${at}: ${block.opcode}.VALUE must be a whole number from ${min} to ${max}`);
        return value;
    };
    const strip = (list: DslBlock[], at: string, depth: number): unknown[] => {
        const out = list.map((block, i) => jrBlock(block, i, list.length, at, depth));
        // Dải không có khối bắt đầu không bao giờ chạy (bài 8 dựng thật 20/12: [cờ xanh, lặp mãi] và [nhảy, đi] tách rời vẫn đạt rubric).
        if (depth === 0 && list.length && !JR_HATS.has(list[0]!.opcode)) throw new Error(`${at}: a script must begin with a start block (${[...JR_HATS].join(", ")}); a script without one never runs. Put the action blocks in the same script as their start block`);
        return out;
    };
    const jrBlock = (block: DslBlock, i: number, length: number, at: string, depth: number): unknown[] => {
        const here = `${at}[${i}]`;
        if (typeof block?.opcode !== "string") throw new Error(`${here} is not a block`);
        if (block.opcode === "playusersnd") throw new Error(`${here}: recording is off in Sân khấu Bé; use playsnd`);
        if (!(block.opcode in JR_ARGS)) throw new Error(`${here}: ${block.opcode} is not a Sân khấu Bé block`);
        if (JR_HATS.has(block.opcode) && (i > 0 || depth > 0)) throw new Error(`${here}: ${block.opcode} is a start block; it can only begin a script`);
        if (JR_ENDS.has(block.opcode) && (i < length - 1 || depth > 0)) throw new Error(`${here}: ${block.opcode} is an end block; it can only be the last block of a script, never inside repeat`);
        const unknown = Object.keys(block.inputs ?? {}).filter((k) => k !== "VALUE" && !(k === "SUBSTACK" && block.opcode === "repeat"));
        if (unknown.length) throw new Error(`${here}: ${block.opcode} has no input ${unknown.join(", ")}`);
        const out: unknown[] = [block.opcode, argOf(block, here), 40 + i * 70, 40];
        if (block.opcode === "repeat") {
            if (depth >= 3) throw new Error(`${here}: repeat blocks nest at most 3 deep`);
            const body = block.inputs?.SUBSTACK;
            if (!Array.isArray(body) || !body.length) throw new Error(`${here}: repeat needs blocks inside (SUBSTACK)`);
            out.push(strip(body, `${here}.SUBSTACK`, depth + 1));
        }
        return out;
    };
    for (const [index, sprite] of spec.sprites.entries()) {
        const name = sprite.name.trim();
        if (!name || name.length > 40 || names.has(name) || JR_RESERVED.has(name)) throw new Error(`character ${index + 1}: names must be unique, 1-40 characters, and not one of ${[...JR_RESERVED].join(", ")}`);
        names.add(name);
        (page.sprites as string[]).push(name);
        // Thuộc tính theo mẫu dự án của moov-app (tools/jr-build/test/run-check.cjs): mèo 140×140, tâm 70,70.
        const x = 60 + index * 80;
        page[name] = {
            shown: true, type: "sprite", md5: JR_CHARACTER, id: name, name, flip: false, angle: 0, scale: 0.5, speed: 2, defaultScale: 0.5, sounds: JR_SOUNDS,
            xcoor: x, ycoor: 200, cx: 70, cy: 70, w: 140, h: 140, homex: x, homey: 200, homescale: 0.5, homeshown: true, homeflip: false,
            scripts: sprite.scripts.map((script, i) => strip(script, `character "${name}" script ${i + 1}`, 0)),
        };
    }
    page.layers = [...(page.sprites as string[])];
    const project: Record<string, unknown> = { pages: Array.from({ length: pages }, (_, i) => `page ${i + 1}`), currentPage: "page 1", "page 1": page };
    for (let i = 2; i <= pages; i++) project[`page ${i}`] = { textstartat: 36, sprites: [], num: i, layers: [] };
    return { v: 1, project };
}

/** Bản chép JrInspector: số trang, nhân vật ở trang đông nhất, đếm từng opcode và mọi khối (kể cả thân vòng lặp). */
export function jrFacts(file: Record<string, unknown>): Facts {
    const project = file.project as Record<string, unknown>;
    const pages = (project.pages as string[]) ?? [];
    const opcodes: Record<string, number> = {};
    let blocks = 0;
    let sprites: string[] = [];
    const walk = (strip: unknown) => {
        for (const block of Array.isArray(strip) ? strip : []) {
            if (!Array.isArray(block)) continue;
            opcodes[String(block[0])] = (opcodes[String(block[0])] ?? 0) + 1;
            blocks++;
            if (block[0] === "repeat" && Array.isArray(block[4])) walk(block[4]);
        }
    };
    for (const name of pages) {
        const page = project[name] as Record<string, unknown>;
        const onPage: string[] = [];
        for (const spriteName of (page.sprites as string[]) ?? []) {
            const sprite = page[spriteName] as Record<string, unknown>;
            for (const strip of (sprite.scripts as unknown[]) ?? []) walk(strip);
            if (sprite.type !== "text") onPage.push(String(sprite.name ?? sprite.md5));
        }
        if (onPage.length > sprites.length) sprites = onPage;
    }
    return { pages: pages.length, sprites, opcodes, blocks };
}

/** Bản chép ActivityScorer.scoreJr. */
export function scoreJr(rubric: { requiredOpcodes: string[]; minSprites: number; minPages: number; minBlocks: number }, facts: Facts): Score {
    const checks: Check[] = [];
    if (rubric.minSprites > 0) checks.push({ kind: "SPRITES", name: String(rubric.minSprites), ok: facts.sprites.length >= rubric.minSprites });
    if (rubric.minPages > 0) checks.push({ kind: "PAGES", name: String(rubric.minPages), ok: (facts.pages ?? 0) >= rubric.minPages });
    for (const opcode of rubric.requiredOpcodes) checks.push({ kind: "BLOCK", name: opcode, ok: (facts.opcodes[opcode] ?? 0) > 0 });
    if (rubric.minBlocks > 0) checks.push({ kind: "MIN_BLOCKS", name: String(rubric.minBlocks), ok: facts.blocks >= rubric.minBlocks });
    return { score: checks.length ? checks.filter((c) => c.ok).length / checks.length : 1, checks };
}
