/**
 * Bộ chuyển khoá mẫu Scratch 3 (gói BE `moov-app-viet-lai-giao-trinh-2026-12-15`) sang bản nháp T1 để moov-app nhập qua `from-ai` (T1 mục 6, BE TONG-HOP 21/12).
 * Làm đúng như script nhập của BE `nhap/khoa.py` (cmd_build + build5), khác ở chỗ ra JSON bản nháp + file media thay vì gọi API Studio:
 *   - ảnh `"frame": "<id>"` → `mediaId: "frame:<id>"` + một mục `media[]` (PNG gốc của BE trong anh/png-*, png-kq, ui, tpng);
 *   - dự án mẫu theo MÃ BÀI (`anh/starters/<B01>.sb3`): trường `starter` trong import là số bài cũ (b08…) nên khoa.py không tìm thấy file nào;
 *   - FILL_BLANK/MATCH/ORDER có hình (`frames` hoặc `images`) hay câu dẫn (`instruction`) → một thẻ CONTENT đứng trước (khoa.py bỏ sót `images`, `instruction`);
 *   - trường không có chỗ trong Activity (code, spare, flags, tests, teachesAt, frames…) → `meta` (không phát cho học sinh), ghi chú dự án mẫu → `teacherNote`.
 * Chương 5 (thi thử, chứng chỉ) chép câu từ ngân hàng 4 đề chặng vào chính bài thi, như khoa.py; dự án tốt nghiệp lấy từ bản sao lưu prod.
 *
 *   npx tsx scripts/course-draft-scratch3.ts <gói BE> --center <uuid> --out <thư mục> [--dsl <canon>] [--strings <thư mục strings.vi/en.json>] [--subject CODING|GENERAL]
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
// BE `CourseSubjects`: môn CODING không nhận MATCH/NUMERIC khi nhập khoá (khoá mẫu có 29 câu như vậy) — chờ BE chốt, tạm cho chọn GENERAL.
const SUBJECT = opt("subject") ?? "CODING";
const OUT = opt("out");
if (!ROOT || !CENTER || !OUT) {
    console.error("Dùng: course-draft-scratch3.ts <gói BE> --center <uuid> --out <thư mục> [--dsl <canon>] [--strings <dir>]");
    process.exit(2);
}
const IMP = path.join(ROOT, "import");
const ANH = path.join(ROOT, "anh");
const load = (name: string): Json => JSON.parse(readFileSync(path.join(IMP, `${name}.json`), "utf8"));

const CHANG: [string, string[], string, string][] = [
    ["Chặng 1: Nhân vật, tọa độ và hình ảnh", ["B01", "B02", "B03", "B04", "B05"], "TH-chang1", "EX-chang1"],
    ["Chặng 2: Chuyển động, bàn phím và bút vẽ", ["B06", "B07", "B08", "B09", "B10"], "TH-chang2", "EX-chang2"],
    ["Chặng 3: Điều kiện, cảm biến và biến số", ["B11", "B12", "B13", "B14", "B15"], "TH-chang3", "EX-chang3"],
    ["Chặng 4: Tin nhắn, bản sao và game hoàn chỉnh", ["B16", "B17", "B18", "B19", "B20"], "TH-chang4", "EX-chang4"],
];
/** Loại có gợi ý AI ở moov-app (`ActivityType.hintable()`). */
const HINTABLE = new Set(["MCQ", "FILL_BLANK", "NUMERIC", "MATCH", "ORDER", "PASSAGE", "DIALOGUE", "APP_BUILDER", "BLOCK_STAGE", "BLOCK_JR"]);
const RULE_KEYS = ["passScore", "maxAttempts", "waitHours", "minLessonsDone", "requiresMock", "passMode", "passCount", "shuffleQuestions", "shuffleOptions", "showAnswers", "scoreCounts"];
const ACTIVITY_KEYS = new Set(["type", "title", "points", "section", "hintEnabled", "content"]);

// ── media ───────────────────────────────────────────────────────────────
const frames: Record<string, Json> = JSON.parse(readFileSync(path.join(ANH, "frames.json"), "utf8"));
const pngDirs = ["png-1", "png-2", "png-3", "png-4", "png-kq", "ui", "tpng"].map((d) => path.join(ANH, d));
const dslDir = opt("dsl");
const dsl = new Map<string, Json>();
if (dslDir) for (const f of readdirSync(dslDir)) dsl.set(f.replace(/^\d+-/, "").replace(/\.json$/, ""), JSON.parse(readFileSync(path.join(dslDir, f), "utf8")));
const media = new Map<string, Json>();
const missing = new Set<string>();
mkdirSync(path.join(OUT, "media"), { recursive: true });

