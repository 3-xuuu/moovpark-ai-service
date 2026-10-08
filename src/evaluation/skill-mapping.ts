import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { streamChat } from "../llm/gateway.js";
import { SKILL_MAPPING_PROMPT } from "../prompt/builder.js";
import { logger } from "../logger.js";

export const SkillMappingRequest = Type.Object({
    root_id: Type.Integer({ minimum: 1 }),
    partner_id: Type.Integer({ minimum: 1 }),
    lang: Type.Optional(Type.String({ minLength: 2, maxLength: 8 })),
    skills: Type.Array(Type.Object({
        key: Type.String({ minLength: 2, maxLength: 64, pattern: "^[a-z][a-z0-9_]+$" }),
        name: Type.String({ minLength: 1, maxLength: 120 }),
    }), { minItems: 1, maxItems: 50 }),
    sections: Type.Array(Type.Object({
        section_id: Type.Integer({ minimum: 1 }),
        heading: Type.String({ minLength: 1, maxLength: 500 }),
        criteria: Type.Array(Type.String({ minLength: 1, maxLength: 500 }), { maxItems: 100 }),
    }), { minItems: 1, maxItems: 100 }),
}, { additionalProperties: false });
export type SkillMappingRequestT = Static<typeof SkillMappingRequest>;

export const SkillMappingResponse = Type.Object({
    suggestions: Type.Array(Type.Object({
        section_id: Type.Integer({ minimum: 1 }),
        skill_key: Type.Union([Type.String({ minLength: 2, maxLength: 64 }), Type.Null()]),
        confidence: Type.Number({ minimum: 0, maximum: 1 }),
        reason: Type.String({ minLength: 1, maxLength: 500 }),
    }, { additionalProperties: false }), { minItems: 1, maxItems: 100 }),
}, { additionalProperties: false });
export type SkillMappingResponseT = Static<typeof SkillMappingResponse>;

function extractJson(s: string): unknown {
    const t = s.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
    const start = t.indexOf("{");
    const end = t.lastIndexOf("}");
    if (start < 0 || end <= start) throw new Error("no JSON object in model output");
    return JSON.parse(t.slice(start, end + 1));
}

/** Structural checks TypeBox cannot express: exact section coverage and catalog-only keys. */
export function validateSkillMapping(input: SkillMappingRequestT, output: SkillMappingResponseT): string | null {
    const expected = new Set(input.sections.map((s) => s.section_id));
    const allowed = new Set(input.skills.map((s) => s.key));
    const seen = new Set<number>();
    const issues: string[] = [];
    for (const suggestion of output.suggestions) {
        if (!expected.has(suggestion.section_id)) issues.push(`unknown section_id ${suggestion.section_id}`);
        if (seen.has(suggestion.section_id)) issues.push(`duplicate section_id ${suggestion.section_id}`);
        seen.add(suggestion.section_id);
        if (suggestion.skill_key !== null && !allowed.has(suggestion.skill_key)) {
            issues.push(`skill_key ${suggestion.skill_key} is not in the supplied taxonomy`);
        }
    }
    if (output.suggestions.some((suggestion, index) => suggestion.section_id !== input.sections[index]?.section_id)) {
        issues.push("suggestions must preserve input section order");
    }
    for (const id of expected) if (!seen.has(id)) issues.push(`missing section_id ${id}`);
    return issues.length ? issues.join("; ") : null;
}

export async function suggestSkillMappings(input: SkillMappingRequestT, signal?: AbortSignal): Promise<SkillMappingResponseT & {
    usage: { promptTokens: number; completionTokens: number };
    model: string;
}> {
    const payload = JSON.stringify({ lang: input.lang ?? "en", skills: input.skills, sections: input.sections })
        .replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
    const messages = [
        { role: "system" as const, content: SKILL_MAPPING_PROMPT },
        { role: "user" as const, content: `<data type="skill_mapping_input">${payload}</data>\nReturn only the JSON object.` },
    ];
    const usage = { promptTokens: 0, completionTokens: 0 };
    let lastErr = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
        if (signal?.aborted) throw new Error(`skill mapping aborted${lastErr ? ` after: ${lastErr}` : ""}`);
        const result = await streamChat({
            purpose: "skill-mapping",
            messages: attempt === 1 ? messages : [...messages, {
                role: "user" as const,
                content: `Your previous output was invalid: ${lastErr}. Return ONLY corrected JSON.`,
            }],
            thinking: false,
            temperature: 0.1,
            maxTokens: 3000,
            jsonMode: true,
            signal,
        });
        usage.promptTokens += result.usage.promptTokens;
        usage.completionTokens += result.usage.completionTokens;
        try {
            const obj = extractJson(result.content);
            if (!Value.Check(SkillMappingResponse, obj)) {
                throw new Error([...Value.Errors(SkillMappingResponse, obj)].slice(0, 3)
                    .map((e) => `${e.path}: ${e.message}`).join("; "));
            }
            const semantic = validateSkillMapping(input, obj);
            if (semantic) throw new Error(semantic);
            return { ...obj, usage, model: result.model };
        } catch (e) {
            lastErr = (e as Error).message;
            logger.warn({ attempt, err: lastErr }, "skill-mapping invalid output");
        }
    }
    throw new Error(`skill mapping failed: ${lastErr}`);
}
