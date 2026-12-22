import { createHash } from "node:crypto";
import { APP_COMPONENT_TYPES, APP_EVENT_IDS } from "../blocks/app.js";
import { APP_LABELS, BLOCK_LABELS, JR_BLOCKS, STAGE_LABEL_IDS } from "../blocks/index.js";
import { CERT_QUESTIONS, EXERCISES_PER_LESSON, REVIEW, STAGE_TEST_QUESTIONS } from "./check.js";
import type { Course, Exercise, Lesson, Test } from "./schema.js";

/**
 * Khoá do `buildCourse` sinh → bản nháp T1 đúng hợp đồng moov-app (`ImportValidator`, dạng bài `ActivityContent`).
 * Ảnh khối/sân khấu (`lesson.images`) chưa dựng trên server (T8 chờ duyệt): bỏ khỏi bài, ghi chú thích vào `teacherNote` để giáo viên biết chỗ thiếu.
 * `buildCourse` giữ bản ít lỗi nhất kể cả khi còn lỗi, mà một bài tập sai luật là moov-app từ chối CẢ khoá: bài moov-app không nhận bị bỏ ra, ghi vào `teacherNote`.
 */
type Json = Record<string, unknown>;

const PROJECT_TYPE = { SCRATCH3: "BLOCK_STAGE", SCRATCHJR: "BLOCK_JR", APPINVENTOR: "APP_BUILDER" } as const;

/** Luật đề như các đề khoá mẫu BE soạn (EX-chang*, EX-cert). */
const RULES = { passScore: 70, maxAttempts: null, waitHours: 0, minLessonsDone: null, requiresMock: false, passMode: "PERCENT", passCount: null, shuffleQuestions: true, shuffleOptions: true, showAnswers: "AFTER_SUBMIT", scoreCounts: "BEST" };
const CERT_RULES = { ...RULES, maxAttempts: 3, waitHours: 24, showAnswers: "AFTER_PASS" };

type Why = "question" | "options" | "same_options" | "blanks" | "items" | "same_items" | "rubric";
const WORDS = {
    vi: {
        theory: "Bài học", project: "Dự án", question: "Câu", stageTest: "Thử thách chặng", cert: "Thi chứng chỉ", certModule: "Chứng chỉ", more: "Thử thêm", step: "Bước",
        missingImages: "Ảnh chưa dựng (cần thêm tay)", review: "Cần kiểm tra", dropped: "Bài bỏ ra vì moov-app không nhận (sửa rồi thêm tay)", emptyExam: "bỏ cả bài thi vì không còn câu nào moov-app nhận",
        why: { question: "đề trống", options: "cần 2–8 lựa chọn", same_options: "hai lựa chọn giống nhau", blanks: "cần đúng một chỗ trống ___", items: "cần ít nhất 2 dòng", same_items: "hai dòng giống nhau", rubric: "rubric quá nhiều mục" },
    },
    en: {
        theory: "Lesson", project: "Project", question: "Question", stageTest: "Stage challenge", cert: "Certificate exam", certModule: "Certificate", more: "Try more", step: "Step",
        missingImages: "Pictures not drawn yet (add by hand)", review: "Needs review", dropped: "Left out because moov-app would reject them (fix and add by hand)", emptyExam: "whole exam left out: no question moov-app would accept",
        why: { question: "empty question", options: "needs 2–8 options", same_options: "two options are the same", blanks: "needs exactly one ___ blank", items: "needs at least 2 lines", same_items: "two lines are the same", rubric: "rubric lists too many items" },
    },
};
type Words = (typeof WORDS)["vi"];

