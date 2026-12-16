import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { maskPii } from "../chat/pii.js";
import { streamChat } from "../llm/gateway.js";
import { logger } from "../logger.js";
import { GROWTH_PROFILE_PROMPT } from "../prompt/builder.js";

const Trend = Type.Union([Type.Literal("UP"), Type.Literal("STEADY"), Type.Literal("DOWN")]);
const Direction = Type.Union([Type.Literal("up"), Type.Literal("steady"), Type.Literal("down")]);
const Horizon = Type.Union([Type.Literal("1-3m"), Type.Literal("3-6m"), Type.Literal("6-12m")]);
const NullableText = Type.Union([Type.String({ maxLength: 1000 }), Type.Null()]);

export const GrowthProfileRequest = Type.Object({
    root_id: Type.Integer({ minimum: 1 }),
    partner_id: Type.Integer({ minimum: 1 }),
    lang: Type.String({ minLength: 2, maxLength: 8 }),
    student: Type.Object({
        placeholder: Type.Literal("{{child}}"),
        age: Type.Optional(Type.Union([Type.Number({ minimum: 0, maximum: 120 }), Type.Null()])),
        gender: Type.Optional(NullableText),
    }),
    skill_series: Type.Array(Type.Object({
        skill: Type.String({ minLength: 2, maxLength: 64, pattern: "^[a-z][a-z0-9_]+$" }),
        name: Type.String({ minLength: 1, maxLength: 120 }),
        trend: Trend,
        points: Type.Array(Type.Object({
            date: Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" }),
            score: Type.Number({ minimum: 0, maximum: 1 }),
        }), { minItems: 1, maxItems: 40 }),
    }), { maxItems: 50 }),
    courses_taken: Type.Optional(Type.Array(Type.Object({
        title: Type.String({ minLength: 1, maxLength: 300 }),
        level: Type.Optional(NullableText),
        program: Type.Optional(NullableText),
        from: Type.Optional(NullableText),
        to: Type.Optional(NullableText),
        completed: Type.Boolean(),
    }), { maxItems: 100 })),
    attendance_by_term: Type.Optional(Type.Array(Type.Object({
        term: Type.String({ minLength: 1, maxLength: 200 }),
        present: Type.Number({ minimum: 0 }),
        absent: Type.Number({ minimum: 0 }),
        late: Type.Number({ minimum: 0 }),
        excused: Type.Number({ minimum: 0 }),
    }), { maxItems: 50 })),
    homework_by_term: Type.Optional(Type.Array(Type.Object({
        term: Type.String({ minLength: 1, maxLength: 200 }),
        assigned: Type.Number({ minimum: 0 }),
        submitted: Type.Number({ minimum: 0 }),
        late: Type.Number({ minimum: 0 }),
    }), { maxItems: 50 })),
    session_notes_sample: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 2000 }), { maxItems: 30 })),
    past_report_guidance: Type.Optional(Type.Array(Type.Object({
        date: Type.Optional(NullableText),
        strengths: Type.Array(Type.String({ maxLength: 1000 }), { maxItems: 10 }),
        improvements: Type.Array(Type.String({ maxLength: 1000 }), { maxItems: 10 }),
        next_steps: Type.Array(Type.String({ maxLength: 1000 }), { maxItems: 10 }),
    }), { maxItems: 20 })),
    candidate_courses: Type.Array(Type.Object({
        id: Type.Integer(),
        title: Type.String({ minLength: 1, maxLength: 300 }),
        level: Type.Optional(NullableText),
        program: Type.Optional(NullableText),
        age_range: Type.Optional(NullableText),
        why_candidate: Type.String({ minLength: 1, maxLength: 1000 }),
    }), { maxItems: 50 }),
    moovpass: Type.Optional(Type.Union([Type.Object({
        scans: Type.Number({ minimum: 0 }),
        period_days: Type.Number({ minimum: 1 }),
    }), Type.Null()])),
}, { additionalProperties: false });
export type GrowthProfileRequestT = Static<typeof GrowthProfileRequest>;

