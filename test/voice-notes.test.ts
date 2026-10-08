import { describe, expect, it } from "vitest";
import { VoiceNotesRequest, generateVoiceNotes, validateVoiceNotes } from "../src/evaluation/voice-notes.js";
import { Value } from "@sinclair/typebox/value";

describe("voice notes", () => {
    const input = { root_id: 1, partner_id: 1, session_id: 9, transcript: "S1 focused well. S2 helped a friend.", roster_aliases: ["S1", "S2"] };
    it("accepts alias-only input", () => expect(Value.Check(VoiceNotesRequest, input)).toBe(true));
    it("returns only roster aliases in mock mode", async () => {
        const result = await generateVoiceNotes(input);
        expect(result.notes.map((item) => item.student_alias)).toEqual(["S1", "S2"]);
    });
    it("rejects duplicate aliases, multilingual labels, cross-alias text, and PII", () => {
        expect(validateVoiceNotes(input, { notes: [
            { student_alias: "S1", note: "Focused well." },
            { student_alias: "S1", note: "Helped a friend." },
        ] })).toContain("duplicate");
        expect(validateVoiceNotes(input, { notes: [{ student_alias: "S1", note: "Bé lười học." }] })).toContain("label");
        expect(validateVoiceNotes(input, { notes: [{ student_alias: "S1", note: "Worked with S2." }] })).toContain("another alias");
        expect(validateVoiceNotes(input, { notes: [{ student_alias: "S1", note: "Call 0912 345 678." }] })).toContain("PII");
    });
});