/** Cắt theo đơn vị UTF-16 như `@Size` của Java (riêng teacherNote BE đếm code point, trần UTF-16 chặt hơn nên vẫn lọt); không cắt đôi cặp surrogate. */
const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).replace(/[\uD800-\uDBFF]$/, "") + "…" : s);
const text = (markdown: string) => ({ type: "TEXT", markdown: cut(markdown, 4000) });
/** Chữ dài → nhiều khối TEXT ≤ 4000 ký tự (trần `Block.Text` của BE), cắt ở ranh đoạn; đoạn đơn quá dài mới bị cắt cụt. */
function texts(markdown: string): { type: string; markdown: string }[] {
    const out: string[] = [];
    for (const para of markdown.split(/\n{2,}/)) {
        const last = out.at(-1);
        if (last !== undefined && last.length + para.length + 2 <= 4000) out[out.length - 1] = `${last}\n\n${para}`;
        else out.push(para);
    }
    return out.filter((t) => t.trim()).map(text);
}

/** Thứ tự lựa chọn MCQ cố định theo nội dung câu (dựng lại cùng khoá ra cùng bản nháp). */
function shuffled<T>(items: T[], seed: string): T[] {
    const key = (i: number) => createHash("sha256").update(`${seed}\u0000${i}`).digest("hex");
    return items.map((item, i) => ({ item, k: key(i) })).sort((a, b) => a.k.localeCompare(b.k)).map((x) => x.item);
}

/** Khoá so trùng của moov-app (`ActivityCodec.key`): NFKC, bỏ khoảng trắng thừa, chữ thường. */
const sameKey = (s: string) => s.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
const distinct = (list: string[]) => new Set(list.map(sameKey)).size === list.length;
const unique = (list: string[]) => [...new Set(list)];
/** Số nguyên trong [0, max] (`@Min(0) @Max(max)` của rubric moov-app). */
const clamp = (n: number, max: number) => Math.min(Math.max(Math.round(n), 0), max);

/**
 * Đáp án ô điền theo cách em gõ thật: moov-app chỉ so chữ (`ActivityScorer.same`: bỏ khoảng trắng thừa, không phân biệt hoa thường), nên tên khối
 * có ô điền "Lặp lại … lần" (prod 22/12: 5/9 ô điền) không em nào gõ trúng. Thêm bản "...", bản bỏ "…", phần chữ trước "…" khi đủ 2 chữ, và bản
 * không dấu cho khoá tiếng Việt. Đáp án đầu giữ nguyên: moov-app hiện nó cho em sau khi nộp. Trần `Blank.answers` 10 mục × 100 ký tự.
 */
export function blankAnswers(answer: string, language: Course["language"], tool: Course["tool"] = "SCRATCH3"): string[] {
    const original = answer.trim();
    const a = cut(original, 100);
    // Đáp án quá trần bị cắt thêm "…": không dựng biến thể từ dấu đó (bản "..." dài quá 100, moov-app từ chối cả khoá).
    if (!a || original.length > 100) return [a];
    const forms = [a];
    const SLOT = /…|\.{3}/;
    if (SLOT.test(a)) {
        const stripped = a.replace(/…|\.{3}/g, " ").replace(/\s+/g, " ").trim();
        forms.push(a.replace(/…/g, "..."), stripped);
        // Phần chữ trước "…" chỉ khi đủ 2 chữ, ≥ nửa tên khối, và không trùng tên khối khác ("Phát tin … và đợi" → "Phát tin" là khối khác).
        const lead = a.split(SLOT)[0]!.trim();
        const words = (x: string) => x.split(/\s+/).filter(Boolean).length;
        if (/^\p{L}+(?:\s+\p{L}+)+$/u.test(lead) && words(lead) * 2 >= words(stripped) && !otherBlock(lead, stripped, language, tool)) forms.push(lead);
    }
    if (language === "vi") forms.push(...forms.map(noMarks));
    return unique(forms.filter((f) => f && f.length <= 100)).slice(0, 10);
}
/** Bỏ hết dấu tiếng Việt (bản này độc lập với activity-generate, module đó đọc config khi nạp). */
const noMarks = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").replace(/đ/g, "d").replace(/Đ/g, "D").normalize("NFC");
const bare = (label: string) => label.replace(/…|\.{3}/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
const TOOL_LABELS = {
    SCRATCH3: STAGE_LABEL_IDS.map((id) => BLOCK_LABELS[id]!),
    SCRATCHJR: JR_BLOCKS.map((id) => BLOCK_LABELS[id]!),
    APPINVENTOR: Object.values(APP_LABELS),
};
/** `text` là tên (bỏ ô điền) của một khối/thành phần khác với khối `own`, trong đúng công cụ của khoá (ScratchJr có khối tên "Lặp lại" riêng). */
const otherBlock = (text: string, own: string, language: Course["language"], tool: Course["tool"]) =>
    TOOL_LABELS[tool].some((l) => bare(l[language]) === text.toLowerCase() && bare(l[language]) !== own.toLowerCase());

/** "1. Kéo khối …", "Bước 2: …" ở đầu MỌI mục sắp xếp = lộ đáp án (prod 22/12): bỏ số thứ tự. Giờ "8:00", số thập phân "1.5" không phải số thứ tự. */
const ENUMERATED = /^\s*(?:\d{1,2}[.)](?!\d)|[a-h][.)]|(?:bước|step)\s*\d{1,2}\s*[.):-])\s*/iu;
const unnumbered = (items: string[]) => (items.length > 1 && items.every((s) => ENUMERATED.test(s) && s.replace(ENUMERATED, "").trim()) ? items.map((s) => s.replace(ENUMERATED, "")) : items);

