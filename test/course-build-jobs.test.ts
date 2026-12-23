import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { afterAll, describe, expect, it } from "vitest";
import { DraftStore } from "../src/course-build/draft-store.js";
import { CourseJobs, type JobStatus } from "../src/course-build/jobs.js";
import type { buildCourse } from "../src/course-build/pipeline.js";
import type { Course, CourseSpec, Lesson } from "../src/course-build/schema.js";
import { blankAnswers, courseToDraft } from "../src/course-build/to-draft.js";
import { registerCourseDraftRoutes } from "../src/http/course-drafts.js";

/** Job dựng khoá T2 (POST/GET courses/build) + chuyển khoá sang bản nháp T1 đúng luật `ImportValidator`/`ActivityContent` của moov-app. */
const key = { "x-ai-service-key": process.env.AI_SERVICE_KEY ?? "" };
const CENTER = "6F1C2A9E-4B7D-4E8A-9C3F-1A2B3C4D5E6F";
const spec: CourseSpec = { subject: "programming", tool: "SCRATCH3", language: "vi", age_min: 8, age_max: 12, stages: 1, lessons_min: 1, lessons_max: 1, brief: "Khoá thử" };
const q = (type: "MCQ" | "FILL_BLANK" | "ORDER", question: string, answer: string, distractors: string[] = []) => ({ type, question, answer, distractors, uses: [] });
const lesson: Lesson = {
    number: 1, title: "Mèo nhân bản", new_concepts: [], theory: "Bản sao giúp có nhiều mèo.", steps: [{ text: "Bấm cờ xanh.", image_id: null }],
    images: [{ id: "i1", kind: "stage", caption: "Ba con mèo", source: { description: "ba con mèo" } }],
    exercises: [q("MCQ", "Khối nào tạo bản sao?", "tạo bản sao của", ["nói", "đi"]), q("FILL_BLANK", "Bản sao bắt đầu bằng khối ___.", "khi tôi bắt đầu là một bản sao"), q("ORDER", "Xếp thứ tự", "Bấm cờ\nTạo bản sao\nBản sao nói")],
    extensions: [], sample_project: { description: "Bấm cờ xanh, mèo tạo 3 bản sao; mỗi bản sao nói xin chào.", required_sprites: [] },
    rubric: { requiredSprites: [], requiredOpcodes: ["control_create_clone_of", "looks_say"], requiredEvents: ["event_whenflagclicked", "control_start_as_clone"], minBlocks: 4 },
    needs_review: ["Câu 2 cần xem lại"],
};
const course: Course = {
    subject: "programming", tool: "SCRATCH3", language: "vi", title: "Scratch thử", age_min: 8, age_max: 12,
    stages: [{ title: "Chặng 1", lessons: [lesson], stage_test: { questions: [q("MCQ", "Câu chặng?", "đúng", ["sai"]), q("FILL_BLANK", "Điền ___", "x")] } }],
    certificate_exam: { questions: [q("MCQ", "Câu chứng chỉ?", "đúng", ["sai"])] }, needs_review: ["Câu 2 cần xem lại", "Đề chứng chỉ thiếu câu khó"], publishable: false,
};

const cleanup: (() => Promise<unknown>)[] = [];
afterAll(async () => {
    for (const f of cleanup) await f();
});

async function setup(build: typeof buildCourse, opts: { maxQueued?: number; deadlineMs?: number } = {}) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "jobs-"));
    const store = new DraftStore(dir, 10 * 1024 * 1024, 60_000);
    const jobs = new CourseJobs(store, { maxQueued: opts.maxQueued ?? 3, deadlineMs: opts.deadlineMs ?? 60_000, build });
    const app = Fastify();
    cleanup.push(() => app.close(), () => rm(dir, { recursive: true, force: true }));
    registerCourseDraftRoutes(app, store, jobs);
    const post = (body: object, headers = key) => app.inject({ method: "POST", url: "/api/moov-app/courses/build", headers, payload: body });
    const get = (url: string) => app.inject({ method: "GET", url: `/api/moov-app/courses/build/${url}`, headers: key });
    const until = async (jobId: string, done: (s: JobStatus) => boolean) => {
        for (let i = 0; i < 200; i++) {
            const s = (await get(jobId)).json() as JobStatus;
            if (done(s)) return s;
            await new Promise((r) => setTimeout(r, 5));
        }
        throw new Error(`job ${jobId} never finished`);
    };
    return { store, post, get, until };
}
const built = async () => ({ course, problems: [{ where: "lesson 1", code: "RUBRIC", message: "thiếu", extra: 1 }], usage: { promptTokens: 1, completionTokens: 1, model: "m", calls: 1 }, crossCheck: null });

