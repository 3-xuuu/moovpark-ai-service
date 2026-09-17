/**
 * npm run eval:report — chạy bộ golden (evals/report-draft.golden.jsonl) cho prompt
 * EVALUATION (nháp nhận xét báo cáo tiến độ, plan §7) qua pipeline THẬT (LLM live, tốn tiền).
 *
 * Khác `run-eval.ts` (consultant): `generateReportDraft` không đụng DB/fake BE — gọi thẳng
 * hàm, không cần server/tenant fixture. `validateDraft` (structural: {{child}}, độ dài, không
 * nêu số, đúng ngôn ngữ vi/en) đã chạy BÊN TRONG generateReportDraft kèm retry — file này chỉ
 * đo chất lượng NỘI DUNG mà validateDraft không kiểm được: có bám đúng section
 * mạnh/yếu không, có nhắc điểm danh đúng lúc không, có bịa số ngoài luồng criteria/moovpass
 * không, có nói được tiến bộ so với kỳ trước không.
 *
 * Chạy: LLM_MODE=live DASHSCOPE_API_KEY=... npm run eval:report
 * Ghi kết quả vào prompts/CHANGELOG.md mỗi lần đổi evaluation.system.md (như run-eval.ts).
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import { generateReportDraft, type DraftRequestT } from "../src/evaluation/report-draft.js";

interface Case {
    id: string;
    input: Omit<DraftRequestT, "root_id" | "partner_id">;
    expect: {
        /** field ("comment"|"strengths"|"improvements"|"next_steps") → phải chứa ÍT NHẤT 1 từ khoá (bất kể hoa/thường, không dấu-insensitive). */
        must_mention_any_in?: Record<string, string[]>;
        /** Chuỗi TUYỆT ĐỐI không được xuất hiện ở bất kỳ đâu trong output (vd số liệu không có trong input). */
        must_not_contain?: string[];
        /** true = attendance phải được nhắc tới (rule 5: chỉ nhắc khi notable); false = không được nhắc (không notable). */
        attendance_mentioned?: boolean;
    };
}

// Từ khoá "có nhắc điểm danh" theo ngôn ngữ — heuristic thô, đủ dùng cho vi/en (2 case duy nhất cần cờ này).
const ATTENDANCE_WORDS: Record<string, RegExp> = {
    vi: /chuyên cần|điểm danh|đi học|vắng|nghỉ học|tham gia đều|đều đặn/i,
    en: /attendance|attends?|present|absent|consistently (comes|attends)/i,
};

function norm(s: string): string {
    return s.toLowerCase();
}

const cases = readFileSync(new URL("./report-draft.golden.jsonl", import.meta.url), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Case);

let pass = 0;
const rows: string[] = [];
let totalPromptTokens = 0;
let totalCompletionTokens = 0;

for (const c of cases) {
    const fails: string[] = [];
    let result: Awaited<ReturnType<typeof generateReportDraft>> | null = null;
    try {
        result = await generateReportDraft(c.input as DraftRequestT);
    } catch (e) {
        fails.push(`generateReportDraft threw: ${(e as Error).message}`);
        rows.push(`✗ ${c.id} — ${fails.join("; ")}`);
        continue;
    }
    totalPromptTokens += result.usage.promptTokens;
    totalCompletionTokens += result.usage.completionTokens;

    const fields: Record<string, string> = {
        comment: result.comment,
        strengths: result.strengths.join(" · "),
        improvements: result.improvements.join(" · "),
        next_steps: result.next_steps.join(" · "),
    };
    const all = Object.values(fields).join("\n");

    for (const [field, keywords] of Object.entries(c.expect.must_mention_any_in ?? {})) {
        const haystack = norm(fields[field] ?? "");
        if (!keywords.some((k) => haystack.includes(norm(k)))) {
            fails.push(`"${field}" missing any of [${keywords.join(", ")}]`);
        }
    }
    for (const s of c.expect.must_not_contain ?? []) {
        if (all.includes(s)) fails.push(`contains forbidden "${s}"`);
    }
    if (c.expect.attendance_mentioned !== undefined) {
        const re = ATTENDANCE_WORDS[c.input.lang] ?? ATTENDANCE_WORDS.en!;
        const mentioned = re.test(result.comment);
        if (mentioned !== c.expect.attendance_mentioned) {
            fails.push(`attendance_mentioned expected ${c.expect.attendance_mentioned}, got ${mentioned}`);
        }
    }

    if (fails.length === 0) pass++;
    rows.push(`${fails.length ? "✗" : "✓"} ${c.id}${fails.length ? " — " + fails.join("; ") : ""}\n    ${result.comment.replace(/\n/g, " ").slice(0, 160)}`);
}

console.log(rows.join("\n"));
console.log(`\nPASS ${pass}/${cases.length}  avg prompt=${Math.round(totalPromptTokens / cases.length)} completion=${Math.round(totalCompletionTokens / cases.length)} tokens`);
process.exit(pass === cases.length ? 0 : 1);