function exercise(e: Exercise, title: string, exam: boolean, language: Course["language"], tool: Course["tool"]): Json {
    const base = { title: cut(title, 200), points: 10, section: null, hintEnabled: !exam };
    if (e.type === "MCQ") {
        const options = shuffled([{ text: e.answer, correct: true }, ...e.distractors.map((d) => ({ text: d, correct: false }))], e.question);
        return { ...base, type: "MCQ", content: { prompt: [text(e.question)], options: options.map((o, i) => ({ id: "abcdefgh"[i] ?? `o${i + 1}`, text: cut(o.text, 300), correct: o.correct })), multiple: false, explanation: null } };
    }
    if (e.type === "FILL_BLANK") {
        return { ...base, type: "FILL_BLANK", content: { text: cut(e.question.replace(/_{3,}/, "{{1}}"), 1000), blanks: [{ answers: blankAnswers(untag(e.answer), language, tool), caseSensitive: false }], explanation: null } };
    }
    // Dòng chỉ có thẻ [CẦN KIỂM TRA…] (luật 5 của prompt) không phải một bước: gỡ thẻ trước khi bỏ dòng rỗng.
    const items = unnumbered(e.answer.split("\n").map((s) => untag(s).trim()).filter(Boolean)).slice(0, 10);
    return { ...base, type: "ORDER", content: { items: items.map((s, i) => ({ id: `s${i + 1}`, text: cut(s, 300) })), explanation: null, prompt: [text(e.question)] } };
}

