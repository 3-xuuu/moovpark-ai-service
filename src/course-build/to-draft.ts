import { createHash } from "node:crypto";
import type { Course, Exercise, Lesson, Test } from "./schema.js";

/**
 * Khoá do `buildCourse` sinh → bản nháp T1 đúng hợp đồng moov-app (`ImportValidator`, dạng bài `ActivityContent`).
 * Ảnh khối/sân khấu (`lesson.images`) chưa dựng trên server (T8 chờ duyệt): bỏ khỏi bài, ghi chú thích vào `teacherNote` để giáo viên biết chỗ thiếu.
 */
type Json = Record<string, unknown>;

const PROJECT_TYPE = { SCRATCH3: "BLOCK_STAGE", SCRATCHJR: "BLOCK_JR", APPINVENTOR: "APP_BUILDER" } as const;

/** Luật đề như các đề khoá mẫu BE soạn (EX-chang*, EX-cert). */
const RULES = { passScore: 70, maxAttempts: null, waitHours: 0, minLessonsDone: null, requiresMock: false, passMode: "PERCENT", passCount: null, shuffleQuestions: true, shuffleOptions: true, showAnswers: "AFTER_SUBMIT", scoreCounts: "BEST" };
const CERT_RULES = { ...RULES, maxAttempts: 3, waitHours: 24, showAnswers: "AFTER_PASS" };

const WORDS = {
    vi: { theory: "Bài học", project: "Dự án", question: "Câu", stageTest: "Thử thách chặng", cert: "Thi chứng chỉ", certModule: "Chứng chỉ", more: "Thử thêm", step: "Bước", missingImages: "Ảnh chưa dựng (cần thêm tay)", review: "Cần kiểm tra" },
    en: { theory: "Lesson", project: "Project", question: "Question", stageTest: "Stage challenge", cert: "Certificate exam", certModule: "Certificate", more: "Try more", step: "Step", missingImages: "Pictures not drawn yet (add by hand)", review: "Needs review" },
};

const cut = (s: string, n: number) => ([...s].length > n ? [...s].slice(0, n - 1).join("") + "…" : s);
const text = (markdown: string) => ({ type: "TEXT", markdown: cut(markdown, 4000) });
/** Chữ dài → nhiều khối TEXT ≤ 4000 ký tự (trần `Block.Text` của BE), cắt ở ranh đoạn; đoạn đơn quá dài mới bị cắt cụt. */
function texts(markdown: string): { type: string; markdown: string }[] {
    const out: string[] = [];
    for (const para of markdown.split(/\n{2,}/)) {
        const last = out.at(-1);
        if (last !== undefined && [...last].length + [...para].length + 2 <= 4000) out[out.length - 1] = `${last}\n\n${para}`;
        else out.push(para);
    }
    return out.filter((t) => t.trim()).map(text);
}

/** Thứ tự lựa chọn MCQ cố định theo nội dung câu (dựng lại cùng khoá ra cùng bản nháp). */
function shuffled<T>(items: T[], seed: string): T[] {
    const key = (i: number) => createHash("sha256").update(`${seed}\u0000${i}`).digest("hex");
    return items.map((item, i) => ({ item, k: key(i) })).sort((a, b) => a.k.localeCompare(b.k)).map((x) => x.item);
}

function exercise(e: Exercise, title: string, exam: boolean): Json {
    const base = { title: cut(title, 200), points: 10, section: null, hintEnabled: !exam };
    if (e.type === "MCQ") {
        const options = shuffled([{ text: e.answer, correct: true }, ...e.distractors.map((d) => ({ text: d, correct: false }))], e.question);
        return { ...base, type: "MCQ", content: { prompt: [text(e.question)], options: options.map((o, i) => ({ id: "abcdefgh"[i], text: cut(o.text, 300), correct: o.correct })), multiple: false, explanation: null } };
    }
    if (e.type === "FILL_BLANK") {
        return { ...base, type: "FILL_BLANK", content: { text: cut(e.question.replace("___", "{{1}}"), 1000), blanks: [{ answers: [cut(e.answer, 100)], caseSensitive: false }], explanation: null } };
    }
    const items = e.answer.split("\n").map((s) => s.trim()).filter(Boolean).slice(0, 10);
    return { ...base, type: "ORDER", content: { items: items.map((s, i) => ({ id: `s${i + 1}`, text: cut(s, 300) })), explanation: null, prompt: [text(e.question)] } };
}

