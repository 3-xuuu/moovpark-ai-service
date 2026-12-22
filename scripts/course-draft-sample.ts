/**
 * Bộ chuyển 2 khoá mẫu của BE sang bản nháp T1 để moov-app nhập qua `from-ai` (T1 mục 6, BE TONG-HOP 21/12):
 *   - Scratch 3 (`--tool scratch3`, mặc định): gói `moov-app-viet-lai-giao-trinh-2026-12-15` (`import/`, `anh/`, bản sao lưu prod);
 *   - ScratchJr (`--tool jr`): gói `goi-BE-gui-AI-2026-12-21` (`import-jr/`, `BUOC1-scratchjr.md`) + thư mục ảnh `anh-jr` giải nén từ `anh-jr-2026-12-21.zip` (`--anh`).
 * Làm đúng như script nhập của BE `nhap/khoa.py` (cmd_build + build5), khác ở chỗ ra JSON bản nháp + file media thay vì gọi API Studio:
 *   - ảnh `"frame": "<id>"` → `mediaId: "frame:<id>"` + một mục `media[]` (PNG gốc của BE);
 *   - dự án mẫu: Scratch 3 theo MÃ BÀI (`anh/starters/<B01>.sb3`; trường `starter` trong import là số bài cũ nên khoa.py không tìm thấy file nào),
 *     ScratchJr theo trường `starter` (`anh-jr/starters/<M2>.moov-jr.json`);
 *   - FILL_BLANK/MATCH/ORDER có hình (`frames` hoặc `images`) hay câu dẫn (`instruction`) → một thẻ CONTENT đứng trước (khoa.py bỏ sót `images`, `instruction`);
 *     câu thi không có thẻ đứng trước (đề bốc từng câu): hình vào `prompt` của câu (khoa.py bỏ mất hình), trừ ảnh lộ đáp án (`EXAM_FRAME_GIVES_ANSWER`);
 *   - trường không có chỗ trong Activity (code, spare, flags, tests, teachesAt, frames…) → `meta` (không phát cho học sinh), ghi chú dự án mẫu → `teacherNote`.
 * Scratch 3: chương 5 chép câu từ ngân hàng 4 đề chặng vào chính bài thi (như khoa.py), dự án tốt nghiệp lấy từ bản sao lưu prod.
 * ScratchJr: mỗi đề (`EX-*`) đã có ngân hàng câu + luật bốc riêng (`drawRules`), dự án tốt nghiệp là `CAP.json`.
 *
 *   npx tsx scripts/course-draft-sample.ts <gói BE> --center <uuid> --out <thư mục> [--tool scratch3|jr] [--anh <ảnh Jr>]
 *       [--dsl <canon>] [--strings <thư mục strings.vi/en.json>] [--rendered <ảnh block-render>] [--subject CODING|GENERAL]
 * Scratch 3 cần `--rendered` có `vi/kq/14.1.png`, `vi/kq/TH3.1.png` (ảnh kết quả BE sửa chữ, lần 5 mục 2.6), không thì dừng báo thiếu.
 * Scratch 3 + `--dsl` + `--strings`: mỗi ảnh khối mang DSL và chữ của ngôn ngữ đó trong `source`; thêm `--rendered` thì ảnh khối và ảnh kết quả có chữ
 * có thêm mục `locale: "en"` cùng id (PNG dựng trên máy, T8). Ảnh kết quả không có chữ (SVG không có <text>) để `locale: null`.
 * Ra `<out>/draft.json` (chưa có draftId: server đặt khi lưu) và `<out>/media/<sha256>`. Gửi lên bằng scripts/course-draft-upload.ts.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const args = process.argv.slice(2);
const opt = (name: string) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : undefined;
};
const ROOT = args[0];
const CENTER = opt("center");
const JR = opt("tool") === "jr";
// BE `CourseSubjects`: môn CODING không nhận MATCH/NUMERIC khi nhập khoá (2 khoá mẫu có 29 + 36 câu như vậy) — chờ BE chốt, tạm cho chọn GENERAL.
const SUBJECT = opt("subject") ?? "CODING";
const OUT = opt("out");
const ANH = JR ? opt("anh") : ROOT && path.join(ROOT, "anh");
if (!ROOT || !CENTER || !OUT || !ANH) {
    console.error("Dùng: course-draft-sample.ts <gói BE> --center <uuid> --out <thư mục> [--tool scratch3|jr] [--anh <ảnh Jr>] [--dsl <canon>] [--strings <dir>] [--rendered <dir>] [--subject CODING|GENERAL]");
    process.exit(2);
}
const IMP = path.join(ROOT, JR ? "import-jr" : "import");
const load = (name: string): Json => JSON.parse(readFileSync(path.join(IMP, `${name}.json`), "utf8"));

const CHANG: [string, string[], string, string][] = JR
    ? [
        // Tên chặng theo tiêu đề BUOC2-scratchjr-chang1..4.md; 6 bài mỗi chặng (BUOC1-scratchjr mục b).
        ["Chặng 1: Nhân vật biết đi", ["J01", "J02", "J03", "J04", "J05", "J06"], "TH-chang1", "EX-chang1"],
        ["Chặng 2: Nhân vật biểu diễn", ["J07", "J08", "J09", "J10", "J11", "J12"], "TH-chang2", "EX-chang2"],
        ["Chặng 3: Sự kiện và kể chuyện", ["J13", "J14", "J15", "J16", "J17", "J18"], "TH-chang3", "EX-chang3"],
        ["Chặng 4: Vòng lặp và dự án lớn", ["J19", "J20", "J21", "J22", "J23", "J24"], "TH-chang4", "EX-chang4"],
    ]
    : [
        ["Chặng 1: Nhân vật, tọa độ và hình ảnh", ["B01", "B02", "B03", "B04", "B05"], "TH-chang1", "EX-chang1"],
        ["Chặng 2: Chuyển động, bàn phím và bút vẽ", ["B06", "B07", "B08", "B09", "B10"], "TH-chang2", "EX-chang2"],
        ["Chặng 3: Điều kiện, cảm biến và biến số", ["B11", "B12", "B13", "B14", "B15"], "TH-chang3", "EX-chang3"],
        ["Chặng 4: Tin nhắn, bản sao và game hoàn chỉnh", ["B16", "B17", "B18", "B19", "B20"], "TH-chang4", "EX-chang4"],
    ];
/** Loại có gợi ý AI ở moov-app (`ActivityType.hintable()`). */
const HINTABLE = new Set(["MCQ", "FILL_BLANK", "NUMERIC", "MATCH", "ORDER", "PASSAGE", "DIALOGUE", "APP_BUILDER", "BLOCK_STAGE", "BLOCK_JR"]);
const PROJECT_TYPES = new Set(["BLOCK_STAGE", "BLOCK_JR"]);
/** Ảnh câu thi lộ đáp án (đã xem từng ảnh): khoanh sẵn đáp số (CC.03 số 20, KT3.11 đủ 4 trang) hay đánh số 1–4 đúng thứ tự cần xếp (CC.32, KT3.9). Câu thi bỏ ảnh, chữ của câu vẫn đủ để làm. */
const EXAM_FRAME_GIVES_ANSWER = new Set(["CC.03", "CC.32", "KT3.9", "KT3.11"]);
/** Cờ `hasText` BE sửa (lần 5, 22/12, mục 2.3 và 2.7): `frames.json` của Sân khấu Bé đánh dấu sai; ảnh Scratch 3 có chữ không đổi theo ngôn ngữ dùng chung mọi ngôn ngữ. */
const JR_TEXT = new Set(["1.4", "3.5", "4.3", "13.9", "13.11", "13.13", "13.14", "13.15", "16.2", "16.7", "16.10", "16.15", "17.4", "17.6", "17.8", "17.10", "17.13", "17.14",
    "18.4", "18.6", "18.7", "18.8", "18.9", "18.11", "18.12", "23.2", "24.15", "KT3.2", "KT3.8", "KT3.12", "KT3.13"]);
