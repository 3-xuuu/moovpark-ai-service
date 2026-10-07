import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { maskPii } from "../chat/pii.js";
import { streamChat } from "../llm/gateway.js";
import { logger } from "../logger.js";
import { SATISFACTION_CLASSIFICATION_PROMPT } from "../prompt/builder.js";

export const SatisfactionTopic = Type.Union([
    Type.Literal("TEACHER"),
    Type.Literal("CURRICULUM"),
    Type.Literal("FACILITIES"),
    Type.Literal("SCHEDULE"),
    Type.Literal("TUITION"),
    Type.Literal("COMMUNICATION"),
    Type.Literal("SAFETY"),
    Type.Literal("OTHER"),
]);
export type SatisfactionTopicT = Static<typeof SatisfactionTopic>;

export const SatisfactionSentiment = Type.Union([
    Type.Literal("POSITIVE"), Type.Literal("NEUTRAL"), Type.Literal("NEGATIVE"),
]);

const SatisfactionLanguage = Type.Union([
    Type.Literal("vi"), Type.Literal("en"), Type.Literal("th"), Type.Literal("id"),
    Type.Literal("ms"), Type.Literal("zh"), Type.Literal("fr"), Type.Literal("es"),
]);

export const SatisfactionClassificationRequest = Type.Object({
    root_id: Type.Optional(Type.Integer()),
    partner_id: Type.Optional(Type.Integer()),
    output_lang: SatisfactionLanguage,
    items: Type.Array(Type.Object({
        id: Type.String({ minLength: 1, maxLength: 100 }),
        source: Type.Union([
            Type.Literal("REVIEW"), Type.Literal("TESTIMONIAL"), Type.Literal("CHAT_FEEDBACK"),
            // Course-end survey (AI Insights §6.2 item 6): backend-built text from three answers + optional comment.
            Type.Literal("COURSE_SURVEY"),
        ]),
        rating: Type.Optional(Type.Union([Type.Integer({ minimum: 1, maximum: 5 }), Type.Null()])),
        text: Type.String({ minLength: 1, maxLength: 4000 }),
    }, { additionalProperties: false }), { minItems: 1, maxItems: 20 }),
}, { additionalProperties: false });
export type SatisfactionClassificationRequestT = Static<typeof SatisfactionClassificationRequest>;

export const SatisfactionClassificationResponse = Type.Object({
    classifications: Type.Array(Type.Object({
        id: Type.String({ minLength: 1, maxLength: 100 }),
        topics: Type.Array(SatisfactionTopic, { minItems: 1, maxItems: 3, uniqueItems: true }),
        sentiment: SatisfactionSentiment,
        summary: Type.String({ minLength: 5, maxLength: 500 }),
    }, { additionalProperties: false }), { minItems: 1, maxItems: 20 }),
}, { additionalProperties: false });
export type SatisfactionClassificationResponseT = Static<typeof SatisfactionClassificationResponse>;

const scrubText = (value: string): string => maskPii(value).masked
    .replace(/<(PHONE|EMAIL)_\d+>/g, (_match, kind: string) => kind === "PHONE" ? "[phone]" : "[email]");

export function scrubSatisfactionInput(input: SatisfactionClassificationRequestT): SatisfactionClassificationRequestT {
    return { ...input, items: input.items.map((item) => ({ ...item, text: scrubText(item.text) })) };
}

export function validateSatisfactionInput(input: SatisfactionClassificationRequestT): string | null {
    const ids = input.items.map((item) => item.id);
    return new Set(ids).size === ids.length ? null : "items must not contain duplicate ids";
}

export function validateSatisfactionClassification(
    input: SatisfactionClassificationRequestT,
    output: SatisfactionClassificationResponseT,
): string | null {
    const issues: string[] = [];
    const expectedIds = input.items.map((item) => item.id);
    const actualIds = output.classifications.map((item) => item.id);
    if (actualIds.length !== expectedIds.length || actualIds.some((id, index) => id !== expectedIds[index])) {
        issues.push("classifications must exactly copy input ids in order");
    }
    for (const result of output.classifications) {
        if (new Set(result.topics).size !== result.topics.length) issues.push(`${result.id} has duplicate topics`);
        if (result.topics.includes("OTHER") && result.topics.length > 1) {
            issues.push(`${result.id} must not combine OTHER with a specific topic`);
        }
        const source = input.items.find((item) => item.id === result.id);
        if (source?.rating != null && source.rating <= 2 && result.sentiment !== "NEGATIVE") {
            issues.push(`${result.id} with rating <= 2 must be NEGATIVE`);
        }
        if (/\b[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}\b/u.test(result.summary)
            || /(?:\+?\d[\s().-]*){8,}/u.test(result.summary)
            || /<(?:PHONE|EMAIL)_\d+>/u.test(result.summary)) {
            issues.push(`${result.id} summary must not expose contact PII`);
        }
    }
    return issues.length ? issues.join("; ") : null;
}

function extractJson(value: string): unknown {
    const text = value.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start < 0 || end <= start) throw new Error("no JSON object in model output");
    return JSON.parse(text.slice(start, end + 1));
}

export async function classifySatisfaction(input: SatisfactionClassificationRequestT, signal?: AbortSignal): Promise<
    SatisfactionClassificationResponseT & { usage: { promptTokens: number; completionTokens: number }; model: string }
> {
    const inputIssue = validateSatisfactionInput(input);
    if (inputIssue) throw new Error(`invalid satisfaction classification input: ${inputIssue}`);
    const scrubbed = scrubSatisfactionInput(input);
    const { root_id: _rootId, partner_id: _partnerId, ...modelInput } = scrubbed;
    const payload = JSON.stringify(modelInput).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
    const messages = [
        { role: "system" as const, content: SATISFACTION_CLASSIFICATION_PROMPT },
        { role: "user" as const, content: `<data type="satisfaction_classification_input">${payload}</data>\nReturn only JSON.` },
    ];
    const usage = { promptTokens: 0, completionTokens: 0 };
    let lastError = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
        if (signal?.aborted) throw new Error(`satisfaction classification aborted${lastError ? ` after: ${lastError}` : ""}`);
        const result = await streamChat({
            purpose: "satisfaction-classification",
            messages: attempt === 1 ? messages : [...messages, {
                role: "user" as const,
                content: `Your previous output was invalid: ${lastError}. Return ONLY corrected JSON.`,
            }],
            thinking: true,
            thinkingBudget: 2000,
            temperature: 0.2,
            maxTokens: 2000,
            jsonMode: true,
            signal,
        });
        usage.promptTokens += result.usage.promptTokens;
        usage.completionTokens += result.usage.completionTokens;
        try {
            const parsed = extractJson(result.content);
            if (!Value.Check(SatisfactionClassificationResponse, parsed)) {
                throw new Error([...Value.Errors(SatisfactionClassificationResponse, parsed)].slice(0, 5)
                    .map((error) => `${error.path}: ${error.message}`).join("; "));
            }
            const semantic = validateSatisfactionClassification(input, parsed);
            if (semantic) throw new Error(semantic);
            return { ...parsed, usage, model: result.model };
        } catch (error) {
            lastError = (error as Error).message;
            logger.warn({ attempt, err: lastError }, "satisfaction-classification invalid output");
        }
    }
    throw new Error(`satisfaction classification failed: ${lastError}`);
}