function project(lesson: Lesson, tool: Course["tool"], title: string): Json | null {
    const r = lesson.rubric;
    if (!r) return null;
    const type = PROJECT_TYPE[tool];
    const prompt = [text(lesson.sample_project?.description ?? lesson.title)];
    let content: Json;
    if (type === "BLOCK_STAGE" && "requiredSprites" in r) {
        // BE Stage.Rubric chỉ nhận event_when… trong requiredEvents; khối mũ bản sao để ở requiredOpcodes (ActivityScorer chấm hai danh sách như nhau).
        const hat = (id: string) => id.startsWith("event_when");
        const rubric = { requiredSprites: r.requiredSprites, requiredOpcodes: [...r.requiredOpcodes, ...r.requiredEvents.filter((id) => !hat(id))], requiredEvents: r.requiredEvents.filter(hat), minBlocks: r.minBlocks, minSprites: 0 };
        content = { prompt, starterMediaId: null, rubric, explanation: null };
    } else if (type === "BLOCK_JR" && "minPages" in r) {
        content = { prompt, starterMediaId: null, rubric: { minSprites: r.minSprites, minPages: r.minPages, requiredOpcodes: r.requiredOpcodes, minBlocks: r.minBlocks }, explanation: null };
    } else if (type === "APP_BUILDER" && "requiredComponents" in r) {
        content = { prompt, design: { components: [] }, blocks: [], rubric: { requiredComponents: r.requiredComponents, requiredEvents: r.requiredEvents, minBlocks: r.minBlocks }, imageMediaIds: [], audioMediaIds: [], explanation: null };
    } else {
        return null;
    }
    return { type, title: cut(title, 200), points: 10, section: null, hintEnabled: true, content };
}

function standardLesson(lesson: Lesson, course: Course, w: (typeof WORDS)["vi"]): Json {
    const steps = lesson.steps.map((s, i) => `${i + 1}. ${s.text}`).join("\n");
    const more = lesson.extensions.map((x) => `- **${x.label}**: ${x.text}`).join("\n");
    const blocks = [...texts(lesson.theory), ...texts(steps), ...(more ? texts(`## ${w.more}\n\n${more}`) : [])].slice(0, 30);
    const activities: Json[] = [{ type: "CONTENT", title: cut(`${w.theory}: ${lesson.title}`, 200), points: 0, section: null, hintEnabled: false, content: { blocks } }];
    lesson.exercises.forEach((e, i) => activities.push(exercise(e, `${w.question} ${i + 1}`, false)));
    const p = project(lesson, course.tool, `${w.project}: ${lesson.title}`);
    if (p) activities.push(p);
    const notes = [
        ...(lesson.needs_review.length ? [`${w.review}:\n${lesson.needs_review.map((x) => `- ${x}`).join("\n")}`] : []),
        ...(lesson.images.length ? [`${w.missingImages}:\n${lesson.images.map((im) => `- ${im.caption}`).join("\n")}`] : []),
    ];
    return { title: cut(lesson.title, 200), kind: "STANDARD", timeLimitMinutes: null, plan: null, examRole: null, teacherNote: notes.length ? cut(notes.join("\n\n"), 8000) : null, activities };
}

function examLesson(test: Test, title: string, role: "CHECKPOINT" | "CERT", tag: string, minutes: number, w: (typeof WORDS)["vi"], review: string[] = []): Json {
    const activities = test.questions.map((q, i) => ({ ...exercise(q, `${w.question} ${i + 1}`, true), tag }));
    return {
        title: cut(title, 200), kind: "EXAM", timeLimitMinutes: minutes, examRole: role,
        teacherNote: review.length ? cut(`${w.review}:\n${review.map((x) => `- ${x}`).join("\n")}`, 8000) : null,
        exam: { sections: [], rules: role === "CERT" ? CERT_RULES : RULES, draw: { rules: [{ tag, count: activities.length }], all: null } },
        activities,
    };
}

export function courseToDraft(course: Course, targetCenterId: string, description = ""): Json {
    const w = WORDS[course.language];
    const modules: Json[] = course.stages.map((stage, si) => ({
        title: cut(stage.title, 200),
        lessons: [
            ...stage.lessons.map((lesson) => standardLesson(lesson, course, w)),
            ...(stage.stage_test.questions.length ? [examLesson(stage.stage_test, `${w.stageTest} ${si + 1}`, "CHECKPOINT", `cp${si + 1}`, 15, w)] : []),
        ],
    }));
    // Ghi chú cần kiểm của đề chặng / đề chứng chỉ nằm ở cấp khoá (kiểm chéo không gắn được vào bài học): để ở bài thi chứng chỉ.
    const lessonNotes = new Set(course.stages.flatMap((s) => s.lessons.flatMap((l) => l.needs_review)));
    const courseNotes = course.needs_review.filter((x) => !lessonNotes.has(x));
    if (course.certificate_exam.questions.length) modules.push({ title: w.certModule, lessons: [examLesson(course.certificate_exam, w.cert, "CERT", "cert", 30, w, courseNotes)] });
    return {
        schemaVersion: 1, targetCenterId, title: cut(course.title, 200), description, teachingLanguage: course.language, subject: "CODING",
        levels: [`${course.age_min}-${course.age_max}`], world: null, modules, media: [],
    };
}