describe("chuyển khoá sang bản nháp T1", () => {
    it("rubric Stage: khối mũ bản sao sang requiredOpcodes; đề thi bốc đủ câu; ghi chú cần kiểm ở giáo viên", () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- bản nháp là JSON tự do, test chỉ đọc vài trường
        const draft = courseToDraft(course, CENTER.toLowerCase()) as any;
        const [lessonJson, checkpoint] = draft.modules[0].lessons;
        const project = lessonJson.activities.find(a => a.type === "BLOCK_STAGE");
        expect(project.content.rubric).toEqual({ requiredSprites: [], requiredOpcodes: ["control_create_clone_of", "looks_say", "control_start_as_clone"], requiredEvents: ["event_whenflagclicked"], minBlocks: 4, minSprites: 0 });
        const fill = lessonJson.activities.find(a => a.type === "FILL_BLANK");
        expect(fill.content.text).toContain("{{1}}");
        const mcq = lessonJson.activities.find(a => a.type === "MCQ");
        expect(mcq.content.options.map(o => o.id).sort()).toEqual(["a", "b", "c"]);
        expect(mcq.content.options.filter(o => o.correct)).toHaveLength(1);
        expect(lessonJson.teacherNote).toMatch(/Câu 2 cần xem lại[\s\S]*Ba con mèo/);
        expect(checkpoint.exam.draw.rules).toEqual([{ tag: "cp1", count: 2 }]);
        expect(checkpoint.activities.every(a => a.tag === "cp1" && a.hintEnabled === false)).toBe(true);
        const cert = draft.modules[1].lessons[0];
        expect([cert.examRole, cert.teacherNote]).toEqual(["CERT", "Cần kiểm tra:\n- Đề chứng chỉ thiếu câu khó"]);
        expect([draft.subject, draft.levels, draft.media]).toEqual(["CODING", ["8-12"], []]);
    });

    it("bài moov-app không nhận bị bỏ ra và ghi cho giáo viên; rubric bỏ mục trùng; thẻ cần kiểm không tới học sinh", () => {
        const bad: Lesson = {
            ...lesson, number: 2, title: "Bài hỏng", theory: "Mèo đi 10 bước. [CẦN KIỂM TRA: số bước]", needs_review: ["số bước"], images: [],
            exercises: [
                q("ORDER", "Xếp khối", "đi 10 bước\nđi 10 bước\nxoay 90 độ"),
                q("FILL_BLANK", "Lấy ngẫu nhiên từ ___ đến ___.", "1"),
                q("MCQ", "Khối nào?", "Nói", [" nói ", "đi"]),
                q("MCQ", "Khối nào lặp?", "lặp lại"),
                q("FILL_BLANK", "Khối ____ làm mèo nói.", "nói"),
            ],
            rubric: { requiredSprites: ["Mèo", "mèo "], requiredOpcodes: ["looks_say", "looks_say", "control_start_as_clone"], requiredEvents: ["event_whenflagclicked", "control_start_as_clone"], minBlocks: 3 },
        };
        const empty: Lesson = { ...lesson, number: 3, title: "Bài rỗng", theory: "", steps: [], exercises: [], extensions: [], rubric: null, sample_project: null, images: [], needs_review: [] };
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- bản nháp là JSON tự do
        const draft = courseToDraft({ ...course, stages: [{ title: "Chặng 1", lessons: [bad, empty], stage_test: { questions: [q("ORDER", "Xếp", "một dòng")] } }] }, CENTER) as any;
        const [l2, l3] = draft.modules[0].lessons;
        expect(draft.modules[0].lessons).toHaveLength(2);
        expect(l2.activities.map((a: { type: string }) => a.type)).toEqual(["CONTENT", "FILL_BLANK", "BLOCK_STAGE"]);
        expect(l2.activities[1].content.text).toBe("Khối {{1}} làm mèo nói.");
        expect(l2.activities[2].content.rubric).toMatchObject({ requiredSprites: ["Mèo"], requiredOpcodes: ["looks_say", "control_start_as_clone"], requiredEvents: ["event_whenflagclicked"] });
        expect(JSON.stringify(l2.activities)).not.toMatch(/KIỂM TRA/);
        expect(l2.teacherNote).toContain("Cần kiểm tra:\n- số bước");
        expect(l2.teacherNote.split("\n").filter((x: string) => x.startsWith("- Câu"))).toEqual([
            "- Câu 1: Xếp khối (hai dòng giống nhau)",
            "- Câu 2: Lấy ngẫu nhiên từ ___ đến ___. (cần đúng một chỗ trống ___)",
            "- Câu 3: Khối nào? (hai lựa chọn giống nhau)",
            "- Câu 4: Khối nào lặp? (cần 2–8 lựa chọn)",
        ]);
        expect(l3.activities).toEqual([]);
        // Đề chặng chỉ còn câu hỏng: bỏ cả đề, giáo viên đọc lý do ở bài học thường cuối chương.
        expect(l3.teacherNote).toBe("Thử thách chặng 1: bỏ cả bài thi vì không còn câu nào moov-app nhận\n\nBài bỏ ra vì moov-app không nhận (sửa rồi thêm tay):\n- Câu 1: Xếp (cần ít nhất 2 dòng)");
    });

    it("dòng/nhân vật chỉ có thẻ cần kiểm bị gỡ; rubric giữ khối có thật, số trong khoảng moov-app nhận; quá 5 bài tập thì cắt; đề bị bỏ có ghi chú", () => {
        const tagged: Lesson = {
            ...lesson, number: 4, title: "Bài thẻ", images: [], needs_review: [],
            exercises: [
                q("ORDER", "Xếp khối", "Bấm cờ\nĐi 10 bước\n[CẦN KIỂM TRA: có cần khối chờ?]"),
                ...Array.from({ length: 6 }, (_, i) => q("MCQ", `Câu thêm ${i}?`, `đúng ${i}`, [`sai ${i}`])),
            ],
            rubric: { requiredSprites: ["Mèo", "[CẦN KIỂM TRA: tên nhân vật]"], requiredOpcodes: ["looks_say", "say", "looks_sayy"], requiredEvents: ["event_whenFlagClicked", "event_whenflagclicked"], minBlocks: 9999 },
        };
        const crowded: Lesson = {
            ...lesson, number: 5, title: "Bài đông", images: [], needs_review: [], exercises: [],
            rubric: { requiredSprites: Array.from({ length: 11 }, (_, i) => `Nhân vật ${i}`), requiredOpcodes: ["looks_say"], requiredEvents: ["event_whenflagclicked"], minBlocks: 1 },
        };
        const c: Course = {
            ...course, needs_review: ["Đề chứng chỉ thiếu câu khó"],
            stages: [{ title: "Chặng 1", lessons: [tagged, crowded], stage_test: { questions: [q("ORDER", "Xếp", "một dòng")] } }],
            certificate_exam: { questions: [q("MCQ", "Chỉ một lựa chọn?", "đúng")] },
        };
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- bản nháp là JSON tự do
        const draft = courseToDraft(c, CENTER) as any;
        expect(draft.modules).toHaveLength(1);
        const [l4, l5] = draft.modules[0].lessons;
        const types = l4.activities.map((x: { type: string }) => x.type);
        expect(types).toEqual(["CONTENT", "ORDER", "MCQ", "MCQ", "MCQ", "MCQ", "BLOCK_STAGE"]);
        expect(l4.activities[1].content.items.map((i: { text: string }) => i.text)).toEqual(["Bấm cờ", "Đi 10 bước"]);
        expect(l4.activities[6].content.rubric).toEqual({ requiredSprites: ["Mèo"], requiredOpcodes: ["looks_say"], requiredEvents: ["event_whenflagclicked"], minBlocks: 5000, minSprites: 0 });
        expect(l5.activities.map((x: { type: string }) => x.type)).toEqual(["CONTENT"]);
        expect(l5.teacherNote).toMatch(/- Dự án: Bài đông: .* \(rubric quá nhiều mục\)/);
        expect(l5.teacherNote).toContain("Thử thách chặng 1: bỏ cả bài thi vì không còn câu nào moov-app nhận");
        expect(l5.teacherNote).toContain("Thi chứng chỉ: bỏ cả bài thi vì không còn câu nào moov-app nhận\n\nCần kiểm tra:\n- Đề chứng chỉ thiếu câu khó");
    });

    it("rubric ScratchJr / App Inventor: bỏ khối và thành phần không có, kẹp số trong khoảng moov-app nhận", () => {
        const one = (tool: Course["tool"], rubric: Lesson["rubric"]) =>
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- bản nháp là JSON tự do
            (courseToDraft({ ...course, tool, stages: [{ ...course.stages[0]!, lessons: [{ ...lesson, rubric }] }] }, CENTER) as any).modules[0].lessons[0].activities.at(-1);
        expect(one("SCRATCHJR", { requiredOpcodes: ["forward", "fakeop", "forward"], minSprites: 9, minPages: 12, minBlocks: 3 }).content.rubric)
            .toEqual({ minSprites: 8, minPages: 8, requiredOpcodes: ["forward"], minBlocks: 3 });
        expect(one("APPINVENTOR", { requiredComponents: ["Button", "Buton"], requiredEvents: ["Button.Click", "Button.Clik"], minBlocks: 600 }).content.rubric)
            .toEqual({ requiredComponents: ["Button"], requiredEvents: ["Button.Click"], minBlocks: 500 });
    });

    it("lựa chọn MCQ xáo theo câu hỏi (đáp án đúng không luôn ở a), dựng lại ra y hệt", () => {
        const mcqs = Array.from({ length: 6 }, (_, i) => q("MCQ", `Câu hỏi số ${i}?`, `đúng ${i}`, [`sai ${i}a`, `sai ${i}b`, `sai ${i}c`]));
        const c2: Course = { ...course, stages: [{ title: "C", lessons: [{ ...lesson, exercises: mcqs }], stage_test: { questions: [] } }] };
        const correct = () => {
            const acts = (courseToDraft(c2, CENTER) as { modules: { lessons: { activities: { type: string; content: { options?: { id: string; correct: boolean }[] } }[] }[] }[] }).modules[0]!.lessons[0]!.activities;
            return acts.filter((a) => a.type === "MCQ").map((a) => a.content.options!.find((o) => o.correct)!.id);
        };
        const first = correct();
        expect(new Set(first).size).toBeGreaterThan(1);
        expect(correct()).toEqual(first);
    });

    it("prod 22/12: ô điền tên khối gõ được, mục sắp xếp không đánh số, ô khối kiểu [space v] thành chữ", () => {
        const c: Course = {
            ...course, needs_review: [],
            stages: [{
                title: "Chặng 1",
                lessons: [{
                    ...lesson, needs_review: [], images: [],
                    theory: "Kéo khối **Khi bấm phím [space v]** rồi **Xoay phải [15] độ**. Xem [hướng dẫn](https://x.vn).",
                    exercises: [
                        q("FILL_BLANK", "Để lặp một lệnh nhiều lần, em dùng khối ___.", "Lặp lại … lần"),
                        q("FILL_BLANK", "Khối ___ cho nhân vật nói.", "Nói …"),
                        q("ORDER", "Sắp xếp các bước", "1. Kéo khối Khi bấm phím [space]\n2. Kéo khối Xoay phải [15] độ\n3. Nhấn Space"),
                        q("ORDER", "Sắp xếp", "10 bước\n20 bước"),
                    ],
                }],
                stage_test: { questions: [q("MCQ", "Câu?", "đúng", ["sai"])] },
            }],
        };
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- bản nháp là JSON tự do
        const acts = (courseToDraft(c, CENTER) as any).modules[0].lessons[0].activities;
        expect(acts[0].content.blocks[0].markdown).toBe("Kéo khối **Khi bấm phím space** rồi **Xoay phải 15 độ**. Xem [hướng dẫn](https://x.vn).");
        expect(acts[1].content.blanks[0].answers).toEqual(["Lặp lại … lần", "Lặp lại ... lần", "Lặp lại lần", "Lặp lại", "Lap lai … lan", "Lap lai ... lan", "Lap lai lan", "Lap lai"]);
        // Một chữ trước "…" thì không thêm riêng chữ đó ngoài bản bỏ "…" ("Nói" = cả tên khối "Nói …").
        expect(acts[2].content.blanks[0].answers).toEqual(["Nói …", "Nói ...", "Nói", "Noi …", "Noi ...", "Noi"]);
        expect(acts[3].content.items.map((i: { text: string }) => i.text)).toEqual(["Kéo khối Khi bấm phím space", "Kéo khối Xoay phải 15 độ", "Nhấn Space"]);
        expect(acts[4].content.items.map((i: { text: string }) => i.text)).toEqual(["10 bước", "20 bước"]);
        // Review 22/12: đáp án rỗng/chỉ có thẻ cần kiểm → bỏ bài, không sập job; quá 100 ký tự không có biến thể; tên khối khác không được nhận;
        // giờ "8:00" không phải số thứ tự; "[x]", "\\[ x \\]", chú thích link "[1]: url" giữ nguyên.
        const tricky: Course = { ...c, stages: [{ ...c.stages[0]!, lessons: [{ ...c.stages[0]!.lessons[0]!, theory: "- [x] xong\n\n[1]: https://x.vn\n\nCông thức \\[ x \\], $\\sqrt[3]{8}$, danh sách[1]", exercises: [
            q("FILL_BLANK", "Khối ___ ?", ""), q("FILL_BLANK", "Khối ___ ?", "[CẦN KIỂM TRA: tên khối]"), q("FILL_BLANK", "Khối ___ gửi tin rồi chờ.", "Phát tin … và đợi"),
            q("ORDER", "Xếp theo giờ", "8:00 Thức dậy\n9:30 Đi học\n11:15 Ăn trưa"), q("ORDER", "Xếp", "Bước 10 giây\nBước 5 giây"),
        ] }] }] };
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- bản nháp là JSON tự do
        const t = (courseToDraft(tricky, CENTER) as any).modules[0].lessons[0];
        expect(t.activities[0].content.blocks[0].markdown).toBe("- [x] xong\n\n[1]: https://x.vn\n\nCông thức \\[ x \\], $\\sqrt[3]{8}$, danh sách[1]");
        expect(t.activities[3].content.items.map((i: { text: string }) => i.text)).toEqual(["Bước 10 giây", "Bước 5 giây"]);
        expect(t.activities.filter((a: { type: string }) => a.type === "FILL_BLANK")).toHaveLength(1);
        expect(t.activities[1].content.blanks[0].answers).not.toContain("Phát tin");
        expect(t.activities[2].content.items.map((i: { text: string }) => i.text)).toEqual(["8:00 Thức dậy", "9:30 Đi học", "11:15 Ăn trưa"]);
        expect(t.teacherNote).toContain("cần đúng một chỗ trống");
        expect(blankAnswers("a".repeat(120), "vi")).toHaveLength(1);
        expect(blankAnswers(`${"a".repeat(98)}…`, "vi").every((x) => x.length <= 100)).toBe(true);
        // Khoá ScratchJr có khối tên "Lặp lại" riêng: không nhận "Lặp lại" cho khối khác.
        expect(blankAnswers("Lặp lại … lần", "vi", "SCRATCHJR")).not.toContain("Lặp lại");
        // Khoá tiếng Anh: không thêm bản bỏ dấu.
        const en = courseToDraft({ ...c, language: "en" }, CENTER) as { modules: { lessons: { activities: { content: { blanks?: { answers: string[] }[] } }[] }[] }[] };
        expect(en.modules[0]!.lessons[0]!.activities[1]!.content.blanks![0]!.answers).toEqual(["Lặp lại … lần", "Lặp lại ... lần", "Lặp lại lần", "Lặp lại"]);
    });

    it("bỏ bài lỗi rồi mới cắt theo trần; chặng không có bài học thường thì lý do bỏ đề ghi ở bài học thường cuối khoá", () => {
        const good = (n: number, label: string) => Array.from({ length: n }, (_, i) => q("MCQ", `${label} ${i}?`, `đúng ${i}`, [`sai ${i}`]));
        const c: Course = {
            ...course, needs_review: [],
            stages: [
                { title: "Chặng 1", lessons: [{ ...lesson, needs_review: [], images: [], exercises: [q("MCQ", "Một lựa chọn?", "đúng"), ...good(5, "Câu tốt")] }], stage_test: { questions: [q("MCQ", "Một lựa chọn?", "đúng"), ...good(10, "Câu đề")] } },
                { title: "Chặng 2", lessons: [], stage_test: { questions: [q("ORDER", "Xếp", "một dòng")] } },
            ],
        };
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- bản nháp là JSON tự do
        const draft = courseToDraft(c, CENTER) as any;
        const [l1, test1] = draft.modules[0].lessons;
        expect(l1.activities.filter((a: { type: string }) => a.type === "MCQ").map((a: { title: string }) => a.title)).toEqual(["Câu 2", "Câu 3", "Câu 4", "Câu 5", "Câu 6"]);
        expect(test1.activities).toHaveLength(10);
        expect(test1.teacherNote).toContain("- Câu 1: Một lựa chọn? (cần 2–8 lựa chọn)");
        expect(draft.modules[1].lessons).toEqual([]);
        expect(l1.teacherNote).toContain("Thử thách chặng 2: bỏ cả bài thi vì không còn câu nào moov-app nhận");
    });
});