const NO_TEXT = new Set(JR ? ["7.1", "11.6", "13.5", "14.6", "24.2", "12.1"] : ["CP1.1", "3.1", "3.11", "1.15"]);
/** Câu tiếng Việt trong ảnh kết quả BE sửa cho khớp khối (lần 5, mục 2.6): bản vi dựng lại từ gen_kq.py đã thay câu (ảnh ở `--rendered`/vi/kq). */
const KQ_VI_FIX: Record<string, string> = { "Chào, Lan!": "Xin chào, Lan!", "Trụ được: 12": "Trụ được 12" };
const RULE_KEYS = ["passScore", "maxAttempts", "waitHours", "minLessonsDone", "requiresMock", "passMode", "passCount", "shuffleQuestions", "shuffleOptions", "showAnswers", "scoreCounts"];
const ACTIVITY_KEYS = new Set(["type", "title", "points", "section", "hintEnabled", "content"]);

// ── media ───────────────────────────────────────────────────────────────
const frames: Record<string, Json> = JSON.parse(readFileSync(path.join(JR ? IMP : ANH, "frames.json"), "utf8"));
const pngDirs = (JR ? ["png/ch1", "png/ch2", "png/ch3", "png/ch4", "png/ex"] : ["png-1", "png-2", "png-3", "png-4", "png-kq", "ui", "tpng"]).map((d) => path.join(ANH, d));
const dslDir = opt("dsl");
const dsl = new Map<string, Json>();
/** Tên PNG block-render ghi ra cho từng ảnh (`<chương>-<id>.png`, cùng tên file DSL). */
const dslPng = new Map<string, string>();
if (dslDir) for (const f of readdirSync(dslDir)) {
    const id = f.replace(/^\d+-/, "").replace(/\.json$/, "");
    dsl.set(id, JSON.parse(readFileSync(path.join(dslDir, f), "utf8")));
    dslPng.set(id, f.replace(/\.json$/, ".png"));
}
// Chữ người dùng gõ trong ảnh khối theo ngôn ngữ (T8); BE 22/12: lưu trong `source` của từng ảnh, không để ở cấp bản nháp.
const stringsDir = opt("strings");
const strings: Record<string, Record<string, string>> = stringsDir
    ? Object.fromEntries(["vi", "en"].filter((l) => existsSync(path.join(stringsDir, `strings.${l}.json`))).map((l) => [l, JSON.parse(readFileSync(path.join(stringsDir, `strings.${l}.json`), "utf8"))]))
    : {};
