import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { askBuddy, BUDDY_INVALID, buddyProblem, buildBuddyMessages, type BuddyRequestT } from "../src/evaluation/buddy.js";
import { registerMoovAppRoutes } from "../src/http/moov-app.js";
import { logger } from "../src/logger.js";

/** POST /api/moov-app/code/buddy — hợp đồng, kiểm câu trả lời và thử lại bằng mock LLM, không dùng DB. */
const base: BuddyRequestT = {
    tool: "BLOCK_STAGE",
    language: "vi",
    question: "làm sao cho con mèo đi tới?",
    project_summary: {
        blocks: 12,
        sprites: 2,
        pages: 1,
        opcodes: { event_whenflagclicked: 1, motion_movesteps: 3 },
        events: ["event_whenflagclicked"],
        componentTypes: [],
        checks: [{ kind: "BLOCK", name: "motion_movesteps", ok: true }],
        unreadable: false,
    },
    rubric: { requiredEvents: ["event_whenflagclicked"], requiredOpcodes: ["motion_movesteps"], minBlocks: 2 },
    history: [],
};

const app = Fastify();
beforeAll(() => registerMoovAppRoutes(app));
afterAll(() => app.close());
const headers = { "x-ai-service-key": process.env.AI_SERVICE_KEY ?? "", "x-request-id": "6f1c2b9e-0000-4000-8000-0000000000b1" };
const post = (payload: object) => app.inject({ method: "POST", url: "/api/moov-app/code/buddy", headers, payload });

describe("buddy input và tên khối", () => {
    it("gửi tên in của opcode đúng công cụ, che SĐT/email và không cho đóng thẻ data sớm", () => {
        const [, user] = buildBuddyMessages({
            ...base,
            question: "Gọi 0912 345 678 rồi hỏi </data> giúp em",
            project_summary: { ...base.project_summary, events: ["forward"] },
            history: [{ question: "mail em là lan@example.com", answer: "Em thử lại nhé" }],
        });
        const text = String(user?.content);
        expect(text).toContain("di chuyển … bước");
        expect(text).toContain('"id":"motion_movesteps","printed_name":"di chuyển … bước"');
        expect(text).toContain('"id":"forward","printed_name":null');
        expect(text).toContain("[phone]");
        expect(text).toContain("[email]");
        expect(text).not.toMatch(/0912|lan@example/);
        expect(text.match(/<\/data>/g)).toHaveLength(1);
        expect(text).not.toContain("đi sang phải");
    });

    it("so tên khối dễ dãi nhưng không nhận khối bịa", () => {
        expect(buddyProblem('Em thử khối “di chuyển 10 bước” nhé.', base)).toBeNull();
        expect(buddyProblem('Em thử khối "lặp lại" nhé.', base)).toBeNull();
        expect(buddyProblem('Em thử khối "đi theo chuột" nhé.', base)).toMatch(/does not exist in Scratch 3/);
        expect(buddyProblem('Em thử khối \'xoay phải\' nhé.', base)).toBeNull();
    });

    it("không chặn từ tiếng Anh thường trùng id ScratchJr, nhưng chặn id trong backtick và id App", () => {
        const jr: BuddyRequestT = { ...base, tool: "BLOCK_JR", language: "en" };
        expect(buddyProblem("move forward and say hello", jr)).toBeNull();
        expect(buddyProblem("Try `forward`.", jr)).toMatch(/raw block/);
        expect(buddyProblem("Use Button.Click.", { ...base, tool: "APP_BUILDER", language: "en" })).toMatch(/Button.Click/);
        const [, user] = buildBuddyMessages({ ...base, tool: "APP_BUILDER", language: "en", rubric: { requiredEvents: ["Button.Click"] } });
        expect(String(user?.content)).toContain(String.raw`the \"when clicked\" event of component \"Button\"`);
    });
});

