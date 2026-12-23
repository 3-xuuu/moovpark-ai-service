import { beforeEach, describe, expect, it, vi } from "vitest";
import { Value } from "@sinclair/typebox/value";
import { BLOCK_LABELS as COURSE_BLOCK_NAMES } from "../src/blocks/index.js";
import { buildCourse, keepGood } from "../src/course-build/pipeline.js";
import { Course } from "../src/course-build/schema.js";
import { checkCourse } from "../src/course-build/check.js";
import { courseToDraft } from "../src/course-build/to-draft.js";

const fake = vi.hoisted(() => ({ streamChat: vi.fn(), queue: [] as string[], calls: [] as { messages: { role: string; content: unknown }[] }[] }));
vi.mock("../src/llm/gateway.js", () => ({ streamChat: fake.streamChat }));

// Đề chặng 6 câu, chứng chỉ 1 đề thực hành: dữ liệu giả ngắn (mặc định khoá mẫu là 15 câu, 3 đề).
const spec = { subject: "programming" as const, tool: "SCRATCH3" as const, language: "vi" as const, age_min: 8, age_max: 11, stages: 2, lessons_min: 3, lessons_max: 3, brief: "Khóa Scratch 3 đứng thay.", exams: { checkpoint_questions: 6, checkpoint_draw: 5, cert_practicals: 1 } };
const question = (uses: string[], taughtIn?: number) => ({ type: "MCQ", question: "Chọn câu trả lời đúng.", answer: "A", distractors: ["B", "C"], uses, explanation: "Vì A đúng.", ...(taughtIn ? { taught_in: taughtIn, difficulty: "easy" } : {}) });
const lesson = (theory: string, uses: string[], step = "Khi bấm cờ xanh, em thực hành với khối.", imageOpcode = "event_whenflagclicked") => ({
    story: "Hôm nay em làm một hoạt cảnh nhỏ.", goals: ["Em ghép được khối mới.", "Em chạy được dự án."], parent_note: "Ba mẹ xem em bấm cờ xanh.", read_aloud: "",
    theory, steps: Array.from({ length: 4 }, () => ({ text: step, image_id: "blocks-1" })),
        images: [{ id: "blocks-1", kind: "blocks", caption: "Khối mẫu", source: { dsl: { scripts: [[{ opcode: imageOpcode }]] } } }],
    exercises: Array.from({ length: 3 }, () => question(uses)), extensions: [{ text: "Thử thêm theo ý tưởng riêng.", uses: [] }], sample_project: null, rubric: null, needs_review: [],
});
const flagRubric = { requiredEvents: ["event_whenflagclicked"], requiredOpcodes: ["motion_movesteps"], requiredSprites: [], minBlocks: 2 };
const practice = (rubric: unknown = flagRubric, task = "Bấm cờ xanh, nhân vật di chuyển.") => ({ title: "Màn chào", task, levels: { good: "Chạy đúng và đẹp.", pass: "Chạy đúng.", retry: "Chưa chạy." }, rubric, needs_review: [] });
/** Lượt chặng: đề CHECKPOINT (câu dạy ở bài `taughtIn`) + Thực hành chặng. */
const stageCall = (uses = ["event_whenflagclicked"], taughtIn = 1, rubric: unknown = flagRubric, task?: string) => ({ checkpoint: { questions: Array.from({ length: 6 }, () => question(uses, taughtIn)) }, practice: practice(rubric, task) });
const finalCall = (rubric: unknown = flagRubric, task = "Bấm cờ xanh, nhân vật di chuyển.", practicals = 1) => ({
    cert_practicals: Array.from({ length: practicals }, (_, i) => ({ title: `Đề ${i + 1}`, task, teacher_criteria: "Ý tưởng rõ, chạy đúng.", rubric })),
    capstone: { title: "Trò chơi của em", task, criteria: ["Ý tưởng", "Kỹ thuật", "Sáng tạo", "Trình bày"].map((name) => ({ name, description: `${name} tốt.` })), rubric }, needs_review: [],
});
const stageTest = () => stageCall();
const serialize = (value: unknown) => JSON.stringify(value);
const validPlan = {
    title: "Scratch vui học", description: "Em làm hoạt cảnh có chuyển động và lời thoại.", promises: [{ text: "Làm hoạt cảnh có lời thoại", lessons: [3] }], stages: [
        { title: "Làm quen", lessons: [{ title: "Cờ xanh", new_concepts: ["event_whenflagclicked"], review: [], project: "Mèo chào", difficulty: 1 }, { title: "Chuyển động", new_concepts: ["motion_movesteps"], review: ["event_whenflagclicked"], project: "Mèo đi", difficulty: 2 }] },
        { title: "Kể chuyện", lessons: [{ title: "Lời thoại", new_concepts: ["looks_say"], review: ["motion_movesteps"], project: "Mèo nói", difficulty: 2 }] },
    ],
};

