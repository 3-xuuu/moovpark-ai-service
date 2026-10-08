import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { maskPii } from "../chat/pii.js";
import { streamChat } from "../llm/gateway.js";
import { logger } from "../logger.js";
import { SATISFACTION_SUMMARY_PROMPT } from "../prompt/builder.js";
import { SatisfactionTopic } from "./satisfaction-classification.js";

const Language = Type.Union([Type.Literal("vi"), Type.Literal("en"), Type.Literal("th"), Type.Literal("id"), Type.Literal("ms"), Type.Literal("zh"), Type.Literal("fr"), Type.Literal("es")]);
const SentimentCounts = {
    positive: Type.Integer({ minimum: 0 }),
    neutral: Type.Integer({ minimum: 0 }),
    negative: Type.Integer({ minimum: 0 }),
};
export const SatisfactionSummaryRequest = Type.Object({
    root_id: Type.Integer({ minimum: 1 }), partner_id: Type.Integer({ minimum: 1 }), output_lang: Language,
    month: Type.String({ pattern: "^\\d{4}-\\d{2}$" }),
    metrics: Type.Object({
        total: Type.Integer({ minimum: 1 }), ...SentimentCounts,
        average_rating: Type.Union([Type.Number({ minimum: 1, maximum: 5 }), Type.Null()]),
        topics: Type.Array(Type.Object({
            topic: SatisfactionTopic, count: Type.Integer({ minimum: 1 }), ...SentimentCounts,
        }, { additionalProperties: false }), { maxItems: 8 }),
    }, { additionalProperties: false }),
    examples: Type.Array(Type.Object({
        id: Type.String({ minLength: 1, maxLength: 140 }),
        topics: Type.Array(SatisfactionTopic, { minItems: 1, maxItems: 3, uniqueItems: true }),
        sentiment: Type.Union([Type.Literal("POSITIVE"), Type.Literal("NEUTRAL"), Type.Literal("NEGATIVE")]),
        summary: Type.String({ minLength: 1, maxLength: 500 }),
    }, { additionalProperties: false }), { minItems: 2, maxItems: 30 }),
}, { additionalProperties: false });
export type SatisfactionSummaryRequestT = Static<typeof SatisfactionSummaryRequest>;
export const SatisfactionSummaryResponse = Type.Object({
    top_praises: Type.Array(Type.String({ minLength: 5, maxLength: 300 }), { maxItems: 3 }),
    recurring_issues: Type.Array(Type.String({ minLength: 5, maxLength: 300 }), { maxItems: 3 }),
    representative_quote_ids: Type.Array(Type.String({ minLength: 1, maxLength: 140 }), { minItems: 2, maxItems: 3, uniqueItems: true }),
}, { additionalProperties: false });
export type SatisfactionSummaryResponseT = Static<typeof SatisfactionSummaryResponse>;

const scrubText = (value: string): string => maskPii(value).masked
    .replace(/<(PHONE|EMAIL)_\d+>/g, (_match, kind: string) => kind === "PHONE" ? "[phone]" : "[email]");

export function scrubSatisfactionSummaryInput(input: SatisfactionSummaryRequestT): SatisfactionSummaryRequestT {
    return { ...input, examples: input.examples.map((item) => ({ ...item, summary: scrubText(item.summary) })) };
}

export function validateSatisfactionSummaryInput(input: SatisfactionSummaryRequestT): string | null {
    if (input.metrics.positive + input.metrics.neutral + input.metrics.negative !== input.metrics.total) {
        return "sentiment counts must equal total";
    }
    if (new Set(input.examples.map((item) => item.id)).size !== input.examples.length) {
        return "examples must not contain duplicate ids";
    }
    for (const topic of input.metrics.topics) {
        if (topic.positive + topic.neutral + topic.negative !== topic.count) {
            return `${topic.topic} sentiment counts must equal topic count`;
        }
    }
    return null;
}

export function validateSatisfactionSummary(
    input: SatisfactionSummaryRequestT,
    output: SatisfactionSummaryResponseT,
): string | null {
    const allowed = new Set(input.examples.map((item) => item.id));
    if (output.representative_quote_ids.some((id) => !allowed.has(id))) {
        return "quote ids must be distinct input ids";
    }
    const selected = input.examples.filter((item) => output.representative_quote_ids.includes(item.id));
    const positive = input.examples.filter((item) => item.sentiment === "POSITIVE");
    const negative = input.examples.filter((item) => item.sentiment === "NEGATIVE");
    if (output.top_praises.length && !positive.length) return "praises require positive evidence";
    if (output.recurring_issues.length && negative.length < 2) return "recurring issues require at least two negative examples";
    if (positive.length && negative.length
        && (!selected.some((item) => item.sentiment === "POSITIVE") || !selected.some((item) => item.sentiment === "NEGATIVE"))) {
        return "representative quote ids must cover both positive and negative evidence";
    }
    const prose = [...output.top_praises, ...output.recurring_issues].join("\n");
    if (/\d/u.test(prose)) return "summary prose must not expose numeric metrics";
    if (/\b[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}\b/u.test(prose)
        || /(?:\+?\d[\s().-]*){8,}/u.test(prose)
        || /<(?:PHONE|EMAIL)_\d+>/u.test(prose)) {
        return "summary prose must not expose contact PII";
    }
    return null;
}

export async function generateSatisfactionSummary(input: SatisfactionSummaryRequestT, signal?: AbortSignal) {
    const inputIssue = validateSatisfactionSummaryInput(input);
    if (inputIssue) throw new Error(`invalid satisfaction summary input: ${inputIssue}`);
    const scrubbed = scrubSatisfactionSummaryInput(input);
    const { root_id: _root, partner_id: _partner, ...modelInput } = scrubbed;
    const messages = [{ role: "system" as const, content: SATISFACTION_SUMMARY_PROMPT }, { role: "user" as const, content: `<data type="satisfaction_summary_input">${JSON.stringify(modelInput).replace(/</g, "\\u003c")}</data>\nWrite in language "${input.output_lang}". Return only JSON.` }];
    let lastError = "";
    const usage = { promptTokens: 0, completionTokens: 0 };
    for (let attempt = 1; attempt <= 2; attempt++) {
        const result = await streamChat({ purpose: "satisfaction-summary", messages: attempt === 1 ? messages : [...messages, { role: "user" as const, content: `Previous output invalid: ${lastError}. Return corrected JSON only.` }], thinking: true, thinkingBudget: 2000, temperature: 0.2, maxTokens: 900, jsonMode: true, signal });
        usage.promptTokens += result.usage.promptTokens; usage.completionTokens += result.usage.completionTokens;
        try {
            const text = result.content.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
            const parsed = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
            if (!Value.Check(SatisfactionSummaryResponse, parsed)) throw new Error([...Value.Errors(SatisfactionSummaryResponse, parsed)][0]?.message ?? "invalid response");
            const semantic = validateSatisfactionSummary(input, parsed);
            if (semantic) throw new Error(semantic);
            return { ...parsed, model: result.model, usage };
        } catch (error) {
            lastError = (error as Error).message;
            logger.warn({ attempt, err: lastError }, "satisfaction-summary invalid output");
        }
    }
    throw new Error(`satisfaction summary failed: ${lastError}`);
}