// Ảnh dựng trên máy, bản en thành mục media thứ hai cùng id: ảnh khối `<thư mục>/en/<chương>-<id>.png` (block-render, `render/check.mjs`),
// ảnh kết quả `<thư mục>/en/kq/<id>.png` (gen_kq.py của BE thay chữ theo `kq-strings.en.json`, `render/kq-en.py` + `render/svg2png.mjs`).
const renderedDir = opt("rendered");
const rendered = (locale: string, id: string) => {
    const f = renderedDir ? path.join(renderedDir, locale, dslPng.get(id) ?? path.join("kq", `${id}.png`)) : null;
    return f && existsSync(f) ? f : null;
};
/** SVG ảnh kết quả Scratch 3 (`anh/ket-qua/<id>.svg`, BE vẽ bằng gen_kq.py, PNG ở `png-kq/`); null nếu không phải ảnh kết quả. */
const kqSvg = (id: string): string | null => {
    const f = path.join(ANH, "ket-qua", `${id}.svg`);
    return !JR && existsSync(f) ? readFileSync(f, "utf8") : null;
};
const kqStrings: Record<string, string> = stringsDir && existsSync(path.join(stringsDir, "kq-strings.en.json"))
    ? JSON.parse(readFileSync(path.join(stringsDir, "kq-strings.en.json"), "utf8"))
    : {};
/** Bản vi lấy ảnh dựng trên máy thay PNG của BE: 15.9 (BE 21/12, PNG cũ bị cắt mất khối cuối); 12.13 (PNG BE sửa tay che dấu ">", DSL đã bỏ chú thích cho khớp: bản vi/en cùng nội dung, `source` dựng lại ra đúng ảnh). */
const RENDERED_VI = new Set(["15.9", "12.13"]);
const media = new Map<string, Json>();
const mediaEn = new Map<string, Json>();
const missing = new Set<string>();
const missingEn = new Set<string>();
mkdirSync(path.join(OUT, "media"), { recursive: true });

function addFile(file: string): { sha256: string; bytes: number } {
    const buf = readFileSync(file);
    const sha256 = createHash("sha256").update(buf).digest("hex");
    writeFileSync(path.join(OUT!, "media", sha256), buf);
    return { sha256, bytes: buf.length };
}

/** Bản en trùng byte một mục đã có (11.6 của BE): không khai thêm mục (MEDIA_SHA_CONFLICT). */
function sameBytesAs(file: string): boolean {
    const sha = createHash("sha256").update(readFileSync(file)).digest("hex");
    return [...media.values(), ...mediaEn.values()].some((m) => m.sha256 === sha);
}