describe("buildCourse pipeline", () => {
    beforeEach(() => {
        fake.queue = [];
        fake.calls = [];
        fake.streamChat.mockReset().mockImplementation(async (params: { purpose?: string; messages: { role: string; content: unknown }[] }) => {
            // Lượt kiểm chéo T11 có test riêng (course-crosscheck.test.ts): ở đây luôn trả "không có lỗi".
            if (params.purpose === "course-crosscheck") return { content: "{\"issues\":[]}", usage: { promptTokens: 5, completionTokens: 2 }, model: "mock-check" };
            fake.calls.push(params);
            const content = fake.queue.shift();
            if (content === undefined) throw new Error("mock response queue empty");
            return { content, usage: { promptTokens: 10, completionTokens: 4 }, model: "mock-course" };
        });
    });

    it("checks and retries each part, keeps the best final lesson, labels concepts server-side", async () => {
        fake.queue.push(
            serialize({ ...validPlan, stages: [{ title: "Làm quen", lessons: [{ title: "Quá nhiều", new_concepts: ["event_whenflagclicked", "motion_movesteps", "looks_say"] }, validPlan.stages[0]!.lessons[1]!] }, validPlan.stages[1]!] }),
            serialize(validPlan),
            serialize(lesson("[CẦN KIỂM TRA: kiểm tra tên âm thanh]", ["event_whenflagclicked"])),
            serialize(lesson("Luyện chuyển động.", ["control_repeat"])),
            serialize(lesson("[NEEDS REVIEW: verify the asset]", ["event_whenflagclicked", "motion_movesteps"])),
            serialize(lesson("Bài luyện lời thoại.", ["control_repeat"])),
            serialize(lesson("Bài luyện lời thoại.", ["control_repeat"])),
            serialize(lesson("Bài luyện lời thoại.", ["control_repeat"])),
            serialize(stageTest()), serialize(stageTest()), serialize(finalCall()),
        );

        const result = await buildCourse(spec, { concurrency: 1 });
        expect(fake.queue).toHaveLength(0);
        expect(Value.Check(Course, result.course)).toBe(true);
        expect(result.course.stages.map((stage) => stage.lessons.length)).toEqual([2, 1]);
        expect(result.course.stages[0]!.lessons[0]!.new_concepts[0]!.labels).toEqual(COURSE_BLOCK_NAMES["event_whenflagclicked"]);
        expect(result.course.stages[0]!.lessons[0]!.extensions[0]!.label).toBe("Tuỳ chọn – không có trong bài kiểm tra");
        expect(result.course.stages[0]!.lessons[0]!.needs_review).toEqual([]);
        expect(result.course.needs_review).toEqual(["[CẦN KIỂM TRA: kiểm tra tên âm thanh]", "[NEEDS REVIEW: verify the asset]"]);
        expect(result.course.publishable).toBe(false);
        expect(result.problems.some((problem) => problem.code === "UNTAUGHT" && problem.where === "lesson 3, exercise 1")).toBe(true);
        expect(result.usage).toEqual({ promptTokens: 110, completionTokens: 44, model: "mock-course", calls: 11 });
        expect(fake.calls.some((call) => call.messages.some((message) => typeof message.content === "string" && message.content.includes("lesson 3, exercise 1 uses control_repeat")))).toBe(true);
    });

    it("cross-checks by default and tags the lesson; crossCheck:false skips it", async () => {
        const fill = () => fake.queue.push(serialize(validPlan),
            serialize(lesson("Luyện cờ xanh.", ["event_whenflagclicked"])),
            serialize(lesson("Luyện chuyển động.", ["event_whenflagclicked", "motion_movesteps"])),
            serialize(lesson("Bài luyện lời thoại.", ["looks_say"])),
            serialize(stageTest()), serialize(stageTest()), serialize(finalCall()));
        const checked: string[] = [];
        const base = fake.streamChat.getMockImplementation()!;
        fake.streamChat.mockImplementation(async (params: { purpose?: string; messages: { content: unknown }[] }) => {
            if (params.purpose !== "course-crosscheck") return base(params);
            const body = String(params.messages[1]!.content);
            checked.push(body);
            const issues = body.includes('"where":"lesson 2"') ? [{ item: "THEORY", kind: "INVENTED", quote: "Luyện chuyển động", reason: "Khối này không có trong công cụ." }] : [];
            return { content: JSON.stringify({ issues }), usage: { promptTokens: 5, completionTokens: 2 }, model: "mock-check" };
        });
        fill();
        const result = await buildCourse(spec, { concurrency: 1 });
        expect(checked.length).toBeGreaterThan(0);
        expect(result.crossCheck?.issues).toHaveLength(1);
        expect(result.course.stages[0]!.lessons[1]!.needs_review[0]).toMatch(/^\[CẦN KIỂM TRA: lesson 2, THEORY/u);
        expect(result.course.publishable).toBe(false);
        checked.length = 0;
        fill();
        const skipped = await buildCourse(spec, { concurrency: 1, crossCheck: false });
        expect(checked).toEqual([]);
        expect(skipped.crossCheck).toBeNull();
    });

    it("builds Scratch 3 and ScratchJr with the same pipeline and tool-specific concepts", async () => {
        const run = async (tool: "SCRATCH3" | "SCRATCHJR", event: string, move: string, say: string) => {
            const rubric = { requiredEvents: [event], requiredOpcodes: [move], requiredSprites: [], minBlocks: 2 };
            const task = "Bấm cờ xanh, nhân vật di chuyển.";
            fake.queue.push(
                serialize({ title: "Khóa vui", description: "Bé làm nhân vật di chuyển và nói.", promises: [{ text: "Nhân vật biết nói", lessons: [3] }], stages: [
                    { title: "Bắt đầu", lessons: [{ title: "Bắt đầu", new_concepts: [event], review: [], project: "Chào", difficulty: 1 }, { title: "Di chuyển", new_concepts: [move], review: [event], project: "Đi", difficulty: 1 }] },
                    { title: "Kể chuyện", lessons: [{ title: "Nói", new_concepts: [say], review: [move], project: "Nói", difficulty: 2 }] },
                ] }),
                serialize(lesson("Làm quen.", [event], undefined, event)),
                serialize({ ...lesson("Bấm cờ xanh rồi di chuyển nhé.", [event, move], undefined, event), sample_project: { description: "Bấm cờ xanh, nhân vật di chuyển.", required_sprites: [] },
                    rubric: { requiredEvents: [event], requiredOpcodes: [move], requiredSprites: [], minBlocks: 2 } }),
                serialize(lesson("Kể chuyện nhé.", [event, say], undefined, event)),
                serialize(stageCall([event], 1, rubric, task)), serialize(stageCall([event, move], 2, rubric, task)), serialize(finalCall(rubric, task)),
            );
            const result = await buildCourse({ ...spec, tool, age_min: 5, age_max: 7 }, { concurrency: 1 });
            expect(Value.Check(Course, result.course)).toBe(true);
            expect(result.problems).toEqual([]);
            expect(result.course.tool).toBe(tool);
            expect(result.course.stages[0]!.lessons[0]!.new_concepts[0]!.labels.vi).not.toBe(event);
            return result;
        };

        const stage = await run("SCRATCH3", "event_whenflagclicked", "motion_movesteps", "looks_say");
        const jr = await run("SCRATCHJR", "onflag", "forward", "say");
        expect(stage.course.tool).toBe("SCRATCH3");
        expect(jr.course.stages[0]!.lessons[1]!.new_concepts[0]!.labels.vi).toBe("Đi sang phải");
        // Rubric ScratchJr theo khuôn chung (onflag ở requiredEvents) được code gộp về requiredOpcodes, đúng dạng moov-app chấm.
        expect(jr.course.stages[0]!.lessons[1]!.rubric).toEqual({ requiredOpcodes: ["onflag", "forward"], minSprites: 1, minPages: 1, minBlocks: 2 });
        expect(stage.course.stages[0]!.lessons[1]!.rubric).toMatchObject({ requiredEvents: ["event_whenflagclicked"], requiredOpcodes: ["motion_movesteps"] });
        expect(fake.calls.some((call) => call.messages.some((message) => typeof message.content === "string" && message.content.includes('"tool":"ScratchJr"')))).toBe(true);
    });

    it("builds App Inventor with the shared pipeline and checks its rubric and screenshot rules", async () => {
        const appSpec = { ...spec, tool: "APPINVENTOR" as const, age_min: 11, age_max: 15, stages: 1, lessons_min: 2, lessons_max: 2 };
        const appLesson = (theory: string, uses: string[], conceptText: string, rubric: unknown = null) => ({
            theory,
            steps: Array.from({ length: 4 }, () => ({ text: conceptText, image_id: "editor" })),
            images: [{ id: "editor", kind: "screenshot", caption: "Editor", source: { scenario: "Show the Khối tab and the component event handler." } }],
            exercises: Array.from({ length: 3 }, () => question(uses)),
            extensions: [], sample_project: null, rubric, needs_review: [],
            story: "Em làm ứng dụng đầu tiên.", goals: ["Em thêm được nút.", "Em bấm được nút."], parent_note: "Ba mẹ xem em thêm nút.",
        });
        const appRubric = { requiredComponents: ["Button"], requiredEvents: ["Button.Click"], minBlocks: 2 };
        const appTask = "Thêm Button ở tab Thiết kế rồi dùng sự kiện Button.Click ở tab Khối.";
        fake.queue.push(
            serialize({ title: "Ứng dụng đầu tiên", description: "Em làm ứng dụng có nút bấm.", promises: [{ text: "Ứng dụng có nút bấm", lessons: [2] }], stages: [{ title: "Nút bấm", lessons: [
                { title: "Thành phần", new_concepts: ["Button"], review: [], project: "Nút", difficulty: 1 }, { title: "Sự kiện", new_concepts: ["Button.Click"], review: ["Button"], project: "Bấm nút", difficulty: 2 },
            ] }] }),
            serialize(appLesson("Thành phần Button tạo nút trên màn hình.", ["Button"], "Thêm Button ở tab Thiết kế.")),
            serialize(appLesson("Button.Click xử lý thao tác bấm nút.", ["Button", "Button.Click"], "Dùng sự kiện Button.Click ở tab Khối.", { requiredComponents: ["Button"], requiredEvents: ["Button.Click"], minBlocks: 2 })),
            serialize(stageCall(["Button.Click"], 2, appRubric, appTask)),
            serialize(finalCall(appRubric, appTask)),
        );
        const result = await buildCourse(appSpec, { concurrency: 1 });
        expect(fake.queue).toHaveLength(0);
        expect(Value.Check(Course, result.course)).toBe(true);
        expect(result.problems).toEqual([]);
        expect(result.course.tool).toBe("APPINVENTOR");
        expect(result.course.stages[0]!.lessons[1]!.rubric).toEqual({ requiredComponents: ["Button"], requiredEvents: ["Button.Click"], minBlocks: 2 });
        expect(fake.calls.some((call) => call.messages.some((message) => typeof message.content === "string" && message.content.includes("course-programming-appinventor-v1")))).toBe(true);
        expect(result.course.stages[0]!.practice?.rubric).toEqual(appRubric);

        const second = result.course.stages[0]!.lessons[1]!;
        second.rubric = { requiredComponents: [], requiredEvents: ["Button.Click"], minBlocks: 2 };
        second.images = [{ id: "editor", kind: "blocks", caption: "Not an App screenshot", source: { dsl: { scripts: [[{ opcode: "ws_if" }]] } } }];
        const problems = checkCourse(result.course, appSpec);
        expect(problems.find((problem) => problem.code === "RUBRIC")?.message).toContain("Button is not in requiredComponents");
        expect(problems.some((problem) => problem.code === "IMAGE_TEXT" && problem.message.includes("must reference a screenshot"))).toBe(true);
    });

    it("Khối 1 + nguồn riêng (T5) → khoá đủ cấu trúc khoá mẫu (T3): lỗi phải sửa, bài tìm lỗi, lời đọc phụ huynh, chặng cuối, báo cáo", async () => {
        const old = `Bài 1. Làm quen sân khấu\n${"Mèo đứng giữa sân khấu và chào các bạn. ".repeat(12)}\n[ẢNH img-1]\nLiên hệ cô Lan 0912 345 678.\n\nBài 2. Lời thoại\n${"Mèo nói xin chào rồi đi vài bước. ".repeat(14)}`;
        const khoi1 = {
            ...spec, parent_read_aloud: true, min_debug_lessons: 1, fix_list: ["Bài 3 hỏi khối chưa dạy"], requirements: ["Đề bài ngắn."],
            source: { text: old, images: [{ source_ref: "img-1", description: "Mèo cam đứng giữa sân khấu. Biển ghi: gọi 0987 654 321" }] },
        };
        const planned = {
            ...validPlan, fixes: [{ item: 1, how: "Dạy khối nói ở bài 3 trước khi hỏi.", lessons: [3] }],
            stages: [
                { ...validPlan.stages[0]!, lessons: [{ ...validPlan.stages[0]!.lessons[0]!, source_blocks: [1, 1] }, validPlan.stages[0]!.lessons[1]!] },
                { ...validPlan.stages[1]!, lessons: [{ ...validPlan.stages[1]!.lessons[0]!, kind: "debug" }] },
            ],
        };
        const withRead = (value: ReturnType<typeof lesson>) => ({ ...value, read_aloud: "Ba mẹ đọc: con bấm lá cờ xanh nhé." });
        fake.queue.push(
            serialize(validPlan), serialize(planned),
            serialize(withRead(lesson("Luyện cờ xanh.", ["event_whenflagclicked"]))),
            serialize(withRead(lesson("Luyện chuyển động.", ["event_whenflagclicked", "motion_movesteps"]))),
            serialize(withRead(lesson("Tìm lỗi lời thoại.", ["looks_say"]))),
            serialize(stageCall()), serialize(stageCall(["looks_say"], 3)), serialize({ ...finalCall(), capstone: { ...finalCall().capstone, title: "Dự án tốt nghiệp: Trò chơi của em" } }),
        );
        const result = await buildCourse(khoi1, { concurrency: 1, crossCheck: false });
        expect(result.problems).toEqual([]);
        const text = (i: number) => fake.calls[i]!.messages.map((m) => String(m.content)).join("\n");
        // Lượt 1 thiếu cách sửa mục LỖI PHẢI SỬA → sinh lại kèm lỗi cụ thể; giáo trình chỉ ở dạng khối có nhãn, SĐT đã che.
        expect(text(1)).toContain("Fix item 1");
        expect(text(0)).toContain("[#1] Bài 1. Làm quen sân khấu");
        expect(text(0)).not.toContain("0912");
        expect(text(0)).toContain('at least 1 lessons with kind \\"debug\\"'.replace(/\\\\/g, "\\").replace(/\\"/g, '"'));
        const lesson1 = text(2);
        expect(lesson1).toContain("source_excerpt");
        expect(lesson1).toContain("[ẢNH img-1: Mèo cam đứng giữa sân khấu. Biển ghi: gọi [phone]]");
        expect(lesson1).not.toContain("0987");
        expect(lesson1).toContain("Include read_aloud.");
        expect(text(4)).toContain("find-and-fix-the-bug lesson");
        expect(text(4)).toContain("Dạy khối nói ở bài 3");
        const course = result.course;
        expect(course.stages[0]!.lessons[0]!.source_range).toEqual({ start: 0, end: expect.any(Number) });
        expect(course.stages[1]!.lessons[0]!.kind).toBe("debug");
        expect(course.fixes).toEqual([{ item: 1, how: "Dạy khối nói ở bài 3 trước khi hỏi.", lessons: [3], problem: "Bài 3 hỏi khối chưa dạy" }]);
        expect(course.exams).toMatchObject({ checkpoint_questions: 6, checkpoint_draw: 5, cert_practicals: 1, requires_mock: true });
        expect(result.report).toContain("## LỖI PHẢI SỬA (Khối 1) → đã sửa ở đâu");
        expect(result.report).toContain("Dạy khối nói ở bài 3 trước khi hỏi. (bài 3)");
        expect(result.report).toContain("Làm hoạt cảnh có lời thoại → bài 3");
        expect(result.report).toContain("Số câu hỏi thứ chưa dạy: 0.");
        expect(result.report).toContain("- Dự án tốt nghiệp: Trò chơi của em.");

        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- bản nháp là JSON tự do
        const draft = courseToDraft(course, "6f1c2a9e-4b7d-4e8a-9c3f-1a2b3c4d5e6f") as any;
        expect(draft.description).toBe(validPlan.description);
        const [m1, , last] = draft.modules;
        expect(m1.lessons.map((l: { title: string }) => l.title)).toEqual(["Cờ xanh", "Chuyển động", "Thực hành chặng 1: Màn chào", "Thử thách chặng 1"]);
        const card = m1.lessons[0].activities[0].content.blocks.map((b: { markdown: string }) => b.markdown).join("\n");
        for (const h of ["## Em sẽ làm được gì", "## Mục tiêu", "## Khối mới và phần ôn lại", "## Lý thuyết", "## Hướng dẫn từng bước", "## Thử thách mở rộng", "## Lời đọc cho phụ huynh"]) expect(card).toContain(h);
        expect(m1.lessons[0].activities[1].content.explanation).toBe("Vì A đúng.");
        expect(m1.lessons[0].teacherNote).toContain("Ghi chú cho phụ huynh và giáo viên:\nBa mẹ xem em bấm cờ xanh.");
        expect(m1.lessons[2].activities[0].content.prompt.map((b: { markdown: string }) => b.markdown).join("\n")).toMatch(/Đạt tốt[\s\S]*\*\*Máy kiểm:\*\* có các khối "Khi bấm vào cờ xanh", "Di chuyển … bước"; ít nhất 2 khối\./u);
        const checkpoint = m1.lessons[3];
        expect(checkpoint.exam.draw.rules).toEqual([{ tag: "cp1", count: 5 }]);
        expect(checkpoint.activities[0].meta).toEqual({ teachesAt: 1, difficulty: "easy", spare: false });
        expect(checkpoint.activities[5].meta.spare).toBe(true);
        expect(last.title).toBe("Chặng 3: Thi thử và tốt nghiệp");
        expect(last.lessons.map((l: { examRole: string | null; capstone?: boolean }) => l.examRole ?? (l.capstone ? "CAPSTONE" : "?"))).toEqual(["MOCK", "MOCK", "CERT", "CAPSTONE"]);
        const [mock1, mock2, cert] = last.lessons;
        expect(mock1.exam.draw.rules).toEqual([{ tag: "c1", count: 6 }]);
        expect(mock2.exam.draw.rules).toEqual([{ tag: "c1", count: 6 }, { tag: "c2", count: 6 }]);
        expect(cert.exam.sections).toEqual([{ name: "Phần A: Lý thuyết", minutes: 30 }, { name: "Phần B: Thực hành", minutes: 45 }]);
        expect(cert.exam.draw.rules).toEqual([{ tag: "c1", count: 6 }, { tag: "c2", count: 6 }, { tag: "th", count: 1 }]);
        expect(cert.exam.rules).toMatchObject({ requiresMock: true, minLessonsDone: 2, maxAttempts: 3, showAnswers: "AFTER_PASS" });
        expect(cert.timeLimitMinutes).toBe(75);
        const practical = cert.activities.find((a: { tag: string }) => a.tag === "th");
        expect(practical).toMatchObject({ type: "BLOCK_STAGE", points: 100, section: "Phần B: Thực hành", hintEnabled: false });
        expect(practical.content.prompt.map((b: { markdown: string }) => b.markdown).join("\n")).toContain("**Máy chấm (30 điểm):**");
        expect(cert.activities.filter((a: { section: string }) => a.section === "Phần A: Lý thuyết").every((a: { hintEnabled: boolean }) => !a.hintEnabled)).toBe(true);
        expect(last.lessons[3]).toMatchObject({ kind: "STANDARD", capstone: true, title: "Dự án tốt nghiệp: Trò chơi của em" });
        expect(last.lessons[3].activities[0].points).toBe(100);
        const renamed = courseToDraft({ ...course, final: { ...course.final!, capstone: { ...course.final!.capstone, title: "Dự án Tốt nghiệp: Game của em" } } }, "6f1c2a9e-4b7d-4e8a-9c3f-1a2b3c4d5e6f") as any; // eslint-disable-line @typescript-eslint/no-explicit-any
        expect(renamed.modules.at(-1).lessons.at(-1).title).toBe("Dự án tốt nghiệp: Game của em");

        // Cỡ mặc định Khối 1 (4 chặng × 15 câu, 3 đề thực hành): mỗi bài học ≤ 50 bài tập, mỗi đề ≤ 20 luật bốc (moov-app từ chối cả khoá nếu vượt).
        const q = course.stages[0]!.stage_test.questions[0]!;
        const big = {
            ...course, exams: { ...course.exams!, checkpoint_questions: 15, checkpoint_draw: 10, mock1_draw: 15, mock2_draw: 20, cert_draw: 24, cert_practicals: 3 },
            stages: Array.from({ length: 4 }, (_, s) => ({ ...course.stages[0]!, stage_test: { questions: Array.from({ length: 15 }, (_, i) => ({ ...q, question: `Câu ${s}.${i}: chọn đáp án đúng.` })) } })),
            final: { ...course.final!, cert_practicals: [1, 2, 3, 4].map((i) => ({ ...course.final!.cert_practicals[0]!, title: `Đề ${i}` })) },
        };
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- bản nháp là JSON tự do
        const bigDraft = courseToDraft(big, "6f1c2a9e-4b7d-4e8a-9c3f-1a2b3c4d5e6f") as any;
        const all = bigDraft.modules.flatMap((m: { lessons: unknown[] }) => m.lessons);
        expect(Math.max(...all.map((l: { activities: unknown[] }) => l.activities.length))).toBeLessThanOrEqual(50);
        const bigCert = all.find((l: { examRole: string }) => l.examRole === "CERT");
        expect(bigCert.activities).toHaveLength(50);
        expect(bigCert.activities.filter((a: { tag: string }) => a.tag === "th")).toHaveLength(3); // đề thứ 4 thừa bị bỏ
        expect(bigCert.exam.draw.rules).toEqual([1, 2, 3, 4].map((i) => ({ tag: `c${i}`, count: 6 })).concat([{ tag: "th", count: 1 }]));
    });

    it("bản JSON hỏng không được chọn thay bản thật có lỗi; dàn khoá hỏng cả 3 lần thì dừng", async () => {
        fake.queue.push(
            serialize(validPlan),
            "not json", serialize(lesson("Bài một.", ["control_repeat", "looks_say"])), serialize(lesson("Bài một.", ["control_repeat", "looks_say"])),
            serialize(lesson("Bài hai.", ["motion_movesteps"])), serialize(lesson("Bài ba.", ["looks_say"])),
            serialize(stageTest()), serialize(stageTest()), serialize(finalCall()),
        );
        const result = await buildCourse(spec, { concurrency: 1 });
        expect(result.course.stages[0]!.lessons[0]!.theory).toBe("Bài một.");
        fake.queue.push("x", "y", "z");
        await expect(buildCourse(spec)).rejects.toThrow(/Course plan unreadable/);
    });

    it("hướng A 23/12: bỏ bài tập lỗi khi còn ≥ 3 câu, đề chặng xin thừa 3 câu và giữ đúng số câu tốt, không gọi model thêm", async () => {
        expect(keepGood(["a", "b", "c", "d", "e"], (i) => i === 1, 3, 5)).toEqual(["a", "c", "d", "e"]);
        expect(keepGood(["a", "b", "c"], (i) => i === 1, 3, 5)).toEqual(["a", "b", "c"]);
        expect(keepGood(["a", "b", "c", "d"], (i) => i === 0 || i === 1, 3, 3)).toEqual(["a", "c", "d"]);
        const items = ["x"];
        expect(keepGood(items, () => false, 1, 1)).toBe(items);
        const good = question(["event_whenflagclicked"], 1);
        const bad = { ...question(["event_whenflagclicked"], 1), answer: "Khi nhận tin nhắn …", distractors: ["Khi bấm vào cờ xanh", "Nói …"] };
        fake.queue.push(serialize(validPlan),
            serialize({ ...lesson("Luyện cờ xanh.", ["event_whenflagclicked"]), exercises: [question(["event_whenflagclicked"]), question(["control_forever"]), question(["event_whenflagclicked"]), question(["event_whenflagclicked"]), question(["event_whenflagclicked"])] }),
            serialize(lesson("Luyện chuyển động.", ["event_whenflagclicked", "motion_movesteps"])),
            serialize(lesson("Bài luyện lời thoại.", ["looks_say"])),
            serialize({ ...stageCall(), checkpoint: { questions: [good, bad, good, good, bad, good, good, good, good] } }), serialize(stageCall(["looks_say"], 3)), serialize(finalCall()));
        const result = await buildCourse(spec, { concurrency: 1, crossCheck: false });
        expect(fake.queue).toHaveLength(0);
        expect(result.problems).toEqual([]);
        expect(result.course.stages[0]!.lessons[0]!.exercises.map((e) => e.uses)).toEqual(Array.from({ length: 4 }, () => ["event_whenflagclicked"]));
        expect(result.course.stages[0]!.stage_test.questions).toHaveLength(6);
        expect(result.course.stages[0]!.stage_test.questions.every((q) => q.answer === "A")).toBe(true);
        const stageData = String(fake.calls.find((call) => String(call.messages[1]!.content).includes("Stage call"))!.messages[1]!.content);
        expect(stageData).toContain('"checkpoint_questions":6,"spare_questions":3');
        expect(stageData).toContain("exactly 6 questions, then 3 spare questions at the end: 9 in total");
    });

    it("hướng A: bản sửa bằng code còn lỗi khác thì lượt sửa báo model đúng số câu theo bản nó viết", async () => {
        const first = lesson("Làm quen cờ xanh.", ["event_whenflagclicked"]);
        // Câu 2 dùng khối chưa dạy (bỏ được), bước 1 trỏ ảnh không có (code không sửa được) → phải gọi lại.
        const faulty = { ...first, steps: first.steps.map((step, i) => (i === 0 ? { ...step, image_id: "khong-co" } : step)), exercises: [question(["event_whenflagclicked"]), question(["control_forever"]), question(["event_whenflagclicked"]), question(["event_whenflagclicked"]), question(["event_whenflagclicked"])] };
        fake.queue.push(serialize(validPlan), serialize(faulty), serialize(first),
            serialize(lesson("Luyện chuyển động.", ["event_whenflagclicked", "motion_movesteps"])), serialize(lesson("Bài luyện lời thoại.", ["looks_say"])),
            serialize(stageCall()), serialize(stageCall(["looks_say"], 3)), serialize(finalCall()));
        const result = await buildCourse(spec, { concurrency: 1, crossCheck: false });
        expect(fake.queue).toHaveLength(0);
        expect(result.problems).toEqual([]);
        const retry = fake.calls.find((call) => call.messages.length > 2)!;
        const told = String(retry.messages.at(-1)!.content);
        expect(told).toContain("lesson 1, exercise 2");
        expect(told).toContain("khong-co");
    });

    it("sửa bằng code khi đọc: bài chỉ có khối bắt đầu bỏ dự án; rubric bỏ id không chấm được, khối mũ về requiredEvents, bỏ tên nhân vật đề không dặn; 'end' của ScratchJr = endstack", async () => {
        const task = "Bấm cờ xanh, nhân vật di chuyển.";
        fake.queue.push(serialize(validPlan),
            serialize({ ...lesson("Làm quen cờ xanh.", ["event_whenflagclicked"]), sample_project: { description: "Chỉ có cờ xanh.", required_sprites: [] }, rubric: { requiredEvents: ["event_whenflagclicked"], requiredOpcodes: [], requiredSprites: [], minBlocks: 1 } }),
            serialize({ ...lesson("Bấm cờ xanh rồi di chuyển nhé.", ["event_whenflagclicked", "motion_movesteps"]), sample_project: { description: "Tạo một nhân vật 'Quả táo'. Bấm cờ xanh, nhân vật di chuyển.", required_sprites: [] },
                images: [{ id: "blocks-1", kind: "blocks", caption: "Khối mẫu", dsl: { scripts: [[{ opcode: "event_whenflagclicked" }, { opcode: "motion_movesteps", inputs: { STEPS: null, A: true, B: {} } }]] } }, { id: "s1", kind: "stage", caption: "Sân khấu", source: "Mèo đứng giữa sân khấu." }, { id: "e1", kind: "screenshot", caption: "Màn hình", source: { description: "Bấm cờ xanh ở góc trên." } }],
                rubric: { requiredEvents: [], requiredOpcodes: ["event_whenflagclicked", "motion_movesteps", "data_variable"], requiredSprites: ["Quả táo"], minBlocks: 2 } }),
            serialize({ ...lesson("Kể chuyện nhé.", ["event_whenflagclicked", "looks_say"]), extensions: ["Cho mèo nói thêm một câu."] }),
            serialize(stageCall()), serialize((() => {
                // Bài điền thiếu "distractors", bài sắp xếp ghi đáp án thành mảng: vẫn đọc được, không hỏng cả đề chặng.
                const value = stageCall(["event_whenflagclicked", "motion_movesteps"], 2);
                const questions = value.checkpoint.questions as Record<string, unknown>[];
                questions[0] = { ...questions[0], type: "FILL_BLANK", question: "Em bấm cờ ___ để chạy.", answer: "xanh", distractors: undefined };
                questions[1] = { ...questions[1], type: "ORDER", question: "Sắp xếp.", answer: ["Bấm cờ xanh", "Mèo đi"], distractors: null };
                return value;
            })()), serialize(finalCall(flagRubric, task)));
        const result = await buildCourse(spec, { concurrency: 1, crossCheck: false });
        const [first, second] = result.course.stages[0]!.lessons;
        expect(first!.rubric).toBeNull();
        expect(first!.sample_project).toBeNull();
        expect(second!.rubric).toEqual({ requiredEvents: ["event_whenflagclicked"], requiredOpcodes: ["motion_movesteps"], requiredSprites: [], minBlocks: 2 });
        // Ảnh thiếu lớp "source" hoặc source là chữ vẫn đọc được.
        // Ô khối null/true/{} bỏ đi; screenshot ghi nhầm "description" vẫn lấy chữ đó.
        expect(second!.images).toEqual([{ id: "blocks-1", kind: "blocks", caption: "Khối mẫu", source: { dsl: { scripts: [[{ opcode: "event_whenflagclicked" }, { opcode: "motion_movesteps" }]] } } }, { id: "s1", kind: "stage", caption: "Sân khấu", source: { description: "Mèo đứng giữa sân khấu." } }, { id: "e1", kind: "screenshot", caption: "Màn hình", source: { scenario: "Bấm cờ xanh ở góc trên." } }]);
        expect(result.problems).toEqual([]);
        expect(String(fake.calls[1]!.messages[1]!.content)).toContain("Only start blocks are taught so far");
        expect(result.course.stages[1]!.lessons[0]!.extensions.map((x) => [x.text, x.uses])).toEqual([["Cho mèo nói thêm một câu.", []]]);
        expect(result.course.stages[1]!.stage_test.questions.slice(0, 2).map((q) => [q.type, q.answer, q.distractors])).toEqual([["FILL_BLANK", "xanh", []], ["ORDER", "Bấm cờ xanh\nMèo đi", []]]);

        fake.calls = [];
        const jrPlan = { ...validPlan, stages: [{ title: "Bắt đầu", lessons: [{ title: "Bắt đầu", new_concepts: ["onflag"], review: [], project: "Chào", difficulty: 1 }, { title: "Đi rồi dừng", new_concepts: ["forward", "endstack"], review: ["onflag"], project: "Đi", difficulty: 1 }] },
            { title: "Kể chuyện", lessons: [{ title: "Nói", new_concepts: ["say"], review: ["forward"], project: "Nói", difficulty: 2 }] }] };
        const jrRubric = { requiredOpcodes: ["onflag", "forward"], minSprites: 1, minPages: 1, minBlocks: 2 };
        fake.queue.push(serialize(jrPlan), serialize(lesson("Làm quen.", ["onflag"], undefined, "onflag")),
            serialize({ ...lesson("Bấm cờ xanh rồi đi nhé.", ["onflag", "forward", "end"], undefined, "end"), sample_project: { description: task, required_sprites: [] }, rubric: { requiredOpcodes: ["onflag", "forward", "end"], minSprites: 1, minPages: 1, minBlocks: 3 } }),
            serialize(lesson("Kể chuyện nhé.", ["onflag", "say"], undefined, "onflag")),
            serialize(stageCall(["onflag"], 1, jrRubric, task)), serialize(stageCall(["onflag", "forward"], 2, jrRubric, task)), serialize(finalCall(jrRubric, task)));
        const jr = await buildCourse({ ...spec, tool: "SCRATCHJR" }, { concurrency: 1, crossCheck: false });
        const jrLesson = jr.course.stages[0]!.lessons[1]!;
        expect(jrLesson.exercises[0]!.uses).toEqual(["onflag", "forward", "endstack"]);
        expect(jrLesson.images[0]).toMatchObject({ source: { dsl: { scripts: [[{ opcode: "endstack" }]] } } });
        expect(jrLesson.rubric).toMatchObject({ requiredOpcodes: ["onflag", "forward", "endstack"] });
        expect(jr.problems).toEqual([]);
    });
});