describe("job dựng khoá (POST/GET courses/build)", () => {
    it("dựng nền rồi ra bản nháp moov-app kéo được bằng draftId", async () => {
        const { post, get, until } = await setup(built);
        const res = await post({ targetCenterId: CENTER, description: "Mô tả", spec });
        expect(res.statusCode).toBe(202);
        const { job_id } = res.json() as JobStatus;
        const done = await until(job_id, (s) => s.status === "done");
        expect(done).toMatchObject({ draft_id: `${job_id}:v1`, version: 1, publishable: false, needs_review: course.needs_review, error: null });
        expect(done.problems).toEqual([{ where: "lesson 1", code: "RUBRIC", message: "thiếu" }]);
        const draft = (await get(`${job_id}/draft?version=1`)).json();
        expect([draft.draftId, draft.targetCenterId, draft.description]).toEqual([`${job_id}:v1`, CENTER.toLowerCase(), "Mô tả"]);
    });

    it("một job chạy, hàng chờ đầy thì 429 BUSY; job lỗi / quá hạn báo rõ, job sau vẫn chạy", async () => {
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        let calls = 0;
        const build = (async (_spec, options) => {
            calls++;
            if (calls === 1) await gate;
            if (calls === 2) throw new Error("model hỏng");
            if (calls === 3) await new Promise((_r, reject) => options?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
            return built();
        }) as typeof buildCourse;
        const { post, get, until } = await setup(build, { maxQueued: 2, deadlineMs: 50 });
        const ids = [];
        for (let i = 0; i < 3; i++) ids.push(((await post({ targetCenterId: CENTER, spec })).json() as JobStatus).job_id);
        expect((await get(ids[0]!)).json().status).toBe("running");
        expect((await get(ids[1]!)).json().status).toBe("queued");
        const busy = await post({ targetCenterId: CENTER, spec });
        expect([busy.statusCode, busy.json().error.code]).toEqual([429, "BUSY"]);
        release();
        expect((await until(ids[0]!, (s) => s.status !== "running")).status).toBe("done");
        expect((await until(ids[1]!, (s) => s.status === "failed")).error).toEqual({ code: "BUILD_FAILED", message: "Không dựng được khoá: model hỏng" });
        expect((await until(ids[2]!, (s) => s.status === "failed")).error?.code).toBe("DEADLINE");
    });

    it("kho đầy → lỗi rõ để báo giáo viên; khởi động lại vẫn đọc được job đã xong; chặn body sai và thiếu khoá", async () => {
        const { store, post, get, until } = await setup(built);
        const { job_id } = (await post({ targetCenterId: CENTER, spec })).json() as JobStatus;
        await until(job_id, (s) => s.status === "done");
        const fresh = new CourseJobs(store, { maxQueued: 3, deadlineMs: 1000, build: built });
        expect(await fresh.status(job_id)).toMatchObject({ status: "done", draft_id: `${job_id}:v1`, version: 1, created_at: null });
        expect(await fresh.status("cb_khong_co")).toBeNull();
        expect((await get("cb_khong_co")).json().error.code).toBe("JOB_NOT_FOUND");

        const tiny = new DraftStore(store.dir, 10, 60_000);
        const full = new CourseJobs(tiny, { maxQueued: 3, deadlineMs: 1000, build: built });
        const job = full.start({ targetCenterId: CENTER.toLowerCase(), description: "", spec });
        for (let i = 0; i < 200 && job.status !== "failed"; i++) await new Promise((r) => setTimeout(r, 5));
        expect(job.error?.code).toBe("STORAGE_FULL");
        expect(job.error?.message).toBe("Máy chủ đang đầy, dựng lại sau.");

        expect((await post({ targetCenterId: "not-a-uuid", spec })).statusCode).toBe(400);
        expect((await post({ targetCenterId: CENTER, spec: { ...spec, age_min: 13 } })).json().error.message).toMatch(/age_min/);
        expect((await post({ targetCenterId: CENTER, spec: { ...spec, tool: "PYTHON" } })).statusCode).toBe(400);
        expect((await post({ targetCenterId: CENTER, spec }, { "x-ai-service-key": "sai" })).statusCode).toBe(401);
    });

    it("brief tới model đã che SĐT/email; thông số không dựng được khoá moov-app nhận thì 400", async () => {
        let seen = "";
        const build = (async (s) => {
            seen = s.brief;
            return built();
        }) as typeof buildCourse;
        const { post, until } = await setup(build);
        const { job_id } = (await post({ targetCenterId: CENTER, spec: { ...spec, brief: "Giáo trình của cô Lan, hỏi qua 0912 345 678 hoặc lan.nguyen@truong.edu.vn" } })).json() as JobStatus;
        await until(job_id, (s) => s.status === "done");
        expect(seen).toContain("Giáo trình của cô Lan");
        expect(seen).not.toMatch(/0912|345 678|lan\.nguyen|truong\.edu/);
        for (const bad of [{ stages: 3, lessons_min: 1, lessons_max: 2 }, { lessons_max: 41 }]) {
            expect((await post({ targetCenterId: CENTER, spec: { ...spec, ...bad } })).statusCode).toBe(400);
        }
    });

    it("Khối 1 (T5): che SĐT trong yêu cầu/lỗi phải sửa; chặn số bài mỗi chặng lệch, đề bốc nhiều hơn số câu, khoá chắc chắn quá 500 bài tập; trả báo cáo", async () => {
        let seen: CourseSpec | undefined;
        const build = (async (s) => {
            seen = s;
            return { ...(await built()), report: "# Báo cáo" };
        }) as typeof buildCourse;
        const { post, until } = await setup(build);
        const khoi1 = { ...spec, requirements: ["Gọi cô Lan 0912 345 678 khi cần"], fix_list: ["Bài 3 thiếu hình, báo lan.nguyen@truong.edu.vn"], device: "máy tính bảng" };
        const { job_id } = (await post({ targetCenterId: CENTER, spec: khoi1 })).json() as JobStatus;
        expect((await until(job_id, (s) => s.status === "done")).report).toBe("# Báo cáo");
        expect(JSON.stringify(seen)).not.toMatch(/0912|lan\.nguyen/);
        expect(seen?.fix_list?.[0]).toContain("Bài 3 thiếu hình");
        const large = { ...spec, stages: 10, lessons_min: 40, lessons_max: 40 };
        const res = await post({ targetCenterId: CENTER, spec: large });
        expect([res.statusCode, res.json().error.code]).toEqual([400, "COURSE_TOO_LARGE"]);
        expect((await post({ targetCenterId: CENTER, spec: { ...spec, stages: 1, lessons_min: 3, lessons_max: 3, lessons_per_stage: 2 } })).statusCode).toBe(400);
        expect((await post({ targetCenterId: CENTER, spec: { ...spec, exams: { checkpoint_questions: 8, checkpoint_draw: 9 } } })).statusCode).toBe(400);
        // Ngoài trần schema (đề chặng ≤ 20 câu, thi thử bốc ≤ 50 cho vừa 50 bài tập/bài học của moov-app).
        expect((await post({ targetCenterId: CENTER, spec: { ...spec, exams: { checkpoint_questions: 30 } } })).statusCode).toBe(400);
        expect((await post({ targetCenterId: CENTER, spec: { ...spec, exams: { mock2_draw: 60 } } })).statusCode).toBe(400);
        // 20 chặng → đề chứng chỉ 21 luật bốc (moov-app tối đa 20).
        const many = await post({ targetCenterId: CENTER, spec: { ...spec, stages: 20, lessons_min: 20, lessons_max: 20 } });
        expect([many.statusCode, many.json().error.message]).toEqual([400, expect.stringContaining("tối đa 19")]);
    });
});
