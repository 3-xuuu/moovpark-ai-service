import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { maskPii } from "../chat/pii.js";
import { streamChat } from "../llm/gateway.js";
import { logger } from "../logger.js";
import { CHURN_EXPLANATION_PROMPT } from "../prompt/builder.js";

export const ChurnSignalCode = Type.Union([
    Type.Literal("ATTENDANCE_DROP"),
    Type.Literal("CONSECUTIVE_UNEXCUSED_ABSENCE"),
    Type.Literal("OVERDUE_TUITION"),
    Type.Literal("LOW_REVIEW"),
    Type.Literal("FREQUENT_LEAVE_REQUESTS"),
    Type.Literal("MOOVPASS_SCAN_DROP"),
    Type.Literal("CLASS_ENDING_NO_NEXT_ENROLLMENT"),
    Type.Literal("REPORT_SCORE_DECLINE"),
]);
export type ChurnSignalCodeT = Static<typeof ChurnSignalCode>;

const ChurnLanguage = Type.Union([
    Type.Literal("vi"), Type.Literal("en"), Type.Literal("th"), Type.Literal("id"),
    Type.Literal("ms"), Type.Literal("zh"), Type.Literal("fr"), Type.Literal("es"),
]);

const nullableNumber = Type.Union([Type.Number(), Type.Null()]);
const nullableDate = Type.Union([Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" }), Type.Null()]);
const nullableContext = Type.Union([Type.String({ maxLength: 1000 }), Type.Null()]);

export const ChurnExplanationRequest = Type.Object({
    root_id: Type.Integer({ minimum: 1 }),
    partner_id: Type.Integer({ minimum: 1 }),
    lang: ChurnLanguage,
    student: Type.Object({
        placeholder: Type.Literal("{{child}}"),
        age: Type.Optional(Type.Union([Type.Number({ minimum: 0, maximum: 120 }), Type.Null()])),
    }, { additionalProperties: false }),
    score: Type.Integer({ minimum: 30, maximum: 100 }),
    level: Type.Union([Type.Literal("MEDIUM"), Type.Literal("HIGH")]),
    signals: Type.Array(Type.Object({
        code: ChurnSignalCode,
        points: Type.Integer({ minimum: 1, maximum: 100 }),
        current_value: Type.Number(),
        baseline_value: Type.Optional(nullableNumber),
        occurrences: Type.Integer({ minimum: 0 }),
        evidence_date: Type.Optional(nullableDate),
        context: Type.Optional(nullableContext),
    }, { additionalProperties: false }), { minItems: 1, maxItems: 8 }),
}, { additionalProperties: false });
export type ChurnExplanationRequestT = Static<typeof ChurnExplanationRequest>;

export const ChurnExplanationResponse = Type.Object({
    reason: Type.String({ minLength: 20, maxLength: 1000 }),
    evidence_codes: Type.Array(ChurnSignalCode, { minItems: 1, maxItems: 8 }),
    approach: Type.Array(Type.String({ minLength: 5, maxLength: 500 }), { minItems: 1, maxItems: 3 }),
    message_draft: Type.String({ minLength: 20, maxLength: 1500 }),
}, { additionalProperties: false });
export type ChurnExplanationResponseT = Static<typeof ChurnExplanationResponse>;

const MEDICAL_LABEL = /\b(?:adhd|autis(?:m|tic|me|mo)?|dyslex(?:ia|ic)|diagnos(?:is|ed|e)|disorder|developmental\s+delay|attention\s+deficit|hyperactiv\w*|gangguan|keterlambatan\s+perkembangan|trastorno|retraso\s+del\s+desarrollo|retard\s+de\s+développement)\b|tự\s*k[ỷỉ]|rối\s*loạn|chậm\s*phát\s*triển|tăng\s*động|giảm\s*chú\s*ý|自闭|多动|发育迟缓|障碍|ออทิสติก|สมาธิสั้น|พัฒนาการช้า/iu;
const CHILD_LABEL = /\b(?:lazy|problem child|bad child|unmotivated|undisciplined|difficult child|nakal|malas|paresseux|indiscipliné|perezoso|problemático)\b|lười\s*(?:biếng|học)?|hư\s*(?:hỏng)?|vô\s*kỷ\s*luật|trẻ\s*cá\s*biệt|坏孩子|懒惰|เด็กเกเร|ขี้เกียจ/iu;
const INTERNAL_RISK_LABEL = /\b(?:churn|dropout|attrition|at[- ]risk|risk score|risk level)\b|nguy\s*cơ\s*nghỉ\s*học|điểm\s*rủi\s*ro|mức\s*rủi\s*ro|risiko\s*berhenti|risque\s*d.abandon|riesgo\s*de\s*abandono|流失风险|退学风险|ความเสี่ยง.*ลาออก/iu;
const VI_DIACRITICS = /[àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđ]/giu;
const LATIN_LANGUAGE_MARKERS: Record<string, RegExp> = {
    en: /\b(?:the|and|with|for|child|class|family|learning|noticed|support)\b/giu,
    id: /\b(?:dan|yang|untuk|dengan|anak|kelas|keluarga|belajar|dukungan)\b/giu,
    ms: /\b(?:dan|yang|untuk|dengan|anak|kelas|keluarga|belajar|sokongan)\b/giu,
    fr: /\b(?:le|la|les|des|dans|avec|pour|enfant|classe|famille|soutien|et)\b/giu,
    es: /\b(?:el|la|los|las|de|del|con|para|niño|clase|familia|apoyo|y)\b/giu,
};
const LANGUAGE_NAMES: Record<string, string> = {
    en: "English", id: "Indonesian", ms: "Malay", fr: "French", es: "Spanish",
};
const ALLOWED_POINTS: Record<ChurnSignalCodeT, readonly number[]> = {
    ATTENDANCE_DROP: [25],
    CONSECUTIVE_UNEXCUSED_ABSENCE: [30, 40],
    OVERDUE_TUITION: [20, 30],
    LOW_REVIEW: [15],
    FREQUENT_LEAVE_REQUESTS: [15, 20],
    MOOVPASS_SCAN_DROP: [10],
    CLASS_ENDING_NO_NEXT_ENROLLMENT: [20],
    REPORT_SCORE_DECLINE: [15],
};

const scrubText = (value: string): string => maskPii(value).masked
    .replace(/<(PHONE|EMAIL)_\d+>/g, (_match, kind: string) => kind === "PHONE" ? "[phone]" : "[email]");

/** Xóa thông tin liên hệ khỏi context tùy chọn trước khi gửi sang LLM. */
export function scrubChurnExplanationInput(input: ChurnExplanationRequestT): ChurnExplanationRequestT {
    return {
        ...input,
        signals: input.signals.map((signal) => ({
            ...signal,
            context: signal.context == null ? signal.context : scrubText(signal.context),
        })),
    };
}

/** D1 guarantees one row per signal; reject malformed callers before spending an LLM call. */
export function validateChurnExplanationInput(input: ChurnExplanationRequestT): string | null {
    const issues: string[] = [];
    const codes = input.signals.map((signal) => signal.code);
    if (new Set(codes).size !== codes.length) issues.push("signals must not contain duplicate codes");
    for (const signal of input.signals) {
        if (!ALLOWED_POINTS[signal.code].includes(signal.points)) {
            issues.push(`${signal.code} has invalid D1 points ${signal.points}`);
        }
    }
    const expectedScore = Math.min(100, input.signals.reduce((sum, signal) => sum + signal.points, 0));
    if (input.score !== expectedScore) issues.push(`score must equal capped D1 signal total ${expectedScore}`);
    const expectedLevel = input.score >= 60 ? "HIGH" : "MEDIUM";
    if (input.level !== expectedLevel) issues.push(`level must be ${expectedLevel} for score ${input.score}`);
    return issues.length ? issues.join("; ") : null;
}

function outputText(output: ChurnExplanationResponseT): string {
    return [output.reason, ...output.approach, output.message_draft].join("\n");
}

/** Luật chéo: output chỉ được diễn giải đúng evidence BE, không dán nhãn trẻ hay lộ điểm nội bộ. */
export function validateChurnExplanation(input: ChurnExplanationRequestT, output: ChurnExplanationResponseT): string | null {
    const issues: string[] = [];
    const expected = input.signals.map((signal) => signal.code);
    const uniqueInput = new Set(expected);
    if (uniqueInput.size !== expected.length) issues.push("input signals must not contain duplicate codes");
    if (output.evidence_codes.length !== expected.length || output.evidence_codes.some((code, index) => code !== expected[index])) {
        issues.push("evidence_codes must exactly copy input signal codes in order");
    }
    if (!output.reason.includes("{{child}}")) issues.push("reason must use the literal placeholder {{child}}");
    if (!output.message_draft.includes("{{child}}")) issues.push("message_draft must use the literal placeholder {{child}}");

    const all = outputText(output);
    if (/\d/u.test(all)) issues.push("do not quote or recalculate numeric evidence");
    if (MEDICAL_LABEL.test(all)) issues.push("do not diagnose or use medical/psychological labels");
    if (CHILD_LABEL.test(all)) issues.push("do not label or blame the child");
    if (INTERNAL_RISK_LABEL.test(output.message_draft)) issues.push("message_draft must not expose internal churn/risk labels");
    if (/\b(?:debt|owe|overdue payment|collection|pay immediately)\b|nợ\s*học\s*phí|quá\s*hạn\s*thanh\s*toán|thanh\s*toán\s*ngay/iu.test(output.message_draft)) {
        issues.push("message_draft must use a discreet administrative check-in for payment signals");
    }
    if (new Set(output.approach.map((item) => item.trim().toLowerCase())).size !== output.approach.length) {
        issues.push("approach items must be distinct");
    }

    const viChars = (all.match(VI_DIACRITICS) ?? []).length;
    const latinMarkers = LATIN_LANGUAGE_MARKERS[input.lang];
    if (input.lang === "vi" && viChars < 4) issues.push("must be written in Vietnamese");
    if (latinMarkers && (all.match(latinMarkers) ?? []).length < 3) {
        issues.push(`must be written in ${LANGUAGE_NAMES[input.lang] ?? input.lang}`);
    }
    if (input.lang === "en" && (viChars > 5 || /[\u0E00-\u0E7F\u3400-\u9FFF]/u.test(all))) issues.push("must be written in English");
    const count = (pattern: RegExp) => (all.match(pattern) ?? []).length;
    if (input.lang === "th" && count(/[\u0E00-\u0E7F]/gu) < 12) issues.push("must be written in Thai");
    if (input.lang === "zh" && count(/[\u3400-\u9FFF]/gu) < 12) issues.push("must be written in Chinese");
    return issues.length ? issues.join("; ") : null;
}

function extractJson(value: string): unknown {
    const text = value.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start < 0 || end <= start) throw new Error("no JSON object in model output");
    return JSON.parse(text.slice(start, end + 1));
}

export async function generateChurnExplanation(input: ChurnExplanationRequestT, signal?: AbortSignal): Promise<ChurnExplanationResponseT & {
    usage: { promptTokens: number; completionTokens: number };
    model: string;
}> {
    const inputIssue = validateChurnExplanationInput(input);
    if (inputIssue) throw new Error(`invalid churn explanation input: ${inputIssue}`);
    const scrubbed = scrubChurnExplanationInput(input);
    const { root_id: _rootId, partner_id: _partnerId, ...modelInput } = scrubbed;
    const payload = JSON.stringify(modelInput).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
    const messages = [
        { role: "system" as const, content: CHURN_EXPLANATION_PROMPT },
        { role: "user" as const, content: `<data type="churn_explanation_input">${payload}</data>\nWrite in language "${input.lang}". Return only JSON.` },
    ];
    const usage = { promptTokens: 0, completionTokens: 0 };
    let lastError = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
        if (signal?.aborted) throw new Error(`churn explanation aborted${lastError ? ` after: ${lastError}` : ""}`);
        const result = await streamChat({
            purpose: "churn-explanation",
            messages: attempt === 1 ? messages : [...messages, {
                role: "user" as const,
                content: `Your previous output was invalid: ${lastError}. Return ONLY corrected JSON.`,
            }],
            thinking: true,
            thinkingBudget: 2000,
            temperature: 0.3,
            maxTokens: 1200,
            jsonMode: true,
            signal,
        });
        usage.promptTokens += result.usage.promptTokens;
        usage.completionTokens += result.usage.completionTokens;
        try {
            const parsed = extractJson(result.content);
            if (!Value.Check(ChurnExplanationResponse, parsed)) {
                throw new Error([...Value.Errors(ChurnExplanationResponse, parsed)].slice(0, 5)
                    .map((error) => `${error.path}: ${error.message}`).join("; "));
            }
            const semantic = validateChurnExplanation(input, parsed);
            if (semantic) throw new Error(semantic);
            return { ...parsed, usage, model: result.model };
        } catch (error) {
            lastError = (error as Error).message;
            logger.warn({ attempt, err: lastError }, "churn-explanation invalid output");
        }
    }
    throw new Error(`churn explanation failed: ${lastError}`);
}