function project(lesson: Lesson, tool: Course["tool"], title: string): Json | null {
    const r = lesson.rubric;
    if (!r) return null;
    const type = PROJECT_TYPE[tool];
    const prompt = [text(lesson.sample_project?.description ?? lesson.title)];
    let content: Json;
    // moov-app từ chối rubric có mục trùng (`requireDistinct`); model hay ghi một khối hai lần.
    if (type === "BLOCK_STAGE" && "requiredSprites" in r) {
        // BE Stage.Rubric chỉ nhận event_when… trong requiredEvents; khối mũ bản sao để ở requiredOpcodes (ActivityScorer chấm hai danh sách như nhau).
        // Id ngoài danh sách khối Scratch 3 (viết hoa, bịa, thiếu tiền tố) thì moov-app từ chối cả khoá hoặc không em nào làm đạt: bỏ khỏi rubric.
        const hat = (id: string) => id.startsWith("event_when");
        const known = (list: string[]) => unique(list).filter((id) => STAGE_LABEL_IDS.includes(id));
        const sprites = r.requiredSprites.map((s) => untag(s).trim()).filter((s, i, all) => s && all.findIndex((x) => x.toLowerCase() === s.toLowerCase()) === i);
        const rubric = { requiredSprites: sprites, requiredOpcodes: known([...r.requiredOpcodes, ...r.requiredEvents.filter((id) => !hat(id))]), requiredEvents: known(r.requiredEvents.filter(hat)), minBlocks: clamp(r.minBlocks, 5000), minSprites: 0 };
        content = { prompt, starterMediaId: null, rubric, explanation: null };
    } else if (type === "BLOCK_JR" && "minPages" in r) {
        // Khối ngoài danh sách Sân khấu Bé (`JrInspector.OPCODES`) không bao giờ có trong bài làm: bỏ khỏi rubric thay vì để moov-app từ chối.
        const opcodes = unique(r.requiredOpcodes).filter((id) => JR_BLOCKS.includes(id));
        // `JrInspector.MAX_SPRITES` / `MAX_PAGES` = 8.
        content = { prompt, starterMediaId: null, rubric: { minSprites: clamp(r.minSprites, 8), minPages: clamp(r.minPages, 8), requiredOpcodes: opcodes, minBlocks: clamp(r.minBlocks, 5000) }, explanation: null };
    } else if (type === "APP_BUILDER" && "requiredComponents" in r) {
        // Danh sách `checkAppRubric` dùng; `AppProjects.MAX_BLOCKS` = 500.
        const rubric = { requiredComponents: unique(r.requiredComponents).filter((t) => APP_COMPONENT_TYPES.includes(t)), requiredEvents: unique(r.requiredEvents).filter((id) => APP_EVENT_IDS.includes(id)), minBlocks: clamp(r.minBlocks, 500) };
        content = { prompt, design: { components: [] }, blocks: [], rubric, imageMediaIds: [], audioMediaIds: [], explanation: null };
    } else {
        return null;
    }
    return { type, title: cut(title, 200), points: 10, section: null, hintEnabled: true, content };
}

/** Lý do moov-app sẽ từ chối bài tập (luật `ActivityContent` + `ActivityCodec`), null khi nhận được. */
function rejectReason(a: Json): Why | null {
    const c = a.content as Json;
    const prompt = c.prompt as { markdown: string }[] | undefined;
    if (prompt?.some((b) => !b.markdown.trim())) return "question";
    if (a.type === "MCQ") {
        const options = c.options as { text: string }[];
        if (options.length < 2 || options.length > 8 || options.some((o) => !o.text.trim())) return "options";
        return distinct(options.map((o) => o.text)) ? null : "same_options";
    }
    if (a.type === "FILL_BLANK") {
        const body = c.text as string;
        const answer = (c.blanks as { answers: string[] }[])[0]!.answers[0] ?? "";
        return (body.match(/\{\{\d{1,3}\}\}/g) ?? []).join() === "{{1}}" && !/_{3,}/.test(body) && body.trim() && answer.trim() ? null : "blanks";
    }
    if (a.type === "ORDER") {
        const items = c.items as { text: string }[];
        if (items.length < 2 || items.some((i) => !i.text.trim())) return "items";
        return distinct(items.map((i) => i.text)) ? null : "same_items";
    }
    if (a.type === "BLOCK_STAGE") {
        const r = c.rubric as { requiredSprites: string[]; requiredOpcodes: string[]; requiredEvents: string[] };
        return r.requiredSprites.length > 10 || r.requiredOpcodes.length > 20 || r.requiredEvents.length > 10 || r.requiredSprites.some((x) => !x.trim()) ? "rubric" : null;
    }
    return null;
}

/** Thẻ [CẦN KIỂM TRA…] model ghi giữa chữ (luật 5 của prompt) đã chép vào `needs_review` → teacherNote: gỡ khỏi chữ học sinh thấy. */
const TAG = new RegExp(`\\s*${REVIEW.source}`, REVIEW.flags);
/**
 * Ô của khối viết kiểu scratchblocks ("Khi bấm phím [space v]", "Xoay phải [15] độ", prod 22/12) là ký hiệu máy, em không hiểu: bỏ ngoặc, giữ chữ.
 * Không đụng link Markdown "[chữ](url)" và chú thích "[chữ]:".
 */