function addFile(file: string): { sha256: string; bytes: number } {
    const buf = readFileSync(file);
    const sha256 = createHash("sha256").update(buf).digest("hex");
    writeFileSync(path.join(OUT!, "media", sha256), buf);
    return { sha256, bytes: buf.length };
}

/** BE từ chối hai media cùng sha256 mà khác mô tả (MEDIA_SHA_CONFLICT): file trùng byte dùng chung mục đã có. */
function aliasSameBytes(id: string, file: string): boolean {
    const sha = createHash("sha256").update(readFileSync(file)).digest("hex");
    const same = [...media.values()].find((m) => m.sha256 === sha);
    if (same) media.set(id, same);
    return !!same;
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
        const rel = path.relative(ROOT!, file);
        const spec = dsl.get(id);
        // Ảnh ghép khối có DSL dựng lại được (T8); ảnh sân khấu / giao diện là file BE dựng sẵn.
        const source = spec ? { type: "blocks_dsl", tool: "scratch3", frame: id, dsl: spec, file: rel } : { type: "source_file", frame: id, file: rel };
        const caption = frames[id]?.caption as string | undefined;
        media.set(id, { id, kind: "IMAGE", locale: "vi", alt: (alt || caption || "Hình minh hoạ").slice(0, 200), hasText: true, ...addFile(file), contentType: "image/png", source });
    }
    return `frame:${media.get(id)!.id}`;
}