export const GrowthProfileResponse = Type.Object({
    overview: Type.String({ minLength: 100, maxLength: 5000 }),
    skill_insights: Type.Array(Type.Object({
        skill: Type.String({ minLength: 2, maxLength: 64 }),
        direction: Direction,
        narrative: Type.String({ minLength: 1, maxLength: 1500 }),
    }), { maxItems: 50 }),
    learning_style: Type.Array(Type.String({ minLength: 1, maxLength: 500 }), { minItems: 1, maxItems: 5 }),
    roadmap: Type.Array(Type.Object({
        horizon: Horizon,
        goal: Type.String({ minLength: 1, maxLength: 1000 }),
        in_class: Type.Array(Type.String({ minLength: 1, maxLength: 500 }), { minItems: 1, maxItems: 5 }),
        at_home: Type.Array(Type.String({ minLength: 1, maxLength: 500 }), { minItems: 1, maxItems: 5 }),
        suggested_course_id: Type.Union([Type.Integer(), Type.Null()]),
    }), { minItems: 3, maxItems: 3 }),
    parent_tips: Type.Array(Type.String({ minLength: 1, maxLength: 500 }), { minItems: 3, maxItems: 5 }),
});
export type GrowthProfileResponseT = Static<typeof GrowthProfileResponse>;

const SCORE_LIKE = /\d+(?:[.,]\d+)?\s?%|\b\d+(?:[.,]\d+)?\s*\/\s*(?:5|10|100)\b|\b(?:score|điểm|points?)\s*[:=]?\s*\d/i;
export const MEDICAL_LABEL = /\b(?:adhd|autis(?:m|tic|me|mo)?|dyslex(?:ia|ic)|diagnos(?:is|ed|e)|disorder|developmental\s+delay|attention\s+deficit|hyperactiv\w*|gangguan\s+(?:perhatian|pemusatan|perkembangan|spektrum|belajar|hiperaktiv\w*|autis\w*|mental|emosi\w*|perilaku|tingkah\s+laku|bahasa|pertuturan)|keterlambatan\s+perkembangan|trastorno|retraso\s+del\s+desarrollo|retard\s+de\s+développement)\b|tự\s*k[ỷỉ](?!\s*luật)|rối\s*loạn|chậm\s*phát\s*triển|tăng\s*động|giảm\s*chú\s*ý|thiểu\s*năng|自闭|多动|发育迟缓|障碍|自閉症|発達障害|注意欠如|多動|ออทิสติก|สมาธิสั้น|พัฒนาการช้า|자폐|주의력결핍|과잉행동|발달지연/iu;
const VI_DIACRITICS = /[àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđ]/giu;
const LATIN_LANGUAGE_MARKERS: Record<string, RegExp> = {
    en: /\b(?:the|and|with|for|child|learning|class|home|their|through|from|that)\b/giu,
    id: /\b(?:dan|yang|untuk|dengan|anak|belajar|pembelajaran|dalam|dari|pada|kelas)\b/giu,
    ms: /\b(?:dan|yang|untuk|dengan|anak|belajar|pembelajaran|dalam|daripada|pada|kelas)\b/giu,
    fr: /\b(?:le|la|les|des|dans|avec|pour|enfant|apprentissage|classe|et|que|son|sa)\b/giu,
    es: /\b(?:el|la|los|las|de|del|con|para|niño|aprendizaje|clase|y|que|su)\b/giu,
};
const words = (s: string) => s.trim().split(/\s+/).filter(Boolean).length;
const scrubText = (s: string): string => maskPii(s).masked
    .replace(/<(PHONE|EMAIL)_\d+>/g, (_m, kind: string) => kind === "PHONE" ? "[phone]" : "[email]");

/** Remove contact PII from all free text before the child profile reaches the LLM. */
export function scrubGrowthProfileInput(input: GrowthProfileRequestT): GrowthProfileRequestT {
    const maybe = (value: string | null | undefined) => value == null ? value : scrubText(value);
    return {
        ...input,
        student: { ...input.student, gender: maybe(input.student.gender) },
        skill_series: input.skill_series.map((s) => ({ ...s, name: scrubText(s.name) })),
        courses_taken: input.courses_taken?.map((c) => ({
            ...c, title: scrubText(c.title), level: maybe(c.level), program: maybe(c.program),
        })),
        attendance_by_term: input.attendance_by_term?.map((a) => ({ ...a, term: scrubText(a.term) })),
        homework_by_term: input.homework_by_term?.map((h) => ({ ...h, term: scrubText(h.term) })),
        session_notes_sample: input.session_notes_sample?.map(scrubText),
        past_report_guidance: input.past_report_guidance?.map((g) => ({
            ...g,
            strengths: g.strengths.map(scrubText),
            improvements: g.improvements.map(scrubText),
            next_steps: g.next_steps.map(scrubText),
        })),
        candidate_courses: input.candidate_courses.map((c) => ({
            ...c,
            title: scrubText(c.title),
            level: maybe(c.level),
            program: maybe(c.program),
            age_range: maybe(c.age_range),
            why_candidate: scrubText(c.why_candidate),
        })),
    };
}