const SLOT = /\[([^[\]\n]{1,30})\](?![([])/g;
const unslot = (s: string) => s.replace(SLOT, (m, inner: string, at: number) => {
    const before = s.slice(0, at);
    // Giữ: chú thích link "[1]: url" đầu dòng, link tham chiếu "[chữ][1]", ô đánh dấu "- [x]", công thức "\[ … \]", "\sqrt[3]", chỉ số "danh sách[1]"
    // (ô khối luôn có khoảng trắng hay đầu dòng đứng trước).
    if (/(?:^|\n)[ \t]*$/.test(before) && s[at + m.length] === ":") return m;
    if (/[\]\\\p{L}\p{N}_]$/u.test(before) || /^[ xX]$/.test(inner)) return m;
    return inner.replace(/\s+v$/, "").trim() || m;
});
function untag<T>(v: T): T {
    if (typeof v === "string") return unslot(v.replace(TAG, "")) as T;
    if (Array.isArray(v)) return v.map(untag) as T;
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, untag(x)])) as T;
    return v;
}

/** Giữ bài moov-app nhận; bài bị bỏ ghi một dòng (tên + đề + lý do) vào `dropped`. */
function importable(list: Json[], w: Words, dropped: string[]): Json[] {
    return list.map(untag).filter((a) => {
        const why = rejectReason(a);
        if (!why) return true;
        const c = a.content as { text?: string; prompt?: { markdown: string }[] };
        const asked = (c.text ?? c.prompt?.[0]?.markdown ?? "").replace(/\{\{1\}\}/g, "___").replace(/\s+/g, " ").trim();
        dropped.push(`- ${a.title}${asked ? `: ${cut(asked, 150)}` : ""} (${w.why[why]})`);
        return false;
    });
}

const note = (title: string, lines: string[]) => (lines.length ? [`${title}:\n${lines.join("\n")}`] : []);

function standardLesson(lesson: Lesson, course: Course, w: Words): Json {
    const steps = lesson.steps.map((s, i) => `${i + 1}. ${s.text}`).join("\n");
    const more = lesson.extensions.map((x) => `- **${x.label}**: ${x.text}`).join("\n");
    const blocks = untag([...texts(lesson.theory), ...texts(steps), ...(more ? texts(`## ${w.more}\n\n${more}`) : [])]).filter((b) => b.markdown.trim()).slice(0, 30);
    // Bài sinh hỏng cả 3 lượt (bài rỗng): không có thẻ lý thuyết rỗng (`Page.blocks` @NotEmpty).
    const theory = blocks.length ? [{ type: "CONTENT", title: cut(`${w.theory}: ${lesson.title}`, 200), points: 0, section: null, hintEnabled: false, content: { blocks } }] : [];
    const dropped: string[] = [];
    const p = project(lesson, course.tool, `${w.project}: ${lesson.title}`);
    // Bỏ bài moov-app không nhận TRƯỚC rồi mới cắt theo trần, để bài lỗi không chiếm chỗ bài tốt phía sau.
    const exercises = importable(lesson.exercises.map((e, i) => exercise(e, `${w.question} ${i + 1}`, false, course.language, course.tool)), w, dropped).slice(0, EXERCISES_PER_LESSON.max);
    const activities = [...theory, ...exercises, ...importable(p ? [p] : [], w, dropped)];
    const notes = [
        ...note(w.review, lesson.needs_review.map((x) => `- ${x}`)),
        ...note(w.missingImages, lesson.images.map((im) => `- ${im.caption}`)),
        ...note(w.dropped, dropped),
    ];
    return { title: cut(lesson.title, 200), kind: "STANDARD", timeLimitMinutes: null, plan: null, examRole: null, teacherNote: notes.length ? cut(notes.join("\n\n"), 8000) : null, activities };
}