function starterRef(code: string): string | null {
    const id = `starter-${code}`;
    const file = path.join(ANH, "starters", `${code}.sb3`);
    if (!existsSync(file)) return null;
    if (!media.has(id) && !aliasSameBytes(id, file)) {
        media.set(id, { id, kind: "PROJECT", locale: null, alt: null, hasText: false, ...addFile(file), contentType: "application/x.scratch.sb3", source: { type: "source_file", file: path.relative(ROOT!, file) } });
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
    if (a.type === "BLOCK_STAGE" && starter) c.starterMediaId = starter;
    return c;
}

/** Trường không có chỗ trong Activity → meta (giáo viên xem, học sinh không thấy). */
function meta(a: Json): Json | undefined {
    const extra = Object.fromEntries(Object.entries(a).filter(([k]) => !ACTIVITY_KEYS.has(k) && k !== "tag"));
    return Object.keys(extra).length ? extra : undefined;
}

function activity(a: Json, opts: { starter?: string | null; exam?: boolean; section?: string; tag?: string } = {}): Json {
    const out: Json = {
        type: a.type,
        title: String(a.title).slice(0, 200),
        points: a.points ?? null,
        section: opts.section ?? null,
        hintEnabled: !opts.exam && !!a.hintEnabled && HINTABLE.has(a.type),
        content: content(a, opts.starter ?? null),
    };
    if (opts.tag) out.tag = opts.tag;
    const m = meta(a);
    if (m) out.meta = m;
    return out;
}

/** FILL_BLANK/MATCH/ORDER… không có ô ảnh hay câu dẫn: hình + câu dẫn đứng thành thẻ CONTENT ngay trước câu (như khoa.py). */
function leadCard(a: Json): Json | null {
    if (a.type === "MCQ" || a.type === "CONTENT" || a.type === "NUMERIC" || a.type === "BLOCK_STAGE") return null;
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
    const starter = starterRef(code);
    const acts: Json[] = [];
    for (const a of d.activities as Json[]) {
        const card = leadCard(a);
        if (card) acts.push(card);
        acts.push(activity(a, { starter: a.type === "BLOCK_STAGE" ? starter : null }));
    }
    const note = [d.teacherNote, d.starterNote && `**Dự án mẫu:** ${d.starterNote}`].filter(Boolean).join("\n\n");
    return { title: String(d.title).slice(0, 200), kind: "STANDARD", timeLimitMinutes: null, plan: null, examRole: null, ...(note ? { teacherNote: note } : {}), activities: acts };
}

const rules = (r: Json) => Object.fromEntries(RULE_KEYS.filter((k) => k in r).map((k) => [k, r[k]]));

function exam(d: Json, groups: [string, Json[], number][], sections: Json[] = []): Json {
    return {
        title: String(d.title).slice(0, 200), kind: "EXAM", timeLimitMinutes: Math.round(Number(d.timeLimitMinutes)), plan: null, examRole: d.role,
        exam: { sections, rules: rules(d.rules), draw: { rules: groups.map(([tag, , count]) => ({ tag, count })), all: null } },
        activities: groups.flatMap(([, acts]) => acts),
    };
}

/** Câu của đề chặng `i` (ngân hàng), chép vào bài thi với thẻ `tag`. Trong đề thi bỏ thẻ hình đứng riêng (như khoa.py). */
const pool = (i: number, tag: string, keep: (q: Json) => boolean, section?: string) =>
    (load(`EX-chang${i}`).activities as Json[]).filter(keep).map((q) => activity(q, { exam: true, tag, section }));

const modules: Json[] = CHANG.map(([title, codes, th, ex]) => {
    const d = load(ex);
    const qs = (d.activities as Json[]).map((q) => activity(q, { exam: true, tag: d.tag }));
    return { title, lessons: [...codes.map(standard), standard(th), exam(d, [[d.tag, qs, d.drawCount]])] };
});

// Chương 5: thi thử 1 (chặng 1–2), thi thử 2 (bỏ câu dự phòng), chứng chỉ (bỏ dự phòng và C12 cho vừa 50 bài tập), dự án tốt nghiệp.
const backup = path.join(ROOT, "backup-prod-truoc-khi-ghi-de-2026-12-16");
const oldTree: Json = JSON.parse(readFileSync(path.join(backup, "scratch3-course-tree.json"), "utf8"));
const oldActs: Record<string, string> = JSON.parse(readFileSync(path.join(backup, "scratch3-activities.json"), "utf8"));
const all = () => true;
const main = (q: Json) => !q.spare;
const cert = (q: Json) => !q.spare && q.code !== "C12";
const m1 = load("EX-mock1");
const m2 = load("EX-mock2");
const cc = load("EX-cert");
const [secA, secB] = [cc.sectionOf.theory, cc.sectionOf.practical];
const practical = (cc.practical as Json[]).map((p) => {
    const { prompt, rubric, explanation, code, title, ...rest } = p;
    return {
        type: "BLOCK_STAGE", title: `${code}: ${title}`.slice(0, 200), points: 100, section: secB, hintEnabled: false, tag: "th",
        content: { prompt: blocks(prompt), rubric, explanation: explanation ?? "" }, meta: { code, ...rest },
    };
});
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

const stringsDir = opt("strings");
const strings = stringsDir
    ? Object.fromEntries(["vi", "en"].filter((l) => existsSync(path.join(stringsDir, `strings.${l}.json`))).map((l) => [l, JSON.parse(readFileSync(path.join(stringsDir, `strings.${l}.json`), "utf8"))]))
    : undefined;

// Bí danh (ảnh trùng byte) trỏ cùng một mục: chỉ xuất mỗi mục một lần.
const mediaList = [...new Set(media.values())];
const draft: Json = {
    schemaVersion: 1, targetCenterId: CENTER, title: oldTree.title, description: oldTree.description, teachingLanguage: "vi", subject: SUBJECT,
    levels: oldTree.levels, world: oldTree.world, modules, media: mediaList, ...(strings ? { strings } : {}),
};
writeFileSync(path.join(OUT, "draft.json"), JSON.stringify(draft));

// ── tự soát theo luật BE (ImportValidator) trước khi gửi ────────────────
const problems: string[] = [];
// Chép từ BE `CourseSubjects.TYPES[CODING]` (BE đổi thì chép lại).
const CODING_TYPES = new Set(["CODE_GRID", "CODE_TEXT", "APP_BUILDER", "BLOCK_STAGE", "BLOCK_JR", "MCQ", "ORDER", "FILL_BLANK", "CONTENT"]);
const ids = new Set(mediaList.map((m) => m.id as string));
const shas = new Set(mediaList.map((m) => m.sha256));
if (shas.size !== mediaList.length) problems.push(`${mediaList.length - shas.size} media trùng sha256 (BE báo MEDIA_SHA_CONFLICT)`);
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
for (const m of mediaList) if (Buffer.byteLength(JSON.stringify(m.source)) > 65536) problems.push(`media ${m.id}: source > 64 KB`);
const size = Buffer.byteLength(JSON.stringify(draft));
if (size > 16 * 1024 * 1024) problems.push(`bản nháp ${size} byte (> 16 MB)`);

const lessons = modules.reduce((n, m) => n + m.lessons.length, 0);
console.log(JSON.stringify({ modules: modules.length, lessons, activities: total, media: mediaList.length, draft_bytes: size, missing_frames: [...missing].sort(), problems }, null, 1));
process.exit(problems.length || missing.size ? 1 : 0);