function outputText(output: GrowthProfileResponseT): string {
    return [
        output.overview,
        ...output.skill_insights.map((x) => x.narrative),
        ...output.learning_style,
        ...output.roadmap.flatMap((x) => [x.goal, ...x.in_class, ...x.at_home]),
        ...output.parent_tips,
    ].join("\n");
}

/** Cross-field and child-safety rules TypeBox cannot express. */
export function validateGrowthProfile(input: GrowthProfileRequestT, output: GrowthProfileResponseT): string | null {
    const issues: string[] = [];
    if (!output.overview.includes("{{child}}")) issues.push("overview must use the literal placeholder {{child}}");
    const cjk = ["zh", "ja", "th", "ko"].includes(input.lang);
    const overviewLength = cjk ? output.overview.length : words(output.overview);
    const [minOverview, maxOverview] = cjk ? [250, 1600] : [160, 360];
    if (overviewLength < minOverview || overviewLength > maxOverview) {
        issues.push(`overview length ${overviewLength} ${cjk ? "chars" : "words"} outside ${minOverview}–${maxOverview}`);
    }

    const expected = new Map(input.skill_series.map((s) => [s.skill, s.trend.toLowerCase()]));
    const seenSkills = new Set<string>();
    for (const insight of output.skill_insights) {
        const trend = expected.get(insight.skill);
        if (!trend) issues.push(`unknown skill ${insight.skill}`);
        if (seenSkills.has(insight.skill)) issues.push(`duplicate skill ${insight.skill}`);
        seenSkills.add(insight.skill);
        if (trend && insight.direction !== trend) {
            issues.push(`direction for ${insight.skill} must be ${trend}, got ${insight.direction}`);
        }
        if (words(insight.narrative) > 60) issues.push(`narrative for ${insight.skill} must be ≤ 60 words`);
    }
    for (const skill of expected.keys()) if (!seenSkills.has(skill)) issues.push(`missing skill ${skill}`);

    const allowedCourses = new Set(input.candidate_courses.map((c) => c.id));
    const requiredHorizons = new Set(["1-3m", "3-6m", "6-12m"]);
    const seenHorizons = new Set<string>();
    for (const step of output.roadmap) {
        if (seenHorizons.has(step.horizon)) issues.push(`duplicate horizon ${step.horizon}`);
        seenHorizons.add(step.horizon);
        if (step.suggested_course_id !== null && !allowedCourses.has(step.suggested_course_id)) {
            issues.push(`suggested_course_id ${step.suggested_course_id} is not in candidate_courses`);
        }
    }
    for (const horizon of requiredHorizons) if (!seenHorizons.has(horizon)) issues.push(`missing horizon ${horizon}`);
    const roadmapTexts = output.roadmap.map((step) => [step.goal, ...step.in_class, ...step.at_home]
        .join(" ").trim().toLowerCase());
    if (new Set(roadmapTexts).size !== roadmapTexts.length) issues.push("roadmap steps must progress instead of repeating identical content");

    const all = outputText(output);
    if (SCORE_LIKE.test(all)) issues.push("do not quote scores, percentages or x/10 numbers");
    const label = all.match(MEDICAL_LABEL);
    // Nêu đúng từ: lượt retry biết phải bỏ chữ nào (live eval 2026-10-07 lặp lại cùng lỗi khi chỉ báo chung chung).
    if (label) issues.push(`do not diagnose or use medical/psychological labels (found "${label[0]}"); remove the word and any disclaimer about it`);

    const viChars = (all.match(VI_DIACRITICS) ?? []).length;
    if (input.lang === "vi" && viChars < 8) issues.push("must be written in Vietnamese");
    const latinMarkers = LATIN_LANGUAGE_MARKERS[input.lang];
    if (latinMarkers && (all.match(latinMarkers) ?? []).length < 5) {
        issues.push(`must be written in ${{ en: "English", id: "Indonesian", ms: "Malay", fr: "French", es: "Spanish" }[input.lang]}`);
    }
    if (input.lang === "en" && (viChars > 10 || /[\u0E00-\u0E7F\u3040-\u30FF\u3400-\u9FFF\uAC00-\uD7AF]/u.test(all))) {
        issues.push("must be written in English");
    }
    const scriptCount = (pattern: RegExp) => (all.match(pattern) ?? []).length;
    if (input.lang === "th" && scriptCount(/[\u0E00-\u0E7F]/gu) < 20) issues.push("must be written in Thai");
    if (input.lang === "zh" && scriptCount(/[\u3400-\u9FFF]/gu) < 20) issues.push("must be written in Chinese");
    if (input.lang === "ja" && scriptCount(/[\u3040-\u30FF]/gu) < 20) issues.push("must be written in Japanese");
    if (input.lang === "ko" && scriptCount(/[\uAC00-\uD7AF]/gu) < 20) issues.push("must be written in Korean");
    return issues.length ? issues.join("; ") : null;
}