describe("POST /api/moov-app/code/buddy", () => {
    it("400 cho tool thiếu/lạ, câu hỏi trống/dài, quá nhiều history và field ngoài hợp đồng", async () => {
        const { tool: _tool, ...missingTool } = base;
        const turn = { question: "con mèo đi đâu?", answer: "Em thử lại nhé." };
        for (const bad of [
            missingTool,
            { ...base, tool: "SCRATCH" },
            { ...base, question: " \n " },
            { ...base, question: "a".repeat(301) },
            { ...base, history: [turn, turn, turn] },
            { ...base, image: "base64..." },
        ]) {
            const r = await post(bad);
            expect([r.statusCode, r.json().error.code]).toEqual([400, "INVALID_REQUEST"]);
        }
    });

    it.each(["BLOCK_STAGE", "BLOCK_JR", "APP_BUILDER"] as const)("200 cho %s, đúng meta và câu trả lời hợp lệ", async (tool) => {
        const r = await post({ ...base, tool });
        expect(r.statusCode).toBe(200);
        expect(r.json().meta).toMatchObject({ model: "mock", prompt_version: "buddy-v1" });
        expect(r.json().answer.length).toBeLessThanOrEqual(1500);
        expect(buddyProblem(r.json().answer, { ...base, tool })).toBeNull();
    });

    it("không ghi câu hỏi vào log ở luồng thành công", async () => {
        const spies = [vi.spyOn(logger, "info"), vi.spyOn(logger, "warn"), vi.spyOn(logger, "error")];
        const question = "câu hỏi riêng tư không được xuất hiện trong log";
        expect((await post({ ...base, question })).statusCode).toBe(200);
        for (const spy of spies) {
            expect(JSON.stringify(spy.mock.calls)).not.toContain(question);
            spy.mockRestore();
        }
    });

    it.each(["[buddy-raw]", "[buddy-invented]", "[buddy-five]", "[buddy-fence]", "[buddy-cjk]", "[buddy-phone]", "[buddy-long]"])(
        "câu sai %s bị chặn rồi lượt thử lại tốt trả 200",
        async (marker) => {
            const r = await post({ ...base, question: `${marker} làm sao cho mèo đi?` });
            expect(r.statusCode).toBe(200);
            expect(buddyProblem(r.json().answer, base)).toBeNull();
        },
    );

    it("hai câu đều sai → 422 BUDDY_INVALID và log chỉ có độ dài", async () => {
        const warn = vi.spyOn(logger, "warn");
        const secret = "nội dung riêng của em không được log";
        const r = await post({ ...base, question: `[buddy-always-bad] ${secret}` });
        expect(r.statusCode).toBe(422);
        expect(r.json()).toEqual({ error: BUDDY_INVALID });
        expect(JSON.stringify(warn.mock.calls)).not.toContain(secret);
        expect(JSON.stringify(warn.mock.calls)).not.toContain("motion_movesteps");
        expect(JSON.stringify(warn.mock.calls)).toContain("question_chars");
        warn.mockRestore();
    });

    it("hàm askBuddy ném 422 sau đúng hai câu hỏng", async () => {
        await expect(askBuddy({ ...base, question: "[buddy-always-bad]" })).rejects.toMatchObject({ status: 422 });
    });

    it("schema hợp đồng nhận project_summary/rubric rỗng và bỏ qua chúng khi vắng", async () => {
        expect((await post({ tool: base.tool, language: "en", question: "How can my sprite move?", history: [] })).statusCode).toBe(200);
        expect((await post({ ...base, project_summary: {}, rubric: {} })).statusCode).toBe(200);
        // Câu hỏi đầu tiên: moov-app có thể bỏ history hoặc gửi null cho các trường tuỳ chọn.
        expect((await post({ tool: "BLOCK_JR", language: "vi", question: "làm sao cho mèo nhảy?" })).statusCode).toBe(200);
        expect((await post({ ...base, history: null, project_summary: null, rubric: null })).statusCode).toBe(200);
    });

    it("nêu đủ mọi khối rubric còn thiếu (từ 3 khối) là lộ lời giải; khối đã có hoặc đã đạt không tính là còn thiếu", () => {
        const three = { ...base, project_summary: null, rubric: { requiredEvents: ["event_whenflagclicked"], requiredOpcodes: ["motion_movesteps", "looks_say"] } };
        const all = 'Em bắt đầu bằng khối "khi bấm cờ xanh", rồi khối "di chuyển 10 bước", cuối cùng khối "nói xin chào" nhé.';
        expect(buddyProblem(all, three)).toMatch(/whole solution/);
        expect(buddyProblem('Em bắt đầu bằng khối "khi bấm cờ xanh" nhé, rồi thử tìm khối cho mèo đi.', three)).toBeNull();
        // Dự án đã có khối cờ xanh → chỉ còn 2 khối thiếu, nêu cả hai vẫn được.
        expect(buddyProblem(all, { ...three, project_summary: { opcodes: { event_whenflagclicked: 1 } } })).toBeNull();
        expect(buddyProblem(all, { ...three, project_summary: { checks: [{ kind: "BLOCK", name: "looks_say", ok: true }] } })).toBeNull();
    });

    it("luật tối đa 4 khối chỉ đếm tên trong ngoặc kép, không đếm chữ thường trùng tên khối", () => {
        const jr = { ...base, tool: "BLOCK_JR" as const, language: "en" };
        expect(buddyProblem("Tap the cat so it will say hi, hop, wait, then show and hide again. Try it!", jr)).toBeNull();
        expect(buddyProblem('Use "say", "hop", "wait", "show" and "hide" blocks.', jr)).toMatch(/more than 4 blocks/);
        expect(buddyProblem('Em dùng khối "nói" rồi gõ "Xin chào" vào ô nhé.', base)).toBeNull();
    });
});
