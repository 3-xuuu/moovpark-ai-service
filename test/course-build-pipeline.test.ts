import { beforeEach, describe, expect, it, vi } from "vitest";
import { Value } from "@sinclair/typebox/value";
import { COURSE_BLOCK_NAMES } from "../src/course-build/labels.js";
import { buildCourse } from "../src/course-build/pipeline.js";
import { Course } from "../src/course-build/schema.js";

const fake = vi.hoisted(() => ({ streamChat: vi.fn(), queue: [] as string[], calls: [] as { messages: { role: string; content: unknown }[] }[] }));
vi.mock("../src/llm/gateway.js", () => ({ streamChat: fake.streamChat }));

const spec = { subject: "programming" as const, tool: "SCRATCH3" as const, language: "vi" as const, age_min: 8, age_max: 11, stages: 2, lessons_min: 3, lessons_max: 3, brief: "Khóa Scratch 3 đứng thay." };
const question = (uses: string[]) => ({ type: "MCQ", question: "Chọn câu trả lời đúng.", answer: "A", distractors: ["B", "C"], uses });
const lesson = (theory: string, uses: string[], step = "Khi bấm cờ xanh, em thực hành với khối.") => ({
    theory, steps: Array.from({ length: 4 }, () => ({ text: step, image_id: "blocks-1" })),
    images: [{ id: "blocks-1", kind: "blocks", caption: "Khối mẫu", source: { dsl: { scripts: [[{ opcode: "event_whenflagclicked" }]] } } }],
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
        fake.streamChat.mockReset().mockImplementation(async (params: { messages: { role: string; content: unknown }[] }) => {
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