/** BE từ chối hai media cùng sha256 mà khác mô tả (MEDIA_SHA_CONFLICT): file trùng byte dùng chung mục đã có. */
function aliasSameBytes(id: string, file: string): boolean {
    const sha = createHash("sha256").update(readFileSync(file)).digest("hex");
    const same = [...media.values()].find((m) => m.sha256 === sha);
    if (same) media.set(id, same);
    return !!same;
}

/** Nguồn dựng lại ảnh (BE lưu nguyên vào `media_assets.render_spec`): DSL khối Scratch 3 (T8), spec Sân khấu Bé của BE, còn lại là file BE dựng sẵn. */
function imageSource(id: string, file: string, locale = "vi"): Json {
    const rel = path.relative(JR ? ANH! : ROOT!, file);
    if (JR) {
        const dir = path.join(ANH!, "specs", path.basename(path.dirname(file)));
        const name = `${id}${locale === "en" ? "-en" : ""}.json`;
        const spec = path.join(dir, name);
        // Bước ghép sau khi chụp (`_compose/`, vd 1.4 bản en đè chữ "MOVE RIGHT"): spec cảnh giống bản vi, chữ en nằm ở bước này (review 22/12).
        const composeFile = path.join(dir, "_compose", name);
        const compose = existsSync(composeFile) ? { compose: JSON.parse(readFileSync(composeFile, "utf8")) } : {};
        return existsSync(spec) ? { type: "jr_spec", tool: "scratchjr", frame: id, spec: JSON.parse(readFileSync(spec, "utf8")), ...compose, file: rel } : { type: "source_file", frame: id, file: rel };
    }
    // Ảnh dựng trên máy không nằm trong gói BE: không ghi đường dẫn.
    const inPack = rel.startsWith("..") ? {} : { file: rel };
    const spec = dsl.get(id);
    const viFix = locale === "vi" && !spec ? Object.entries(KQ_VI_FIX).filter(([old]) => kqSvg(id)?.includes(`>${old}</text>`)) : [];
    if (viFix.length) return { type: "svg_script", frame: id, file: path.relative(ROOT!, path.join(ANH!, "gen_kq.py")), strings: { vi: Object.fromEntries(viFix) } };
    const svg = locale === "en" && !spec ? kqSvg(id) : null;
    if (svg) {
        const used = Object.entries(kqStrings).filter(([vi]) => svg.includes(`>${vi}</text>`));
        if (!used.length) throw new Error(`kq-strings.en.json không có chữ nào của ảnh kết quả ${id}`);
        // Dựng lại: chạy gen_kq.py với các câu thay theo `strings.en` (bong bóng giãn theo câu), lấy ket-qua/<frame>.svg.
        return { type: "svg_script", frame: id, file: path.relative(ROOT!, path.join(ANH!, "gen_kq.py")), strings: { en: Object.fromEntries(used) } };
    }
    if (!spec) return { type: "source_file", frame: id, ...inPack };
    const keys = [...new Set([...JSON.stringify(spec).matchAll(/\$t\(([^()\s]+)\)/g)].map((m) => m[1]!))];
    const table = strings[locale];
    if (table && keys.some((k) => table[k] === undefined)) throw new Error(`strings.${locale}.json thiếu chữ cho ảnh ${id}`);
    return {
        type: "blocks_dsl", tool: "scratch3", frame: id, dsl: spec, ...(table ? { strings: { [locale]: Object.fromEntries(keys.map((k) => [k, table[k]])) } } : {}), ...inPack,
    };
}

