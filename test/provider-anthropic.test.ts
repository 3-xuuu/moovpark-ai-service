import { describe, expect, it } from "vitest";
import { convertMessages, convertTools } from "../src/llm/provider-anthropic.js";
import { buildConsultantMessages, CONSULTANT_TOOLS } from "../src/prompt/builder.js";

describe("anthropic provider mapping", () => {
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