/** Bài thi; không còn câu nào moov-app nhận thì bỏ hẳn đề và trả ghi chú cho giáo viên (vì sao mất đề, câu nào bị bỏ). */
function examLesson(test: Test, title: string, role: "CHECKPOINT" | "CERT", tag: string, minutes: number, max: number, w: Words, course: Course, review: string[] = []): { lesson: Json } | { note: string } {
    const dropped: string[] = [];
    const activities = importable(test.questions.map((q, i) => ({ ...exercise(q, `${w.question} ${i + 1}`, true, course.language, course.tool), tag })), w, dropped).slice(0, max);
    const notes = [...note(w.review, review.map((x) => `- ${x}`)), ...note(w.dropped, dropped)];
    if (!activities.length) return { note: [`${title}: ${w.emptyExam}`, ...notes].join("\n\n") };
    return {
        lesson: {
            title: cut(title, 200), kind: "EXAM", timeLimitMinutes: minutes, examRole: role,
            teacherNote: notes.length ? cut(notes.join("\n\n"), 8000) : null,
            exam: { sections: [], rules: role === "CERT" ? CERT_RULES : RULES, draw: { rules: [{ tag, count: activities.length }], all: null } },
            activities,
        },
    };
}

/** Ghi thêm vào teacherNote bài học thường cuối cùng (bài thi bị bỏ không còn chỗ ghi); false nếu `lessons` không có bài học thường. */
function noteOnLastLesson(lessons: Json[], text: string): boolean {
    const last = lessons.filter((l) => l.kind === "STANDARD").at(-1);
    if (last) last.teacherNote = cut([last.teacherNote, text].filter(Boolean).join("\n\n"), 8000);
    return !!last;
}

export function courseToDraft(course: Course, targetCenterId: string, description = ""): Json {
    const w = WORDS[course.language];
    const orphanNotes: string[] = []; // chặng không có bài học thường: ghi chú về bài học thường cuối khoá
    const modules: Json[] = course.stages.map((stage, si) => {
        const lessons = stage.lessons.map((lesson) => standardLesson(lesson, course, w));
        const test = examLesson(stage.stage_test, `${w.stageTest} ${si + 1}`, "CHECKPOINT", `cp${si + 1}`, 15, STAGE_TEST_QUESTIONS.max, w, course);
        if ("lesson" in test) lessons.push(test.lesson);
        else if (!noteOnLastLesson(lessons, test.note)) orphanNotes.push(test.note);
        return { title: cut(stage.title, 200), lessons };
    });
    // Ghi chú cần kiểm của đề chặng / đề chứng chỉ nằm ở cấp khoá (kiểm chéo không gắn được vào bài học): để ở bài thi chứng chỉ.
    const lessonNotes = new Set(course.stages.flatMap((s) => s.lessons.flatMap((l) => l.needs_review)));
    const courseNotes = course.needs_review.filter((x) => !lessonNotes.has(x));
    const cert = examLesson(course.certificate_exam, w.cert, "CERT", "cert", 30, CERT_QUESTIONS.max, w, course, courseNotes);
    if ("lesson" in cert) modules.push({ title: w.certModule, lessons: [cert.lesson] });
    else orphanNotes.push(cert.note);
    for (const n of orphanNotes) noteOnLastLesson(modules.flatMap((m) => m.lessons as Json[]), n);
    // Trần `ACTIVITY_LIMIT` của moov-app: cắt theo số câu ở trên thì tối đa 40 bài × 7 + 20 đề × 10 + 16 = 496; vượt nghĩa là luật POST đã đổi.
    const total = modules.reduce((n, m) => n + (m.lessons as Json[]).reduce((k, l) => k + (l.activities as Json[]).length, 0), 0);
    if (total > 500) throw new Error(`Khoá có ${total} bài tập, quá trần 500 bài tập của moov-app.`);
    return {
        schemaVersion: 1, targetCenterId, title: cut(course.title, 200), description, teachingLanguage: course.language, subject: "CODING",
        levels: [`${course.age_min}-${course.age_max}`], world: null, modules, media: [],
    };
}