/** `frame:<id>` cho ảnh của BE, đăng ký media lần đầu gặp; null nếu không có file PNG. */
function frameRef(id: string, alt: string | null): string | null {
    if (!media.has(id)) {
        const file = pngDirs.map((d) => path.join(d, `${id}.png`)).find(existsSync);
        if (!file) {
            missing.add(id);
            return null;
        }
        if (aliasSameBytes(id, file)) return `frame:${media.get(id)!.id}`;
        const caption = frames[id]?.caption as string | undefined;
        // ScratchJr: frames.json có `hasText`. Scratch 3: frames.json không ghi → coi là có chữ tiếng Việt (an toàn), trừ ảnh kết quả mà SVG không có thẻ <text>.
        const svg = kqSvg(id);
        const hasText = !NO_TEXT.has(id) && (JR ? !!frames[id]?.hasText || JR_TEXT.has(id) : !(svg && !svg.includes("<text")));
        const fixed = !!svg && Object.keys(KQ_VI_FIX).some((old) => svg.includes(`>${old}</text>`));
        if (fixed && !rendered("vi", id)) throw new Error(`thiếu ảnh vi dựng lại cho ${id} (--rendered <dir>/vi/kq/${id}.png)`);
        const vi = ((RENDERED_VI.has(id) || fixed) && rendered("vi", id)) || file;
        media.set(id, { id, kind: "IMAGE", locale: hasText ? "vi" : null, alt: (alt || caption || "Hình minh hoạ").slice(0, 200), hasText, ...addFile(vi), contentType: "image/png", source: imageSource(id, vi) });
        // shortcut: alt bản en là chữ chung (chưa dịch chú thích ảnh); bản dịch bài (activity_texts) mang alt riêng của khối IMAGE.
        // Sân khấu Bé: bản en BE dựng sẵn cạnh bản vi (`<id>-en.png`, lần 5 mục 2.3); Scratch 3: ảnh dựng trên máy.
        const jrEn = path.join(path.dirname(file), `${id}-en.png`);
        const en = hasText && (JR ? existsSync(jrEn) && jrEn : rendered("en", id));
        if (JR && hasText && !en) missingEn.add(id);
        if (en && !sameBytesAs(en)) {
            mediaEn.set(id, { id, kind: "IMAGE", locale: "en", alt: JR ? "ScratchJr picture" : dsl.has(id) ? "Scratch blocks" : "Result on the stage", hasText: true, ...addFile(en), contentType: "image/png", source: imageSource(id, en, "en") });
        }
    }
    return `frame:${media.get(id)!.id}`;
}

/** Dự án mẫu: `<anh>/starters/<name>.sb3` (Scratch 3) hay `<anh-jr>/starters/<name>.moov-jr.json` (Sân khấu Bé). */
function starterRef(name: string): string | null {
    const id = `starter-${name}`;
    const file = path.join(ANH!, "starters", JR ? `${name}.moov-jr.json` : `${name}.sb3`);
    if (!existsSync(file)) return null;
    if (!media.has(id) && !aliasSameBytes(id, file)) {
        const kind = JR ? { kind: "JR_PROJECT", contentType: "application/json" } : { kind: "PROJECT", contentType: "application/x.scratch.sb3" };
        media.set(id, { id, kind: kind.kind, locale: null, alt: null, hasText: false, ...addFile(file), contentType: kind.contentType, source: { type: "source_file", file: path.relative(JR ? ANH! : ROOT!, file) } });
    }
    return `frame:${media.get(id)!.id}`;
}

// ── nội dung ────────────────────────────────────────────────────────────
const blocks = (list: Json[]): Json[] =>
    list.flatMap((b) => {
        if (b.type !== "IMAGE" || !("frame" in b)) return [b];
        const ref = frameRef(String(b.frame), b.alt ?? null);
        return ref ? [{ type: "IMAGE", mediaId: ref, alt: String(b.alt ?? "").slice(0, 200) }] : [];
    });

function content(a: Json, starter: string | null): Json {
    const c: Json = structuredClone(a.content);
    for (const key of ["blocks", "prompt"]) if (Array.isArray(c[key])) c[key] = blocks(c[key]);
    if (PROJECT_TYPES.has(a.type) && starter) c.starterMediaId = starter;
    return c;
}

/** Trường không có chỗ trong Activity → meta (giáo viên xem, học sinh không thấy). */
function meta(a: Json): Json | undefined {
    const extra = Object.fromEntries(Object.entries(a).filter(([k]) => !ACTIVITY_KEYS.has(k) && k !== "tag"));
    return Object.keys(extra).length ? extra : undefined;
}

function activity(a: Json, opts: { starter?: string | null; exam?: boolean; section?: string; tag?: string } = {}): Json {
    const c = content(a, opts.starter ?? null);
    // Đề bốc từng câu nên không có thẻ hình đứng trước: hình của câu FILL_BLANK/MATCH/ORDER vào `prompt` của chính câu (≤ 10 khối).
    // Câu dẫn (`instruction`) của câu thi trùng tiêu đề, màn thi đã hiện tiêu đề.
    if (opts.exam && !c.prompt) {
        const shown = (f: Json | string) => !EXAM_FRAME_GIVES_ANSWER.has(String(typeof f === "string" ? f : f.id ?? f.frame));
        const q = { ...a, frames: (a.frames ?? []).filter(shown), images: (a.images ?? []).filter(shown) };
        const pics = (leadCard(q)?.content.blocks as Json[] | undefined)?.filter((b) => b.type === "IMAGE") ?? [];
        if (pics.length) c.prompt = pics.slice(0, 10);
    }
    const out: Json = {
        type: a.type,
        title: String(a.title).slice(0, 200),
        points: a.points ?? null,
        section: opts.section ?? null,
        hintEnabled: !opts.exam && !!a.hintEnabled && HINTABLE.has(a.type),
        content: c,
    };
    if (opts.tag) out.tag = opts.tag;
    const m = meta(a);
    if (m) out.meta = m;
    return out;
}

