import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { streamChat } from "../llm/gateway.js";
import { maskPii } from "../chat/pii.js";
import { VOICE_NOTES_PROMPT } from "../prompt/builder.js";

export const VoiceNotesRequest = Type.Object({
    root_id: Type.Integer({ minimum: 1 }), partner_id: Type.Integer({ minimum: 1 }),
    session_id: Type.Integer({ minimum: 1 }), transcript: Type.String({ minLength: 2, maxLength: 4000 }),
    roster_aliases: Type.Array(Type.String({ pattern: "^S[1-9][0-9]*$" }), { minItems: 1, maxItems: 100, uniqueItems: true }),
}, { additionalProperties: false });
export type VoiceNotesRequestT = Static<typeof VoiceNotesRequest>;
const Response = Type.Object({ notes: Type.Array(Type.Object({
    student_alias: Type.String({ pattern: "^S[1-9][0-9]*$" }), note: Type.String({ minLength: 2, maxLength: 500 }),
}, { additionalProperties: false }), { maxItems: 100 }) }, { additionalProperties: false });

export async function generateVoiceNotes(input: VoiceNotesRequestT, signal?: AbortSignal) {
    const result = await streamChat({ purpose: "voice-notes", messages: [
        { role: "system", content: VOICE_NOTES_PROMPT },
        { role: "user", content: JSON.stringify({ transcript: maskPii(input.transcript).masked, roster_aliases: input.roster_aliases }) },
    ], jsonMode: true, temperature: 0.1, maxTokens: 1200, signal });
    const text = result.content.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
    const parsed = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
    if (!Value.Check(Response, parsed)) throw new Error("invalid voice notes response");
    const allowed = new Set(input.roster_aliases);
    const seen = new Set<string>();
    for (const item of parsed.notes) {
        if (!allowed.has(item.student_alias) || seen.has(item.student_alias)) throw new Error("invalid student alias");
        if (/\b(?:diagnos|autis|adhd|disorder|lazy|stupid|bad child)\b/iu.test(item.note)) throw new Error("unsafe student label");
        seen.add(item.student_alias);
    }
    return { ...parsed, model: result.model, usage: { promptTokens: result.usage.promptTokens, completionTokens: result.usage.completionTokens } };
}
