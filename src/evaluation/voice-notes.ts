import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { streamChat } from "../llm/gateway.js";
import { maskPii } from "../chat/pii.js";
import { VOICE_NOTES_PROMPT } from "../prompt/builder.js";
import { logger } from "../logger.js";

export const VoiceNotesRequest = Type.Object({
    root_id: Type.Integer({ minimum: 1 }), partner_id: Type.Integer({ minimum: 1 }),
    session_id: Type.Integer({ minimum: 1 }), transcript: Type.String({ minLength: 2, maxLength: 4000 }),
    roster_aliases: Type.Array(Type.String({ pattern: "^S[1-9][0-9]*$" }), { minItems: 1, maxItems: 100, uniqueItems: true }),
}, { additionalProperties: false });
export type VoiceNotesRequestT = Static<typeof VoiceNotesRequest>;
export const VoiceNotesResponse = Type.Object({ notes: Type.Array(Type.Object({
    student_alias: Type.String({ pattern: "^S[1-9][0-9]*$" }), note: Type.String({ minLength: 2, maxLength: 500 }),
}, { additionalProperties: false }), { maxItems: 100 }) }, { additionalProperties: false });
export type VoiceNotesResponseT = Static<typeof VoiceNotesResponse>;

const UNSAFE_LABEL = /\b(?:diagnos\w*|autis\w*|adhd|disorder|lazy|stupid|bad child|malas|nakal|paresseu\w*|indisciplin\w*|perezos\w*|problem[aá]tic\w*)\b|tự\s*k[ỷỉ]|rối\s*loạn|lười\s*(?:biếng|học)?|hư\s*hỏng|vô\s*kỷ\s*luật|自闭|多动|懒惰|ออทิสติก|ขี้เกียจ/iu;
const CONTACT_PII = /\b[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}\b|(?:\+?\d[\s().-]*){8,}|<(?:PHONE|EMAIL)_\d+>/u;

export function validateVoiceNotes(input: VoiceNotesRequestT, output: VoiceNotesResponseT): string | null {
    const allowed = new Set(input.roster_aliases);
    const seen = new Set<string>();
    for (const item of output.notes) {
        if (!allowed.has(item.student_alias)) return `unknown student alias ${item.student_alias}`;
        if (seen.has(item.student_alias)) return `duplicate student alias ${item.student_alias}`;
        if (UNSAFE_LABEL.test(item.note)) return "unsafe student label";
        if (CONTACT_PII.test(item.note)) return "student note must not expose contact PII";
        if (/\bS[1-9][0-9]*\b/g.test(item.note)) return "student note must not mention another alias";
        seen.add(item.student_alias);
    }
    return null;
}

export async function generateVoiceNotes(input: VoiceNotesRequestT, signal?: AbortSignal) {
    const cleanTranscript = maskPii(input.transcript).masked
        .replace(/<(PHONE|EMAIL)_\d+>/g, (_match, kind: string) => kind === "PHONE" ? "[phone]" : "[email]");
    const messages = [
        { role: "system" as const, content: VOICE_NOTES_PROMPT },
        { role: "user" as const, content: JSON.stringify({ transcript: cleanTranscript, roster_aliases: input.roster_aliases }) },
    ];
    const usage = { promptTokens: 0, completionTokens: 0 };
    let lastError = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
        if (signal?.aborted) throw new Error(`voice notes aborted${lastError ? ` after: ${lastError}` : ""}`);
        const result = await streamChat({ purpose: "voice-notes", messages: attempt === 1 ? messages : [
            ...messages,
            { role: "user" as const, content: `Previous output invalid: ${lastError}. Return corrected JSON only.` },
        ], jsonMode: true, temperature: 0.1, maxTokens: 1200, signal });
        usage.promptTokens += result.usage.promptTokens;
        usage.completionTokens += result.usage.completionTokens;
        try {
            const text = result.content.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
            const start = text.indexOf("{");
            const end = text.lastIndexOf("}");
            if (start < 0 || end <= start) throw new Error("no JSON object in model output");
            const parsed = JSON.parse(text.slice(start, end + 1));
            if (!Value.Check(VoiceNotesResponse, parsed)) throw new Error("invalid voice notes response");
            const issue = validateVoiceNotes(input, parsed);
            if (issue) throw new Error(issue);
            return { ...parsed, model: result.model, usage };
        } catch (error) {
            lastError = (error as Error).message;
            logger.warn({ attempt, err: lastError }, "voice-notes invalid output");
        }
    }
    throw new Error(`voice notes failed: ${lastError}`);
}