/** FILL_BLANK/MATCH/ORDER… không có ô ảnh hay câu dẫn: hình + câu dẫn đứng thành thẻ CONTENT ngay trước câu (như khoa.py). */
function leadCard(a: Json): Json | null {
    if (a.type === "MCQ" || a.type === "CONTENT" || a.type === "NUMERIC" || PROJECT_TYPES.has(a.type)) return null;
    const pics = [...(a.frames ?? []), ...(a.images ?? [])].map((f: Json | string) => (typeof f === "string" ? { frame: f } : { frame: f.id ?? f.frame, alt: f.alt }));
    const list: Json[] = [];
    if (a.instruction) list.push({ type: "TEXT", markdown: String(a.instruction) });
    for (const p of pics) {
        const ref = frameRef(String(p.frame), p.alt ?? null);
        if (ref) list.push({ type: "IMAGE", mediaId: ref, alt: String(p.alt ?? "Hình cho câu hỏi").slice(0, 200) });
    }
    if (!list.some((b) => b.type === "IMAGE") && !a.instruction) return null;
    return { type: "CONTENT", title: `Hình cho câu: ${String(a.title).slice(0, 60)}`, points: 0, section: null, hintEnabled: false, content: { blocks: list } };
}

function standard(code: string): Json {
    const d = load(code);
    const starter = JR ? (d.starter ? starterRef(String(d.starter)) : null) : starterRef(code);
    const acts: Json[] = [];
    for (const a of d.activities as Json[]) {
        const card = leadCard(a);
        if (card) acts.push(card);
        acts.push(activity(a, { starter: PROJECT_TYPES.has(a.type) ? starter : null }));
    }
    const note = [d.teacherNote, d.starterNote && `**Dự án mẫu:** ${d.starterNote}`].filter(Boolean).join("\n\n");
    return { title: String(d.title).slice(0, 200), kind: "STANDARD", timeLimitMinutes: null, plan: null, examRole: null, ...(d.capstone ? { capstone: true } : {}), ...(note ? { teacherNote: note } : {}), activities: acts };
}

const rules = (r: Json) => Object.fromEntries(RULE_KEYS.filter((k) => k in r).map((k) => [k, r[k]]));

function exam(d: Json, groups: [string, Json[], number][], sections: Json[] = []): Json {
    return {
        title: String(d.title).slice(0, 200), kind: "EXAM", timeLimitMinutes: Math.round(Number(d.timeLimitMinutes)), plan: null, examRole: d.role,
        exam: { sections, rules: rules(d.rules), draw: { rules: groups.map(([tag, , count]) => ({ tag, count })), all: null } },
        activities: groups.flatMap(([, acts]) => acts),
    };
}

/** Đề thi thực hành (`practical`) → bài dự án có thẻ `th`, phần B; ghi chú chấm tay vào `meta`. */
function practicalActivity(p: Json, section: string): Json {
    const { prompt, rubric, explanation, code, title, type, points, tag, starter, ...rest } = p;
    const c: Json = { prompt: blocks(prompt), ...(JR ? { starterMediaId: starter ? starterRef(String(starter)) : null } : {}), rubric, explanation: explanation ?? "" };
    return { type: type ?? "BLOCK_STAGE", title: `${code}: ${title}`.slice(0, 200), points: points ?? 100, section, hintEnabled: false, tag: tag ?? "th", content: c, meta: { code, ...(starter ? { starter } : {}), ...rest } };
}

const modules: Json[] = CHANG.map(([title, codes, th, ex]) => {
    const d = load(ex);
    const qs = (d.activities as Json[]).map((q) => activity(q, { exam: true, tag: d.tag }));
    return { title, lessons: [...codes.map(standard), standard(th), exam(d, [[d.tag, qs, d.drawCount]])] };
});

