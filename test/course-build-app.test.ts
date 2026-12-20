import { describe, expect, it } from "vitest";
import { APP_CODE_IDS, APP_EVENT_IDS, APP_LABELS, APP_METHOD_IDS, APP_COMPONENT_TYPES, appConceptMentions } from "../src/blocks/index.js";
import { checkLesson } from "../src/course-build/check.js";
import { TOOL_PACKS, toolIds } from "../src/course-build/tools.js";
import type { Lesson } from "../src/course-build/schema.js";

describe("App Inventor course catalogue", () => {
    it("builds component, event, method and code labels from the synced catalogue", () => {
        expect(APP_LABELS.Button).toEqual({ vi: "Nút (Button)", en: "Button" });
        expect(APP_LABELS["Button.Click"]).toEqual({ vi: "Khi Nút Click", en: "When Button Click" });
        expect(APP_LABELS["Notifier.ShowAlert"]).toEqual({ vi: "Gọi Hộp thông báo.ShowAlert", en: "Call Notifier.ShowAlert" });
        expect(APP_LABELS.ws_random_int).toEqual({ vi: "Số ngẫu nhiên từ … đến …", en: "Random number from … to …" });
        expect(APP_COMPONENT_TYPES).toHaveLength(24);
        expect(APP_EVENT_IDS).toHaveLength(24);
        expect(APP_METHOD_IDS).toHaveLength(23);
        expect(APP_CODE_IDS).toHaveLength(24);
        expect(toolIds("APPINVENTOR")).toContain("Notifier.ShowAlert");
        expect(TOOL_PACKS.APPINVENTOR.imageKinds).toEqual(["screenshot"]);
    });

    it("matches case-sensitive raw concepts without treating ordinary Vietnamese words as concepts", () => {
        expect(appConceptMentions("Notifier.ShowAlert")).toContainEqual(["Notifier.ShowAlert"]);
        expect(appConceptMentions("Em bấm nút")).toEqual([]);
        expect(appConceptMentions('Dùng khối "Nếu … thì"')).toContainEqual(["ws_if"]);
        expect(appConceptMentions("Khi Button1 Click")).toEqual([["Button.Click"]]);
        expect(appConceptMentions("Gọi Notifier1.ShowAlert")).toEqual([["Notifier.ShowAlert"]]);
        expect(appConceptMentions("Kéo Notifier1 vào màn hình")).toEqual([["Notifier"]]);
        expect(appConceptMentions("Thêm một nút (Button)")).toEqual([["Button"]]);
        expect(appConceptMentions("Khi Screen1.Initialize")).toEqual([["Screen.Initialize"]]);
        // Review 18/12: các câu thường này từng bị bắt thành khối.
        for (const text of ["Không có gì xảy ra", "Not sure", "Nút và Nhãn", "Add a Button and a Label.", "x = 5", "Tổng 2 + 3 bằng bao nhiêu?", "Mở màn hình điện thoại", "Join the club", "Set the table to dinner", "Biến mất khỏi màn hình", "Biến đổi màu nền", "Ball rolls", "Label the picture."]) {
            expect(appConceptMentions(text), text).toEqual([]);
        }
        expect(appConceptMentions('Khối "… và …" trả về gì?')).toEqual([["ws_logic"]]);
    });

    it("never builds a label from a missing locale fragment", () => {
        for (const [id, labels] of Object.entries(APP_LABELS)) expect(`${labels.vi} ${labels.en}`, id).not.toMatch(/undefined/);
    });

    it("checks App rubric component ownership and requires screenshots instead of blocks DSL", () => {
        const lesson: Lesson = {
            number: 2, title: "Sự kiện bấm nút", new_concepts: [{ id: "Button.Click", labels: APP_LABELS["Button.Click"]! }],
            theory: "Button.Click xử lý thao tác của nút.",
            steps: Array.from({ length: 4 }, (_, index) => ({ text: index === 0 ? "Dùng Button.Click." : "Thử chạy ứng dụng.", image_id: index === 0 ? "dsl" : null })),
            images: [{ id: "dsl", kind: "blocks", caption: "Khối", source: { dsl: { scripts: [[{ opcode: "ws_if" }]] } } }],
            exercises: Array.from({ length: 3 }, () => ({ type: "MCQ", question: "Chọn đáp án.", answer: "A", distractors: ["B", "C"], uses: ["Button.Click"] })),
            extensions: [], sample_project: null,
            rubric: { requiredComponents: [], requiredEvents: ["Button.Click"], minBlocks: 1 }, needs_review: [],
        };
        const problems = checkLesson(lesson, ["Button"], { age_max: 12, tool: "APPINVENTOR" });
        expect(problems.find((problem) => problem.code === "RUBRIC")?.message).toContain("Button is not in requiredComponents");
        expect(problems.some((problem) => problem.where === "lesson 2, step 1" && problem.code === "IMAGE_TEXT" && problem.message.includes("must reference a screenshot"))).toBe(true);
        expect(problems.some((problem) => problem.where === "lesson 2, image 1" && problem.message.includes("only allows screenshot images"))).toBe(true);
    });

    it("flags untaught App concepts and steps that name a concept without a screenshot", () => {
        const lesson: Lesson = {
            number: 3, title: "Hộp thông báo", new_concepts: [{ id: "Button", labels: APP_LABELS.Button! }],
            theory: "Nút (Button) nhận thao tác bấm.",
            steps: [{ text: "Kéo Notifier1 vào màn hình.", image_id: null }, ...Array.from({ length: 3 }, () => ({ text: "Thử chạy ứng dụng.", image_id: null }))],
            images: [],
            exercises: [{ type: "MCQ", question: "Khối nào gọi Notifier1.ShowAlert?", answer: "A", distractors: ["B", "C"], uses: ["Button"] },
                ...Array.from({ length: 2 }, () => ({ type: "MCQ", question: "Không có gì xảy ra khi nào?", answer: "Không đúng", distractors: ["Nút và Nhãn", "x = 5"], uses: ["Button"] }))],
            extensions: [], sample_project: null,
            rubric: { requiredComponents: ["Button"], requiredEvents: ["Screen.Initialize"], minBlocks: 0 }, needs_review: [],
        };
        const problems = checkLesson(lesson, ["Screen.Initialize"], { age_max: 12, tool: "APPINVENTOR" });
        const untaught = problems.filter((problem) => problem.code === "UNTAUGHT");
        expect(untaught.map((problem) => problem.where)).toEqual(expect.arrayContaining(["lesson 3, step 1", "lesson 3, exercise 1"]));
        expect(untaught.some((problem) => problem.where.includes("exercise 2") || problem.where.includes("exercise 3"))).toBe(false);
        expect(problems.some((problem) => problem.where === "lesson 3, step 1" && problem.code === "IMAGE_MISSING")).toBe(true);
    });

    it("bounds required component types, requires an event, and applies the age-specific block cap", () => {
        const check = TOOL_PACKS.APPINVENTOR.rubricChecker;
        const valid = { requiredComponents: ["Button"], requiredEvents: ["Button.Click"], minBlocks: 25 };
        expect(() => check(valid, "", 12)).not.toThrow();
        expect(() => check({ requiredComponents: APP_COMPONENT_TYPES.slice(0, 10), requiredEvents: ["Screen.Initialize"], minBlocks: 0 }, "", 12)).toThrow(/at most 9/);
        expect(() => check({ ...valid, requiredComponents: ["Button", "Button"] }, "", 12)).toThrow(/same component type twice/);
        expect(() => check({ ...valid, requiredComponents: [] }, "", 12)).toThrow(/not in requiredComponents/);
        expect(() => check({ ...valid, requiredEvents: [] }, "", 12)).toThrow(/at least one event/);
        expect(() => check({ ...valid, minBlocks: 26 }, "", 12)).toThrow(/integer 0-25/);
        expect(() => check({ ...valid, requiredEvents: ["Button.Click", "Button.Click"] }, "", 12)).toThrow(/1-10 different/);
        expect(() => check({ requiredComponents: [], requiredEvents: ["Screen.Initialize"], minBlocks: 0 }, "", 12)).not.toThrow();
        expect(() => check({ requiredComponents: ["Label"], requiredEvents: [], minBlocks: 0 }, "", 12)).not.toThrow();
    });
});
