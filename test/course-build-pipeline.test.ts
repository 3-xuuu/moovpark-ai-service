import { beforeEach, describe, expect, it, vi } from "vitest";
import { Value } from "@sinclair/typebox/value";
import { BLOCK_LABELS as COURSE_BLOCK_NAMES } from "../src/blocks/index.js";
import { buildCourse } from "../src/course-build/pipeline.js";
import { Course } from "../src/course-build/schema.js";
import { checkCourse } from "../src/course-build/check.js";

const fake = vi.hoisted(() => ({ streamChat: vi.fn(), queue: [] as string[], calls: [] as { messages: { role: string; content: unknown }[] }[] }));
vi.mock("../src/llm/gateway.js", () => ({ streamChat: fake.streamChat }));

const spec = { subject: "programming" as const, tool: "SCRATCH3" as const, language: "vi" as const, age_min: 8, age_max: 11, stages: 2, lessons_min: 3, lessons_max: 3, brief: "Khóa Scratch 3 đứng thay." };
const question = (uses: string[]) => ({ type: "MCQ", question: "Chọn câu trả lời đúng.", answer: "A", distractors: ["B", "C"], uses });
const lesson = (theory: string, uses: string[], step = "Khi bấm cờ xanh, em thực hành với khối.", imageOpcode = "event_whenflagclicked") => ({
    theory, steps: Array.from({ length: 4 }, () => ({ text: step, image_id: "blocks-1" })),
        images: [{ id: "blocks-1", kind: "blocks", caption: "Khối mẫu", source: { dsl: { scripts: [[{ opcode: imageOpcode }]] } } }],
    exercises: Array.from({ length: 3 }, () => question(uses)), extensions: [{ text: "Thử thêm theo ý tưởng riêng.", uses: [] }], sample_project: null, rubric: null, needs_review: [],
});
const stageTest = () => ({ questions: Array.from({ length: 6 }, () => question(["event_whenflagclicked"])) });
const cert = () => ({ questions: Array.from({ length: 12 }, () => question(["looks_say"])) });
const serialize = (value: unknown) => JSON.stringify(value);
const validPlan = {
    title: "Scratch vui học", stages: [
        { title: "Làm quen", lessons: [{ title: "Cờ xanh", new_concepts: ["event_whenflagclicked"] }, { title: "Chuyển động", new_concepts: ["motion_movesteps"] }] },
        { title: "Kể chuyện", lessons: [{ title: "Lời thoại", new_concepts: ["looks_say"] }] },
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
            serialize(stageTest()), serialize(stageTest()), serialize(cert()),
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
            serialize(stageTest()), serialize(stageTest()), serialize(cert()));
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
            const testWith = (uses: string[], count: number) => ({ questions: Array.from({ length: count }, () => question(uses)) });
            fake.queue.push(
                serialize({ title: "Khóa vui", stages: [
                    { title: "Bắt đầu", lessons: [{ title: "Bắt đầu", new_concepts: [event] }, { title: "Di chuyển", new_concepts: [move] }] },
                    { title: "Kể chuyện", lessons: [{ title: "Nói", new_concepts: [say] }] },
                ] }),
                serialize(lesson("Làm quen.", [event], undefined, event)),
                serialize({ ...lesson("Bấm cờ xanh rồi di chuyển nhé.", [event, move], undefined, event), sample_project: { description: "Bấm cờ xanh, nhân vật di chuyển.", required_sprites: [] },
                    rubric: { requiredEvents: [event], requiredOpcodes: [move], requiredSprites: [], minBlocks: 2 } }),
                serialize(lesson("Kể chuyện nhé.", [event, say], undefined, event)),
                serialize(testWith([event], 6)), serialize(testWith([event, move], 6)), serialize(testWith([say], 12)),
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
        });
        fake.queue.push(
            serialize({ title: "Ứng dụng đầu tiên", stages: [{ title: "Nút bấm", lessons: [
                { title: "Thành phần", new_concepts: ["Button"] }, { title: "Sự kiện", new_concepts: ["Button.Click"] },
            ] }] }),
            serialize(appLesson("Thành phần Button tạo nút trên màn hình.", ["Button"], "Thêm Button ở tab Thiết kế.")),
            serialize(appLesson("Button.Click xử lý thao tác bấm nút.", ["Button", "Button.Click"], "Dùng sự kiện Button.Click ở tab Khối.", { requiredComponents: ["Button"], requiredEvents: ["Button.Click"], minBlocks: 2 })),
            serialize({ questions: Array.from({ length: 6 }, () => question(["Button.Click"])) }),
            serialize({ questions: Array.from({ length: 12 }, () => question(["Button"])) }),
        );
        const result = await buildCourse(appSpec, { concurrency: 1 });
        expect(fake.queue).toHaveLength(0);
        expect(Value.Check(Course, result.course)).toBe(true);
        expect(result.problems).toEqual([]);
        expect(result.course.tool).toBe("APPINVENTOR");
        expect(result.course.stages[0]!.lessons[1]!.rubric).toEqual({ requiredComponents: ["Button"], requiredEvents: ["Button.Click"], minBlocks: 2 });
        expect(fake.calls.some((call) => call.messages.some((message) => typeof message.content === "string" && message.content.includes("course-programming-appinventor-v1")))).toBe(true);

        const second = result.course.stages[0]!.lessons[1]!;
        second.rubric = { requiredComponents: [], requiredEvents: ["Button.Click"], minBlocks: 2 };
        second.images = [{ id: "editor", kind: "blocks", caption: "Not an App screenshot", source: { dsl: { scripts: [[{ opcode: "ws_if" }]] } } }];
        const problems = checkCourse(result.course, appSpec);
        expect(problems.find((problem) => problem.code === "RUBRIC")?.message).toContain("Button is not in requiredComponents");
        expect(problems.some((problem) => problem.code === "IMAGE_TEXT" && problem.message.includes("must reference a screenshot"))).toBe(true);
    });

    it("bản JSON hỏng không được chọn thay bản thật có lỗi; dàn khoá hỏng cả 3 lần thì dừng", async () => {
        fake.queue.push(
            serialize(validPlan),
            "not json", serialize(lesson("Bài một.", ["control_repeat", "looks_say"])), serialize(lesson("Bài một.", ["control_repeat", "looks_say"])),
            serialize(lesson("Bài hai.", ["motion_movesteps"])), serialize(lesson("Bài ba.", ["looks_say"])),
            serialize(stageTest()), serialize(stageTest()), serialize(cert()),
        );
        const result = await buildCourse(spec, { concurrency: 1 });
        expect(result.course.stages[0]!.lessons[0]!.theory).toBe("Bài một.");
        fake.queue.push("x", "y", "z");
        await expect(buildCourse(spec)).rejects.toThrow(/Course plan unreadable/);
    });
});
