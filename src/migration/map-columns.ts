import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { streamChat } from "../llm/gateway.js";
import { MIGRATION_MAP_PROMPT, fill } from "../prompt/builder.js";
import { config } from "../config.js";
import { logger } from "../logger.js";

/**
 * migration/map-columns — gợi ý map cột file nguồn → trường MoovOS cho Migration Center
 * (docs/MIGRATION_CENTER_PLAN.md B10). BE gọi server-to-server, luôn có fallback heuristic
 * phía BE nên endpoint này được phép thất bại (502) mà không chặn user.
 *
 * PII: dòng mẫu chứa tên/SĐT thật → mask SĐT/email trước khi gửi LLM (giữ đủ hình dạng để
 * model nhận ra "đây là SĐT"). Không log body.
 */

export const MapRequest = Type.Object({
    /** Root tenant id — the wallet charged for this mapping. */
    partnerId: Type.Integer({ minimum: 1 }),
    /** Ngôn ngữ tenant (vi/en/th/…) — warnings viết bằng ngôn ngữ này cho admin đọc. Mặc định en. */
    lang: Type.Optional(Type.String({ maxLength: 8 })),
    sheets: Type.Array(
        Type.Object({
            name: Type.String(),
            headers: Type.Array(Type.String()),
            /** Optional: BE sends headers only so student data never reaches the LLM. */
            sampleRows: Type.Optional(Type.Array(Type.Array(Type.String()))),
        }),
        { minItems: 1, maxItems: 20 },
    ),
    fields: Type.Array(Type.Object({ key: Type.String(), label: Type.String() }), { minItems: 1 }),
});
export type MapRequestT = Static<typeof MapRequest>;

export const MapResponse = Type.Object({
    sheets: Type.Array(
        Type.Object({
            name: Type.String(),
            entity: Type.Optional(Type.String()),
            columns: Type.Array(
                Type.Object({
                    index: Type.Number(),
                    target: Type.String(),
                    confidence: Type.Optional(Type.Number()),
                }),
            ),
            warnings: Type.Optional(Type.Array(Type.String())),
        }),
    ),
});
export type MapResponseT = Static<typeof MapResponse>;

/**
 * Ngày dạng số (2026-09-25, 25-09-2026, 2026.09.25) có 8 chữ số, trước đây bị che như SĐT ("202xxxxx")
 * → model không nhận ra cột ngày sinh/ngày ghi danh (review AI 2026-09-25 P2-2). Kiểm cả khoảng
 * tháng/ngày để SĐT dạng chấm (0912.345.678, 84.912.345.678) không bị coi là ngày.
 */
const YMD_RE = /^(\d{4})[-.](\d{1,2})[-.](\d{1,2})$/;
const DMY_RE = /^(\d{1,2})[-.](\d{1,2})[-.](\d{4})$/;
export function isNumericDate(v: string): boolean {
    const s = v.trim();
    const ymd = YMD_RE.exec(s);
    const dmy = ymd ? null : DMY_RE.exec(s);
    if (!ymd && !dmy) return false;
    const [y, a, b] = ymd ? [+ymd[1]!, +ymd[2]!, +ymd[3]!] : [+dmy![3]!, +dmy![2]!, +dmy![1]!];
    // DMY_RE: a = tháng, b = ngày (DD-MM-YYYY); !ymd && valid(b, a) = đọc kiểu Mỹ MM-DD-YYYY.
    const valid = (m: number, d: number) => m >= 1 && m <= 12 && d >= 1 && d <= 31;
    return y >= 1900 && y <= 2100 && (valid(a, b) || (!ymd && valid(b, a)));
}

export function maskCell(v: string): string {
    // SĐT: giữ 3 số đầu + độ dài. Email: giữ domain. Còn lại giữ nguyên (tên/ngày/số tiền cần cho ngữ cảnh).
    const digits = v.replace(/[^0-9]/g, "");
    if (!isNumericDate(v) && digits.length >= 8 && digits.length <= 15 && /^[+0-9()\s.-]+$/.test(v.trim())) {
        return digits.slice(0, 3) + "x".repeat(digits.length - 3);
    }
    const at = v.indexOf("@");
    if (at > 0) return "user@" + v.slice(at + 1);
    return v.length > 40 ? v.slice(0, 40) + "…" : v;
}

const LANG_NAMES: Record<string, string> = {
    vi: "Vietnamese", en: "English", zh: "Chinese", th: "Thai", id: "Indonesian", ms: "Malay", fr: "French", es: "Spanish",
};
function langName(code: string | undefined): string {
    return LANG_NAMES[(code ?? "en").toLowerCase().slice(0, 2)] ?? "English";
}

function extractJson(s: string): unknown {
    const t = s.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
    const a = t.indexOf("{");
    const b = t.lastIndexOf("}");
    if (a < 0 || b <= a) throw new Error("no JSON object in model output");
    return JSON.parse(t.slice(a, b + 1));
}

export async function mapColumns(input: MapRequestT, signal?: AbortSignal): Promise<MapResponseT & { model: string; usage: { promptTokens: number; completionTokens: number } }> {
    if (config.llmMode === "mock") {
        // Mock: không có LLM → trả rỗng để BE dùng heuristic (đúng hành vi fallback).
        return { sheets: input.sheets.map((s) => ({ name: s.name, entity: "AUTO", columns: [], warnings: ["mock mode — heuristic only"] })), model: "mock", usage: { promptTokens: 0, completionTokens: 0 } };
    }
    const masked = input.sheets.map((s) => ({
        name: s.name,
        headers: s.headers,
        sampleRows: (s.sampleRows ?? []).slice(0, 5).map((r) => r.map(maskCell)),
    }));
    const allowed = new Set(input.fields.map((f) => f.key));
    const userMsg =
        `<catalog>${JSON.stringify(input.fields)}</catalog>\n` +
        `<sheets>${JSON.stringify(masked)}</sheets>\n` +
        `Map every column of every sheet. Return ONLY the JSON object.`;
    const messages = [
        { role: "system" as const, content: fill(MIGRATION_MAP_PROMPT, { warning_lang: langName(input.lang) }) },
        { role: "user" as const, content: userMsg },
    ];
    let lastErr = "";
    const usage = { promptTokens: 0, completionTokens: 0 };
    for (let attempt = 1; attempt <= 2; attempt++) {
        const r = await streamChat({
            purpose: "evaluation",
            messages: attempt === 1 ? messages : [...messages, { role: "user" as const, content: `Your previous output was invalid: ${lastErr}. Return ONLY the JSON object.` }],
            thinking: false,
            temperature: 0.1,
            maxTokens: 2500,
            jsonMode: true,
            signal,
        });
        usage.promptTokens += r.usage.promptTokens;
        usage.completionTokens += r.usage.completionTokens;
        try {
            const obj = extractJson(r.content);
            if (!Value.Check(MapResponse, obj)) {
                const errs = [...Value.Errors(MapResponse, obj)].slice(0, 3).map((e) => `${e.path}: ${e.message}`);
                throw new Error(errs.join("; "));
            }
            // Lọc key ngoài catalog — model đôi khi "sáng tác".
            for (const s of obj.sheets) s.columns = s.columns.filter((c) => allowed.has(c.target));
            return { ...obj, model: r.model, usage };
        } catch (e) {
            lastErr = (e as Error).message;
            logger.warn({ attempt, err: lastErr }, "map-columns invalid output");
        }
    }
    throw new Error(`map-columns failed: ${lastErr}`);
}
