import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { maskPii } from "../chat/pii.js";
import { streamChat } from "../llm/gateway.js";
import { logger } from "../logger.js";
import { TEACHER_COACHING_PROMPT } from "../prompt/builder.js";

const Language = Type.Union([Type.Literal("vi"), Type.Literal("en"), Type.Literal("th"), Type.Literal("id"), Type.Literal("ms"), Type.Literal("zh"), Type.Literal("fr"), Type.Literal("es")]);
const MetricDirection = Type.Union([Type.Literal("GOOD"), Type.Literal("WATCH"), Type.Literal("NEUTRAL")]);

export const TeacherCoachingRequest = Type.Object({
    root_id: Type.Integer({ minimum: 1 }),
    partner_id: Type.Integer({ minimum: 1 }),
    teacher_id: Type.Integer({ minimum: 1 }),
    output_lang: Language,
    month: Type.String({ pattern: "^\\d{4}-\\d{2}$" }),
    metrics: Type.Object({
        review_count: Type.Integer({ minimum: 0 }),
        completed_class_count: Type.Integer({ minimum: 0 }),
        average_rating: Type.Union([Type.Number({ minimum: 1, maximum: 5 }), Type.Null()]),
        on_time_attendance_rate: Type.Union([Type.Number({ minimum: 0, maximum: 100 }), Type.Null()]),
        session_note_coverage_rate: Type.Union([Type.Number({ minimum: 0, maximum: 100 }), Type.Null()]),
        report_submission_lag_days: Type.Union([Type.Number({ minimum: 0 }), Type.Null()]),
        ai_draft_edit_rate: Type.Union([Type.Number({ minimum: 0, maximum: 100 }), Type.Null()]),
        student_retention_rate: Type.Union([Type.Number({ minimum: 0, maximum: 100 }), Type.Null()]),
        assignment_feedback_rate: Type.Union([Type.Number({ minimum: 0, maximum: 100 }), Type.Null()]),
    }, { additionalProperties: false }),
    metric_signals: Type.Array(Type.Object({
        code: Type.String({ minLength: 2, maxLength: 80 }),
        direction: MetricDirection,
        label: Type.String({ minLength: 2, maxLength: 120 }),
        evidence_id: Type.String({ minLength: 1, maxLength: 140 }),
    }, { additionalProperties: false }), { minItems: 2, maxItems: 12 }),
    evidence: Type.Array(Type.Object({
        id: Type.String({ minLength: 1, maxLength: 140 }),
        kind: Type.Union([Type.Literal("METRIC"), Type.Literal("REVIEW_TOPIC"), Type.Literal("ASSIGNMENT_FEEDBACK")]),
        sentiment: Type.Union([Type.Literal("POSITIVE"), Type.Literal("NEUTRAL"), Type.Literal("NEGATIVE")]),
        summary: Type.String({ minLength: 1, maxLength: 500 }),
    }, { additionalProperties: false }), { minItems: 3, maxItems: 30 }),
}, { additionalProperties: false });
export type TeacherCoachingRequestT = Static<typeof TeacherCoachingRequest>;

const CoachingItem = Type.Object({
    title: Type.String({ minLength: 4, maxLength: 120 }),
    evidence_ids: Type.Array(Type.String({ minLength: 1, maxLength: 140 }), { minItems: 1, maxItems: 3, uniqueItems: true }),
    note: Type.Optional(Type.String({ minLength: 8, maxLength: 360 })),
    action: Type.Optional(Type.String({ minLength: 8, maxLength: 360 })),
}, { additionalProperties: false });

export const TeacherCoachingResponse = Type.Object({
    strengths: Type.Array(CoachingItem, { minItems: 2, maxItems: 2 }),
    improvements: Type.Array(CoachingItem, { minItems: 1, maxItems: 2 }),
    tone_note: Type.String({ minLength: 8, maxLength: 360 }),
}, { additionalProperties: false });
export type TeacherCoachingResponseT = Static<typeof TeacherCoachingResponse>;

const scrubText = (value: string): string => maskPii(value).masked
    .replace(/<(PHONE|EMAIL)_\d+>/g, (_match, kind: string) => kind === "PHONE" ? "[phone]" : "[email]");

export function scrubTeacherCoachingInput(input: TeacherCoachingRequestT): TeacherCoachingRequestT {
    return {
        ...input,
        evidence: input.evidence.map((item) => ({ ...item, summary: scrubText(item.summary) })),
        metric_signals: input.metric_signals.map((item) => ({ ...item, label: scrubText(item.label) })),
    };
}

export function validateTeacherCoachingInput(input: TeacherCoachingRequestT): string | null {
    if (input.metrics.review_count < 5) return "at least 5 reviews required";
    if (input.metrics.completed_class_count < 1) return "at least 1 completed class required";
    const evidenceIds = new Set(input.evidence.map((item) => item.id));
    if (evidenceIds.size !== input.evidence.length) return "evidence ids must be unique";
    const signalIds = new Set(input.metric_signals.map((item) => item.evidence_id));
    for (const id of signalIds) {
        if (!evidenceIds.has(id)) return `metric signal evidence_id not found: ${id}`;
    }
    const positiveEvidence = input.evidence.filter((item) => item.sentiment === "POSITIVE").length;
    const watchSignals = input.metric_signals.filter((item) => item.direction === "WATCH").length
        + input.evidence.filter((item) => item.sentiment === "NEGATIVE").length;
    if (positiveEvidence < 2) return "at least 2 positive evidence items required";
    if (watchSignals < 1) return "at least 1 improvement signal required";
    return null;
}

