import { describe, expect, it } from "vitest";
import { convertMessages, convertTools, generationParams } from "../src/llm/provider-anthropic.js";
import { buildConsultantMessages, CONSULTANT_TOOLS } from "../src/prompt/builder.js";

describe("anthropic provider mapping", () => {
    it("auto language nhắc model tự nhận diện tin nhắn thay vì dùng ngôn ngữ data", () => {
        const messages = buildConsultantMessages({
            tenantLang: "vi", replyLang: "auto", tenantBlock: "<data type=\"center\">x</data>",
            history: [], leadState: {}, today: "2026-09-18", turn: 1,
            userMessage: "Wie hoch ist die Kursgebühr?",
        });
        expect(String(messages.at(-1)!.content)).toContain("Detect the language of the latest user message");
        expect(String(messages.at(-1)!.content)).toContain("reply in that same language");
    });

    it("system 3 khối giữ cache_control, history + user, tool round-trip", () => {
        const base = buildConsultantMessages({
            tenantLang: "vi", tenantBlock: "<data type=\"center\">x</data>",
            history: [{ role: "user", content: "hi" }, { role: "assistant", content: "chào" }, { role: "user", content: "giá?" }, { role: "assistant", content: "2tr" }],
            leadState: {}, today: "2026-09-12", turn: 3, userMessage: "lịch?",
        });
        base.push({ role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "get_schedule", arguments: "{\"from\":\"2026-09-12\"}" } }] });
        base.push({ role: "tool", tool_call_id: "c1", content: "<data type=\"schedule\">[]</data>" });
        const { system, messages } = convertMessages(base);
        expect(system).toHaveLength(3);
        expect(system.every((s) => s.cache_control?.type === "ephemeral")).toBe(true);
        // history 4 + user cuối + assistant tool_use + user tool_result = 7, xen kẽ đúng
        expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant", "user", "assistant", "user"]);
        const tu = (messages[5]!.content as { type: string; name?: string; input?: unknown }[])[0]!;
        expect(tu.type).toBe("tool_use");
        expect(tu.input).toEqual({ from: "2026-09-12" });
        const tr = (messages[6]!.content as { type: string; tool_use_id?: string }[])[0]!;
        expect(tr).toMatchObject({ type: "tool_result", tool_use_id: "c1" });
        // cache marker #4 ở tin áp chót history vẫn còn
        const pen = messages[2]!.content as { cache_control?: unknown }[];
        expect(pen[0]!.cache_control).toBeTruthy();
    });
    it("tools → input_schema", () => {
        const t = convertTools(CONSULTANT_TOOLS)!;
        expect(t).toHaveLength(7);
        expect(t.find((x) => x.name === "create_lead")!.input_schema).toMatchObject({ type: "object" });
    });
});

describe("anthropic generationParams (thinking / temperature theo model)", () => {
    const base = { purpose: "consultant", messages: [] as never[] };
    it("Haiku 4.5: thinking tắt → temperature; bật → budget_tokens (≥1024)", () => {
        expect(generationParams("claude-haiku-4-5", { ...base, temperature: 0.3 })).toEqual({ temperature: 0.3 });
        expect(generationParams("claude-haiku-4-5", { ...base, thinking: true, thinkingBudget: 500 })).toEqual({ thinking: { type: "enabled", budget_tokens: 1024 } });
    });
    it("Sonnet 5 / Opus 5 / Opus 4.8: KHÔNG gửi temperature (API 400); thinking → adaptive", () => {
        for (const m of ["claude-sonnet-5", "claude-opus-5", "claude-opus-4-8", "claude-opus-4-7"]) {
            expect(generationParams(m, { ...base, temperature: 0.3 }), m).toEqual({});
            expect(generationParams(m, { ...base, thinking: true }), m).toEqual({ thinking: { type: "adaptive" } });
        }
    });
    it("Sonnet 4.6 / Opus 4.6: còn nhận temperature; thinking → adaptive", () => {
        expect(generationParams("claude-sonnet-4-6", { ...base, temperature: 0.5 })).toEqual({ temperature: 0.5 });
        expect(generationParams("claude-opus-4-6", { ...base, thinking: true })).toEqual({ thinking: { type: "adaptive" } });
    });
});
