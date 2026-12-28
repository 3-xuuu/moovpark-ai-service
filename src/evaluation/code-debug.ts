import { Type, type Static } from "@sinclair/typebox";
import { AiActionError } from "../billing/charged.js";
import { streamChat, type LlmMessage } from "../llm/gateway.js";
import { logger } from "../logger.js";
import { CODE_DEBUG_PROMPT } from "../prompt/builder.js";
import { parseJson, scrub, VI_MARKS, viShare, CJK, type ApiError } from "./activity-generate.js";
import { ADDRESS, newLanguage, REPLY_LANGUAGE_NAME, ReplyLanguageSchema, withoutQuotes, wrongAddress, wrongLanguage } from "./reply-language.js";

/**
 * code-debug — học sinh làm bài lập trình bằng chữ (CODE_TEXT) bị lỗi hoặc ra sai, bấm "Nhờ AI tìm lỗi" → giải thích chỗ sai
 * + số dòng. Hợp đồng do BE moov-app viết (AI_CODE_DEBUG_HOP_DONG.md, 01/12/2026), `failedTests` BE thêm cùng ngày.
 *
 * Request không có lời giải mẫu; moov-app tự chặn câu trả lời chứa lời giải mẫu (CodeLeaks: từ 2 dòng đáng kể). Ở đây chặn
 * trước: tối đa 1 dòng code mới (không có trong code học sinh). Không ghi `code`/`error` vào log: học sinh có thể gõ tên, SĐT.
 */
export const CodeDebugRequest = Type.Object(
    {
        language: Type.Union([Type.Literal("python"), Type.Literal("javascript")]),
        code: Type.String({ minLength: 1, maxLength: 20_000 }),
        // Rỗng khi code chạy được nhưng ra sai; chạy quá giờ thì là 1 câu tiếng Việt của moov-app.
        error: Type.Optional(Type.String({ maxLength: 2_000 })),
        task: Type.Optional(Type.String({ maxLength: 50_000 })),
        // Test HIỆN đang sai (moov-app không bao giờ gửi test ẩn), tối đa 5. Trần 5.000 = trần đầu ra của trình chạy, rộng hơn 2.000 BE ghi.
        failedTests: Type.Optional(
            Type.Array(
                Type.Object(
                    { input: Type.String({ maxLength: 5_000 }), expected: Type.String({ maxLength: 5_000 }), actual: Type.String({ maxLength: 5_000 }) },
                    { additionalProperties: false },
                ),
                { maxItems: 5 },
            ),
        ),
        // Tiếng của câu giải thích (issue 22, 28/12); thiếu thì tiếng Việt như trước. `language` là ngôn ngữ lập trình.
        answer_language: Type.Optional(ReplyLanguageSchema),
    },
    { additionalProperties: false },
);
export type CodeDebugRequestT = Static<typeof CodeDebugRequest>;

export const CODE_DEBUG_INVALID: ApiError = { code: "CODE_DEBUG_INVALID", message: "Chưa tìm được lỗi cho đoạn mã này. Em thử lại nhé." };
/** Moov cắt ở 1.200 ký tự; bắt model viết ngắn hơn để không bị cắt giữa câu. */
export const EXPLANATION_MAX = 1_200;

const RUNTIME = {
    python: "Python 3.13 in the browser (Pyodide). input() reads one line and raises EOFError when there is no more input. Standard library only, no files, no network.",
    javascript: "JavaScript in the browser (QuickJS). readline() returns the next input line as a string, or null when there is no more input; console.log prints. There is no require, process, prompt or alert.",
} as const;

/** Mỗi dòng code đánh số "N| " để model chỉ đúng dòng (học sinh và moov-app đếm dòng từ 1). */
const numbered = (code: string) => code.replace(/\r\n?/g, "\n").split("\n").map((line, i) => `${i + 1}| ${line}`).join("\n");
/** Prompt viết cho tiếng Việt: tiếng khác thì thay hai chỗ dặn ngôn ngữ và xưng hô, tiếng Việt giữ nguyên từng chữ. */
const VI_RULE = "in Vietnamese with full tone marks";
const EM_RULE = 'Use "em" for the student.';
export function codeDebugPrompt(lang: NonNullable<CodeDebugRequestT["answer_language"]>): string {
    if (lang === "vi") return CODE_DEBUG_PROMPT;
    const other = newLanguage(lang);
    return CODE_DEBUG_PROMPT.replace(VI_RULE, `in ${REPLY_LANGUAGE_NAME[lang]}`).replace(EM_RULE, other ? ADDRESS.learner[other] : 'Talk to the student as "you".');
}
const cap = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}…` : s);

export function buildCodeDebugMessages(input: CodeDebugRequestT): LlmMessage[] {
    const data = {
        language: input.language,
        runtime: RUNTIME[input.language],
        task: scrub(cap(input.task ?? "", 8_000)) || null,
        code: numbered(scrub(input.code) ?? ""),
        error: scrub(input.error) || null,
        failed_tests: (input.failedTests ?? []).map((t) => ({ input: scrub(cap(t.input, 500)), expected: scrub(cap(t.expected, 500)), actual: scrub(cap(t.actual, 500)) })),
    };
    return [
        { role: "system", content: codeDebugPrompt(input.answer_language ?? "vi") },
        { role: "user", content: `<data type="code_debug_input">${JSON.stringify(data).replace(/</g, "\\u003c")}</data>\nFind the bug. Write "explanation" in ${REPLY_LANGUAGE_NAME[input.answer_language ?? "vi"]}. Return only the JSON object.` },
    ];
}

const norm = (s: string) => s.trim().replace(/\s+/g, " ");
/**
 * Dòng code mới trong câu giải thích (khối ``` và `…`) mà code học sinh không có. Chỉ tính đoạn từ 6 ký tự có dấu hiệu code,
 * để `b`, `input()` hay tên biến không bị coi là viết code thay học sinh.
 */