// Live eval 2026-10-07: "chấm điểm bài tập" (GV chấm bài cho học sinh) và "kỷ luật lớp học" (quản lý lớp)
// là việc giảng dạy hợp lệ nhưng bị chặn nhầm. Chỉ cấm khi không đi với bài/lớp — vẫn chặn chấm điểm/kỷ luật GV.
const forbidden = /\b(?:kpi|salary|bonus|rank|ranking|score|punish|penalty|lương|thưởng|xếp hạng|chấm điểm(?! bài)|kỷ luật(?! (?:lớp|trong lớp)))\b/iu;

export function validateTeacherCoaching(input: TeacherCoachingRequestT, output: TeacherCoachingResponseT): string | null {
    const allowed = new Set(input.evidence.map((item) => item.id));
    const evidenceById = new Map(input.evidence.map((item) => [item.id, item]));
    const directionById = new Map(input.metric_signals.map((item) => [item.evidence_id, item.direction]));
    const used = new Set<string>();
    const texts = [output.tone_note];
    for (const [kind, items] of [["strength", output.strengths], ["improvement", output.improvements]] as const) {
        for (const item of items) {
            let hasImprovementEvidence = false;
            for (const id of item.evidence_ids) {
                if (!allowed.has(id)) return "evidence ids must come from input";
                if (used.has(id)) return `evidence id ${id} must not be reused across coaching items`;
                used.add(id);
                const evidence = evidenceById.get(id);
                const direction = directionById.get(id);
                if (kind === "strength" && (evidence?.sentiment === "NEGATIVE" || direction === "WATCH")) {
                    return `strength must not cite negative or WATCH evidence: ${id}`;
                }
                if (evidence?.sentiment === "NEGATIVE" || direction === "WATCH") hasImprovementEvidence = true;
            }
            if (kind === "improvement" && !hasImprovementEvidence) {
                return "each improvement must cite NEGATIVE or WATCH evidence";
            }
            if (item.note) texts.push(item.note);
            if (item.action) texts.push(item.action);
            texts.push(item.title);
        }
    }
    if (output.strengths.some((item) => !item.note)) return "each strength needs note";
    if (output.improvements.some((item) => !item.action)) return "each improvement needs action";
    const prose = texts.join("\n");
    const digit = /\d/u.exec(prose);
    if (digit) {
        // Kèm đoạn chứa số để lượt retry viết lại đúng chỗ (live eval: model hay giữ "1-2 câu", "5 phút").
        const around = prose.slice(Math.max(0, digit.index - 30), digit.index + 30).replace(/\s+/g, " ");
        return `coaching prose must not expose numeric metrics or any digits (found near "${around}"); write numbers as words or remove them`;
    }
    // Nêu đúng từ vi phạm: lượt retry nhờ đó biết phải bỏ từ nào thay vì đoán lại cả đoạn.
    const hit = prose.match(forbidden);
    if (hit) return `coaching prose must not mention KPI, salary, ranking, scoring, or punishment (found "${hit[0]}")`;
    if (/\b[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}\b/u.test(prose)
        || /(?:\+?\d[\s().-]*){8,}/u.test(prose)
        || /<(?:PHONE|EMAIL)_\d+>/u.test(prose)) {
        return "coaching prose must not expose contact PII";
    }
    return null;
}

export async function generateTeacherCoaching(input: TeacherCoachingRequestT, signal?: AbortSignal) {
    const inputIssue = validateTeacherCoachingInput(input);
    if (inputIssue) throw new Error(`invalid teacher coaching input: ${inputIssue}`);
    const scrubbed = scrubTeacherCoachingInput(input);
    const { root_id: _root, partner_id: _partner, teacher_id: _teacher, ...modelInput } = scrubbed;
    const messages = [
        { role: "system" as const, content: TEACHER_COACHING_PROMPT },
        { role: "user" as const, content: `<data type="teacher_coaching_input">${JSON.stringify(modelInput).replace(/</g, "\\u003c")}</data>\nWrite in language "${input.output_lang}". Return only JSON.` },
    ];
    let lastError = "";
    const usage = { promptTokens: 0, completionTokens: 0 };
    for (let attempt = 1; attempt <= 2; attempt++) {
        const result = await streamChat({
            purpose: "teacher-coaching",
            messages: attempt === 1 ? messages : [...messages, { role: "user" as const, content: `Previous output invalid: ${lastError}. Return corrected JSON only.` }],
            thinking: true,
            thinkingBudget: 2000,
            temperature: 0.2,
            maxTokens: 900,
            jsonMode: true,
            signal,
        });
        usage.promptTokens += result.usage.promptTokens;
        usage.completionTokens += result.usage.completionTokens;
        try {
            const text = result.content.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
            const parsed = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
            if (!Value.Check(TeacherCoachingResponse, parsed)) throw new Error([...Value.Errors(TeacherCoachingResponse, parsed)][0]?.message ?? "invalid response");
            const semantic = validateTeacherCoaching(input, parsed);
            if (semantic) throw new Error(semantic);
            return { ...parsed, model: result.model, usage };
        } catch (error) {
            lastError = (error as Error).message;
            logger.warn({ attempt, err: lastError }, "teacher-coaching invalid output");
        }
    }
    throw new Error(`teacher coaching failed: ${lastError}`);
}