const main = (q: Json) => !q.spare;
let course: Json;
if (JR) {
    /** Đề có ngân hàng + luật bốc riêng: mỗi luật một nhóm câu cùng thẻ (đề chứng chỉ bỏ câu dự phòng cho vừa 50 bài tập, như BE ghi trong `practicalNote`). */
    const byRules = (d: Json, keep: (q: Json) => boolean, section?: string, extra: Json[] = []): [string, Json[], number][] =>
        (d.drawRules as Json[]).map((r) => [r.tag, [...(d.activities as Json[]).filter((q) => q.tag === r.tag && keep(q)).map((q) => activity(q, { exam: true, tag: r.tag, section })), ...extra.filter((a) => a.tag === r.tag)], r.count]);
    const cc = load("EX-cert");
    const practical = (cc.practical as Json[]).map((p) => practicalActivity(p, cc.sectionOf.practical));
    modules.push({
        title: "Chặng 5: Thi thử & Tốt nghiệp",
        lessons: [
            exam(load("EX-mock1"), byRules(load("EX-mock1"), () => true)),
            exam(load("EX-mock2"), byRules(load("EX-mock2"), () => true)),
            exam(cc, byRules(cc, main, cc.sectionOf.theory, practical), (cc.sections as Json[]).map((s) => ({ name: s.name, minutes: s.minutes }))),
            standard("CAP"),
        ],
    });
    // Tên + mô tả khoá theo BUOC1-scratchjr mục a (bản chủ dự án đã OK); mô tả bỏ dòng "Cấu trúc" (chỉ dành cho đội soạn).
    const buoc1 = readFileSync(path.join(ROOT, "BUOC1-scratchjr.md"), "utf8");
    const about = buoc1.slice(buoc1.indexOf("**Đối tượng:**"), buoc1.indexOf("**Cấu trúc"));
    course = { title: buoc1.match(/\*\*Tên khoá:\*\*\s*(.+)/)![1]!.trim().slice(0, 200), description: about.replace(/\*\*/g, "").trim().slice(0, 2000), levels: ["5-8 tuổi"], world: null };
} else {
    // Chương 5: thi thử 1 (chặng 1–2), thi thử 2 (bỏ câu dự phòng), chứng chỉ (bỏ dự phòng và C12 cho vừa 50 bài tập), dự án tốt nghiệp.
    const backup = path.join(ROOT, "backup-prod-truoc-khi-ghi-de-2026-12-16");
    const oldTree: Json = JSON.parse(readFileSync(path.join(backup, "scratch3-course-tree.json"), "utf8"));
    const oldActs: Record<string, string> = JSON.parse(readFileSync(path.join(backup, "scratch3-activities.json"), "utf8"));
    /** Câu của đề chặng `i` (ngân hàng), chép vào bài thi với thẻ `tag`. Câu thi không có thẻ hình đứng riêng (khoa.py bỏ luôn hình): hình vào `prompt` của câu (`activity`). */
    const pool = (i: number, tag: string, keep: (q: Json) => boolean, section?: string) =>
        (load(`EX-chang${i}`).activities as Json[]).filter(keep).map((q) => activity(q, { exam: true, tag, section }));
    const all = () => true;
    const cert = (q: Json) => !q.spare && q.code !== "C12";
    const m1 = load("EX-mock1");
    const m2 = load("EX-mock2");
    const cc = load("EX-cert");
    const [secA, secB] = [cc.sectionOf.theory, cc.sectionOf.practical];
    const practical = (cc.practical as Json[]).map((p) => practicalActivity(p, secB));
    const capLesson = (oldTree.modules[4].lessons as Json[]).find((l) => String(l.title).startsWith("Dự án tốt nghiệp"))!;
    const capActs = (capLesson.activities as Json[]).map((a) => {
        const full = JSON.parse(oldActs[a.id]!) as Json;
        return { type: full.type, title: full.title, points: full.points, section: null, hintEnabled: !!full.hintEnabled, content: full.content };
    });
    modules.push({
        title: oldTree.modules[4].title,
        lessons: [
            exam(m1, [["c1", pool(1, "c1", all), 8], ["c2", pool(2, "c2", all), 7]]),
            exam(m2, [1, 2, 3, 4].map((i) => [`c${i}`, pool(i, `c${i}`, main), 5])),
            exam(cc, [...[1, 2, 3, 4].map((i): [string, Json[], number] => [`c${i}`, pool(i, `c${i}`, cert, secA), 6]), ["th", practical, 1]], (cc.sections as Json[]).map((s) => ({ name: s.name, minutes: s.minutes }))),
            { title: capLesson.title, kind: "STANDARD", timeLimitMinutes: null, plan: null, examRole: null, capstone: true, activities: capActs },
        ],
    });
    course = { title: oldTree.title, description: oldTree.description, levels: oldTree.levels, world: oldTree.world };
}