export function freshCodeLines(explanation: string, code: string): string[] {
    const own = code.split(/\r?\n/).map(norm).filter(Boolean);
    const fenced = [...explanation.matchAll(/```[^\n]*\n?([\s\S]*?)```/g)].flatMap((m) => (m[1] ?? "").split("\n"));
    const inline = [...explanation.replace(/```[\s\S]*?```/g, "").matchAll(/`([^`\n]+)`/g)].map((m) => m[1] ?? "");
    return [...fenced, ...inline]
        .map(norm)
        .filter((s) => s.length >= 6 && /[()=[\]{};.+\-*/<>]/.test(s) && !own.some((line) => line.includes(s)));
}

/** Output model → { explanation, line } hoặc throw kèm lý do (gửi lại cho model ở lượt thử lại). `soft`: lượt cuối vẫn trả. */
export function readReply(raw: unknown, input: CodeDebugRequestT): { explanation: string; line: number | null } {
    const o = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    const explanation = typeof o.explanation === "string" ? o.explanation.trim() : "";
    if (!explanation) throw new Error('"explanation" must be a non-empty string');
    if (explanation.length > EXPLANATION_MAX) throw new Error(`"explanation" exceeds ${EXPLANATION_MAX} characters; shorten it to 2-4 sentences`);
    // Qwen thỉnh thoảng chen chữ Trung vào câu tiếng Việt (eval 2026-12-01: "bị重置 về 0").
    const lang = input.answer_language ?? "vi";
    const other = newLanguage(lang);
    if (lang !== "zh" && CJK.test(lang === "vi" ? explanation : withoutQuotes(explanation))) {
        throw new Error(`"explanation" contains Chinese, Japanese or Korean characters; write it only in ${REPLY_LANGUAGE_NAME[lang]}`);
    }
    const fresh = freshCodeLines(explanation, input.code);
    if (fresh.length > 1) {
        throw new Error("the explanation writes new code for the student; explain the fix in words, quote only the student's own lines and at most one short expression");
    }
    const lines = input.code.split(/\r?\n/).length;
    // Dòng ngoài code (0, âm, quá số dòng, không phải số nguyên) → null như moov-app làm, không bắt viết lại.
    const line = Number.isInteger(o.line) && (o.line as number) >= 1 && (o.line as number) <= lines ? (o.line as number) : null;
    const reply = { explanation, line };
    const wrong = other ? (wrongLanguage(explanation, other) ?? wrongAddress(explanation, other, "learner"))
        : lang === "en" ? (viShare([withoutQuotes(explanation)]) > 0.1 ? 'write "explanation" in English' : null)
        : VI_MARKS.test(explanation) ? null : 'write "explanation" in Vietnamese with full tone marks';
    if (wrong) throw Object.assign(new Error(wrong), { soft: true, reply });
    return reply;
}

/** Gọi model, thử lại 1 lần kèm lý do; vẫn sai → 422 CODE_DEBUG_INVALID (moov-app hoàn credit cho học sinh). */
export async function debugCode(input: CodeDebugRequestT, signal?: AbortSignal) {
    const messages = buildCodeDebugMessages(input);
    const usage = { promptTokens: 0, completionTokens: 0 };
    let lastError = "";
    let lastOutput = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
        const retry: LlmMessage[] = attempt === 1 ? [] : [
            { role: "assistant", content: lastOutput },
            { role: "user", content: `That output is invalid: ${lastError}. Fix this problem and return the full corrected JSON object only.` },
        ];
        const result = await streamChat({
            purpose: "code-debug",
            messages: [...messages, ...retry],
            thinking: false,
            temperature: 0.2,
            maxTokens: 1500,
            jsonMode: true,
            signal,
        });
        usage.promptTokens += result.usage.promptTokens;
        usage.completionTokens += result.usage.completionTokens;
        try {
            return { ...readReply(parseJson(result.content), input), model: result.model, usage };
        } catch (error) {
            const soft = error as { soft?: boolean; reply?: { explanation: string; line: number | null } };
            if (attempt === 2 && soft.soft && soft.reply) return { ...soft.reply, model: result.model, usage };
            lastError = (error as Error).message;
            lastOutput = result.content;
        }
    }
    // Chỉ ghi lý do, không ghi output: câu giải thích trích code của học sinh.
    logger.warn({ language: input.language, reason: lastError, usage }, "code debug invalid after retry");
    throw Object.assign(new AiActionError(422, { error: CODE_DEBUG_INVALID }, `code debug invalid: ${lastError}`), { usage });
}