function extractJson(value: string): unknown {
    const text = value.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start < 0 || end <= start) throw new Error("no JSON object in model output");
    return JSON.parse(text.slice(start, end + 1));
}

/**
 * Live eval 2026-10-07: Qwen thỉnh thoảng viết tắt key `narrative` thành `narr` (cả 2 lượt thử) → hồ sơ
 * hỏng dù nội dung đúng. Đổi tên tất định các alias đã thấy trước khi kiểm schema; không đoán nội dung.
 */
export function normalizeSkillInsightKeys(value: unknown): unknown {
    if (!value || typeof value !== "object") return value;
    const insights = (value as { skill_insights?: unknown }).skill_insights;
    if (!Array.isArray(insights)) return value;
    for (const item of insights) {
        if (!item || typeof item !== "object") continue;
        const row = item as Record<string, unknown>;
        if (row.narrative !== undefined) continue;
        // Đúng MỘT key chữ lạ ngoài skill/direction → chính là narrative bị đổi tên (narr, description, insight…).
        // Nhiều key lạ thì không đoán; để schema báo lỗi và retry.
        const extra = Object.keys(row).filter((key) => key !== "skill" && key !== "direction");
        if (extra.length === 1 && typeof row[extra[0]!] === "string") {
            row.narrative = row[extra[0]!];
            delete row[extra[0]!];
        }
    }
    return value;
}

export async function generateGrowthProfile(input: GrowthProfileRequestT, signal?: AbortSignal): Promise<GrowthProfileResponseT & {
    usage: { promptTokens: number; completionTokens: number };
    model: string;
}> {
    const scrubbed = scrubGrowthProfileInput(input);
    const { root_id: _rootId, partner_id: _partnerId, ...modelInput } = scrubbed;
    const payload = JSON.stringify(modelInput).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
    const messages = [
        { role: "system" as const, content: GROWTH_PROFILE_PROMPT },
        { role: "user" as const, content: `<data type="growth_profile_input">${payload}</data>\nWrite the profile in language "${input.lang}". Return only JSON.` },
    ];
    const usage = { promptTokens: 0, completionTokens: 0 };
    let lastError = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
        if (signal?.aborted) throw new Error(`growth profile aborted${lastError ? ` after: ${lastError}` : ""}`);
        const result = await streamChat({
            purpose: "growth-profile",
            messages: attempt === 1 ? messages : [...messages, {
                role: "user" as const,
                content: `Your previous output was invalid: ${lastError}. Return ONLY corrected JSON. Every skill_insights item needs exactly the keys "skill", "direction" and "narrative" (a non-empty string).`,
            }],
            thinking: true,
            thinkingBudget: 3000,
            temperature: 0.4,
            maxTokens: 3000,
            jsonMode: true,
            signal,
        });
        usage.promptTokens += result.usage.promptTokens;
        usage.completionTokens += result.usage.completionTokens;
        try {
            const parsed = normalizeSkillInsightKeys(extractJson(result.content));
            if (!Value.Check(GrowthProfileResponse, parsed)) {
                throw new Error([...Value.Errors(GrowthProfileResponse, parsed)].slice(0, 5)
                    .map((e) => `${e.path}: ${e.message}`).join("; "));
            }
            const semantic = validateGrowthProfile(input, parsed);
            if (semantic) throw new Error(semantic);
            return { ...parsed, usage, model: result.model };
        } catch (error) {
            lastError = (error as Error).message;
            logger.warn({ attempt, err: lastError }, "growth-profile invalid output");
        }
    }
    throw new Error(`growth profile failed: ${lastError}`);
}