// Bí danh (ảnh trùng byte) trỏ cùng một mục: chỉ xuất mỗi mục một lần.
const mediaList = [...new Set(media.values()), ...mediaEn.values()];
const draft: Json = {
    schemaVersion: 1, targetCenterId: CENTER, title: course.title, description: course.description, teachingLanguage: "vi", subject: SUBJECT,
    levels: course.levels, world: course.world, modules, media: mediaList,
};
writeFileSync(path.join(OUT, "draft.json"), JSON.stringify(draft));

// ── tự soát theo luật BE (ImportValidator) trước khi gửi ────────────────
const problems: string[] = [];
// Chép từ BE `CourseSubjects.TYPES[CODING]` (BE đổi thì chép lại).
const CODING_TYPES = new Set(["CODE_GRID", "CODE_TEXT", "APP_BUILDER", "BLOCK_STAGE", "BLOCK_JR", "MCQ", "ORDER", "FILL_BLANK", "CONTENT"]);
const ids = new Set(mediaList.map((m) => m.id as string));
const shas = new Set(mediaList.map((m) => m.sha256));
if (shas.size !== mediaList.length) problems.push(`${mediaList.length - shas.size} media trùng sha256 (BE báo MEDIA_SHA_CONFLICT)`);
const pairs = new Set(mediaList.map((m) => `${m.id}|${m.locale}`));
if (pairs.size !== mediaList.length) problems.push("hai media trùng cặp (id, locale)");
let total = 0;
modules.forEach((m, mi) => (m.lessons as Json[]).forEach((l, li) => {
    const at = `modules[${mi}].lessons[${li}]`;
    total += l.activities.length;
    if (l.activities.length > 50) problems.push(`${at}: ${l.activities.length} bài tập (> 50)`);
    if (l.teacherNote && [...l.teacherNote].length > 8000) problems.push(`${at}.teacherNote > 8000 ký tự`);
    (l.activities as Json[]).forEach((a, ai) => {
        if (SUBJECT === "CODING" && !CODING_TYPES.has(a.type)) problems.push(`${at}.activities[${ai}]: ${a.type} không thuộc môn CODING`);
        const text = JSON.stringify(a.content);
        if (text.length > 32000) problems.push(`${at}.activities[${ai}]: content ${text.length} ký tự (> 32000)`);
        if (a.meta && Buffer.byteLength(JSON.stringify(a.meta)) > 8192) problems.push(`${at}.activities[${ai}].meta > 8 KB`);
        for (const ref of text.match(/frame:[A-Za-z0-9._-]+/g) ?? []) if (!ids.has(ref.slice(6))) problems.push(`${at}.activities[${ai}]: ${ref} không có trong media`);
    });
    for (const r of l.exam?.draw.rules ?? []) {
        const n = (l.activities as Json[]).filter((a) => a.tag === r.tag).length;
        if (n < r.count) problems.push(`${at}: nhóm ${r.tag} có ${n} câu < bốc ${r.count}`);
    }
}));
if (total > 500) problems.push(`cả khoá ${total} bài tập (> 500)`);
for (const m of mediaList) {
    if (Buffer.byteLength(JSON.stringify(m.source)) > 65536) problems.push(`media ${m.id}: source > 64 KB`);
    if (m.kind === "IMAGE" && m.bytes > 5 * 1024 * 1024) problems.push(`media ${m.id}: ảnh > 5 MB (trần moov-app)`);
}
const size = Buffer.byteLength(JSON.stringify(draft));
if (size > 16 * 1024 * 1024) problems.push(`bản nháp ${size} byte (> 16 MB)`);

const lessons = modules.reduce((n, m) => n + m.lessons.length, 0);
console.log(JSON.stringify({ modules: modules.length, lessons, activities: total, media: mediaList.length, media_en: mediaEn.size, draft_bytes: size, missing_frames: [...missing].sort(), missing_en: [...missingEn].sort(), problems }, null, 1));
process.exit(problems.length || missing.size ? 1 : 0);
