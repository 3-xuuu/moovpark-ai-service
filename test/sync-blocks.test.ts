import { describe, expect, it } from "vitest";
import { createSnapshot, parseJavaConstant, parseJrOpcodes, parseMessagesJson } from "../scripts/sync-blocks.ts";

describe("moov-app block sync parsers", () => {
    it("reads Stage and ScratchJr labels from the locale message paths", () => {
        const parsed = parseMessagesJson(JSON.stringify({ student: { learn: {
            stage: { opcode: { zed: "Stage Z", alpha: "Stage A" } },
            jr: { opcode: { forward: "move right" } },
        } } }), "en.json");
        expect(parsed).toEqual({ stage: { alpha: "Stage A", zed: "Stage Z" }, scratchjr: { forward: "move right" } });
    });

    it("reads Java string constants and drops internal caret opcodes", () => {
        expect(parseJrOpcodes('class Jr { static Set<String> OPCODES = Set.of("onflag", "caretAdd", "forward"); }', "JrInspector.java"))
            .toEqual(["forward", "onflag"]);
        expect(parseJavaConstant('static List<String> ALLOWED_EXTENSIONS = List.of("pen", "music");', "ALLOWED_EXTENSIONS", "Sb3Inspector.java"))
            .toEqual(["music", "pen"]);
    });

    it("reports a missing Java constant clearly", () => {
        expect(() => parseJavaConstant("class Inspector {}", "ALLOWED_EXTENSIONS", "Sb3Inspector.java"))
            .toThrow("Sb3Inspector.java is missing ALLOWED_EXTENSIONS constant");
    });

    it("không ghi snapshot thiếu ngôn ngữ hay thiếu nhãn (server đọc cả vi lẫn en khi khởi động)", () => {
        const msg = (stage: Record<string, string>, jr: Record<string, string>) => JSON.stringify({ student: { learn: { stage: { opcode: stage }, jr: { opcode: jr } } } });
        const java = { jrInspector: 'Set<String> OPCODES = Set.of("onflag");', sb3Inspector: 'List<String> ALLOWED_EXTENSIONS = List.of("pen");', sourceCommit: null };
        const en = msg({ looks_say: "Say …" }, { onflag: "When the green flag is tapped" });
        expect(() => createSnapshot({ messages: { en }, ...java })).toThrow("messages/vi.json is missing");
        expect(() => createSnapshot({ messages: { en, vi: msg({}, { onflag: "Khi bấm cờ xanh" }) }, ...java })).toThrow(/messages\/vi.json has no label for .*looks_say/);
        // Thiếu nhãn khối mũ (server bắt buộc) thì cũng dừng.
        expect(() => createSnapshot({ messages: { en, vi: msg({ looks_say: "Nói …" }, { onflag: "Khi bấm cờ xanh" }) }, ...java })).toThrow(/no label for event_whenflagclicked/);
    });
});
