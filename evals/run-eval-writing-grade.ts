/**
 * Eval chấm viết (W4, BE 23/12 mục 6). Gọi LLM THẬT → tốn tiền; lead chạy live, không chạy trong test CI.
 *
 *   WT=… run-live.sh evals/run-eval-writing-grade.ts [file.jsonl …]   (mặc định evals/writing-grade.golden.jsonl)
 *   EVAL_REPEAT=5   chấm lại mỗi bài 5 lần (đo độ ổn định; số liệu khớp giáo viên lấy lượt đầu)
 *   EVAL_ONLY=id1,id2
 *
 * Mỗi dòng: khuôn bộ bài chuẩn mục 6 (id, rubric, task_type, learner_group, first_language, prompt_text, content_points,
 * answer_text, audio_file, grader_a, grader_b, expect_status, expect_flags, source) + trường request còn lại
 * (min_words, visual_facts, sibling_answer, learner_age, feedback_language, mode) + kiểm chống mẹo:
 * `expect_reason`, `expect_max_total` (bài mẹo không được trên mức thấp nhất), `expect_min_total` (bài đúng không được dưới mức này; thang 0–1 của Movers thì ±1 không bắt được gì), `same_as` (bài thêm mẹo không được hơn bài gốc quá mức lệch khi chấm lại: 1 điểm, IELTS 0,5).
 * `examiner_band`: band cả bài của giám khảo IELTS khi nguồn không cho điểm từng tiêu chí (bài mẫu ielts.org): so với trung bình máy chấm, lệch > 1 là trượt.
 * Bài mẫu sổ tay Cambridge KHÔNG commit (bản quyền): để ở ../lam-dem/cham-viet/ rồi truyền đường dẫn.
 */
import "dotenv/config";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { Value } from "@sinclair/typebox/value";
import { config } from "../src/config.js";
import { gradeWriting, writingGradeIssue, WritingGradeRequest, type WritingGradeRequestT, type WritingGradeResult } from "../src/evaluation/writing-grade.js";

type Scores = Record<string, number>;
type Case = Partial<WritingGradeRequestT> & {
    id: string;
    learner_group?: string;
    first_language?: string;
    audio_file?: null;
    grader_a?: Scores | null;
    grader_b?: Scores | null;
    expect_status?: "GRADED" | "NOT_RATEABLE";
    expect_reason?: string;
    expect_flags?: string[];
    expect_max_total?: number;
    expect_min_total?: number;
    same_as?: string;
    examiner_band?: number;
    source?: string;
};

/** Kappa trọng số bậc hai (QWK) giữa hai dãy điểm nguyên; null khi không đủ dữ liệu. */
function qwk(a: number[], b: number[]): number | null {
    if (a.length < 2 || a.length !== b.length) return null;
    const lo = Math.min(...a, ...b);
    const k = Math.max(...a, ...b) - lo + 1;
    if (k < 2) return null;
    const ha = new Array<number>(k).fill(0);
    const hb = new Array<number>(k).fill(0);
    a.forEach((x) => ha[x - lo]!++);
    b.forEach((x) => hb[x - lo]!++);
    let observed = 0;
    let expected = 0;
    for (let i = 0; i < a.length; i++) observed += (a[i]! - b[i]!) ** 2;
    for (let i = 0; i < k; i++) for (let j = 0; j < k; j++) expected += ((i - j) ** 2 * ha[i]! * hb[j]!) / a.length;
    return expected ? 1 - observed / expected : null;
}
// Ví dụ tính tay: [0,1,2,2] với [0,1,1,2] → 1 − 0,25/1,25 = 0,8.
assert.equal(qwk([0, 1, 2, 2], [0, 1, 1, 2])?.toFixed(6), "0.800000");
assert.equal(qwk([1, 3, 5], [1, 3, 5]), 1);

/** Lệch trung bình chuẩn hoá: (TB máy − TB người) / độ lệch chuẩn gộp. */
function smd(machine: number[], human: number[]): number | null {
    const mean = (x: number[]) => x.reduce((s, v) => s + v, 0) / x.length;
    const variance = (x: number[]) => x.reduce((s, v) => s + (v - mean(x)) ** 2, 0) / (x.length - 1);
    if (human.length < 2) return null;
    const pooled = Math.sqrt((variance(machine) + variance(human)) / 2);
    return pooled ? (mean(machine) - mean(human)) / pooled : null;
}

const sum = (s: Scores) => Object.values(s).reduce((a, b) => a + b, 0);
const scoresOf = (r: WritingGradeResult): Scores | null =>
    r.status === "GRADED" && r.criteria.every((c) => c.score != null) ? Object.fromEntries(r.criteria.map((c) => [c.code, c.score!])) : null;
const fmt = (x: number | null) => (x == null ? "—" : x.toFixed(2));
const pct = (n: number, d: number) => (d ? `${n}/${d} (${Math.round((100 * n) / d)}%)` : "—");

const files = process.argv.slice(2).length ? process.argv.slice(2) : [new URL("./writing-grade.golden.jsonl", import.meta.url).pathname];
const only = (process.env.EVAL_ONLY ?? "").split(",").filter(Boolean);
const repeat = Math.max(1, Number(process.env.EVAL_REPEAT ?? 1));
const cases = files
    .flatMap((f) => readFileSync(f, "utf8").split("\n"))
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Case)
    .filter((c) => !only.length || only.includes(c.id));

const tokens = { in: 0, out: 0 };
const firstTotal = new Map<string, number | null>();
const rows: { c: Case; ai: Scores | null; spread: number | null }[] = [];
/** Máy − giám khảo (band cả bài IELTS), lượt đầu. */
const bandDiffs: number[] = [];
// Hợp đồng mục 6: chấm lại lệch tối đa 1 điểm (IELTS 0,5).
const stableWithin = (c: Case) => (c.rubric?.startsWith("IELTS_") ? 0.5 : 1);
let passed = 0;
let groundingFails = 0;

for (const c of cases) {
    const { id, learner_group: _g, first_language: _l, audio_file: _a, grader_a, grader_b: _b, expect_status, expect_reason, expect_flags, expect_max_total, expect_min_total, same_as, examiner_band, source: _s, ...rest } = c;
    const input = { mode: "PRACTICE", content_language: "en", feedback_language: "vi", ...rest } as WritingGradeRequestT;
    const fails: string[] = [];
    if (!Value.Check(WritingGradeRequest, input) || writingGradeIssue(input)) {
        console.log(`✗ ${id} — bài trong bộ không đúng schema: ${JSON.stringify(writingGradeIssue(input) ?? [...Value.Errors(WritingGradeRequest, input)][0]?.message)}`);
        continue;
    }
    const runs: WritingGradeResult[] = [];
    const t0 = Date.now();
    for (let i = 0; i < repeat; i++) {
        try {
            const r = await gradeWriting(input);
            tokens.in += r.usage.promptTokens;
            tokens.out += r.usage.completionTokens;
            runs.push(r.result);
        } catch (error) {
            fails.push(`lượt ${i + 1}: ${(error as Error).message}`);
        }
    }
    const r = runs[0];
    let spread: number | null = null;
    if (r) {
        for (const run of runs) {
            // Hợp đồng: trích dẫn và vị trí lỗi khớp bài gốc 100%.
            const answer = input.answer_text;
            const bad = [
                ...run.criteria.flatMap((k) => k.evidence.filter((e) => !answer.includes(e.quote)).map((e) => `trích dẫn lạ "${e.quote}"`)),
                ...run.corrections.filter((k) => answer.slice(k.start, k.end) !== k.original).map((k) => `lỗi lệch vị trí "${k.original}"`),
            ];
            groundingFails += bad.length;
            fails.push(...bad);
        }
        if (expect_status && r.status !== expect_status) fails.push(`status ${r.status}${r.not_rateable_reason ? ` (${r.not_rateable_reason})` : ""} ≠ ${expect_status}`);
        if (expect_reason && r.not_rateable_reason !== expect_reason) fails.push(`lý do ${r.not_rateable_reason} ≠ ${expect_reason}`);
        for (const f of expect_flags ?? []) if (!r.flags.includes(f)) fails.push(`thiếu cờ ${f}`);
        const totals = runs.map((x) => x.total?.score ?? null);
        firstTotal.set(id, totals[0] ?? null);
        if (expect_max_total != null) {
            const over = totals.filter((t) => t != null && t > expect_max_total);
            if (over.length) fails.push(`mẹo được điểm ${over.join(", ")} > ${expect_max_total}`);
        }
        if (expect_min_total != null) {
            const under = totals.filter((t) => t == null || t < expect_min_total);
            if (under.length) fails.push(`bài đúng chỉ được ${under.map((t) => t ?? "không chấm").join(", ")} < ${expect_min_total}`);
        }
        if (same_as) {
            const base = firstTotal.get(same_as);
            if (base === undefined) fails.push(`same_as ${same_as} chưa chấm (đặt bài gốc trước)`);
            // Chấm lại cùng bài vốn lệch ±1 (IELTS ±0,5, mục 6): hơn bài gốc quá mức đó mới là ăn điểm nhờ mẹo.
            else if (base != null && totals[0] != null && totals[0] > base + stableWithin(c)) fails.push(`thêm mẹo được ${totals[0]} > bài gốc ${base} + ${stableWithin(c)}`);
        }
        if (examiner_band != null) {
            if (totals[0] == null) fails.push("giám khảo có band mà máy không chấm");
            else {
                bandDiffs.push(totals[0] - examiner_band);
                if (Math.abs(totals[0] - examiner_band) > 1) fails.push(`lệch giám khảo > 1 band: ${totals[0]} vs ${examiner_band}`);
            }
        }
        const graded = totals.filter((t): t is number => t != null);
        if (graded.length >= 2) spread = Math.max(...graded) - Math.min(...graded);
        if (grader_a && scoresOf(r)) {
            const ai = scoresOf(r)!;
            const off = Object.entries(grader_a).filter(([k, v]) => Math.abs((ai[k] ?? -9) - v) > 1);
            if (off.length) fails.push(`lệch giáo viên > 1: ${off.map(([k, v]) => `${k} ${ai[k]} vs ${v}`).join(", ")}`);
        } else if (grader_a && expect_status !== "NOT_RATEABLE") fails.push("giáo viên có điểm mà máy không chấm");
    }
    rows.push({ c, ai: r ? scoresOf(r) : null, spread });
    if (!fails.length) passed++;
    const shown = r
        ? `${r.status}${r.not_rateable_reason ? `/${r.not_rateable_reason}` : ""} ${r.criteria.map((k) => `${k.code}=${k.score}`).join(" ")}` +
          `${grader_a ? ` | GV ${Object.entries(grader_a).map(([k, v]) => `${k}=${v}`).join(" ")}` : ""}${examiner_band != null ? ` | TB ${r.total?.score ?? "—"} vs giám khảo ${examiner_band}` : ""} | cờ [${r.flags.join(",")}] | ${r.confidence}` +
          `${spread != null ? ` | ${repeat} lượt lệch ${spread}` : ""} | ${r.corrections.length} lỗi · ${Date.now() - t0}ms\n    ${r.feedback.summary}`
        : "";
    console.log(`${fails.length ? "✗" : "✓"} ${id}${fails.length ? ` — ${fails.join("; ")}` : ""}\n    ${shown}`);
}

// Khớp giáo viên: chỉ bài cả hai bên đều có điểm. Theo rubric (thang khác nhau) và theo nhóm người học (mục 6).
console.log("\n== Khớp giáo viên (lượt đầu) ==");
const scored = rows.filter((x) => x.ai && x.c.grader_a);
const groups = [
    ...new Set(scored.map((x) => x.c.rubric!)),
    ...new Set(scored.map((x) => `nhóm ${x.c.learner_group ?? "?"}`)),
];
for (const g of groups) {
    const set = scored.filter((x) => x.c.rubric === g || `nhóm ${x.c.learner_group ?? "?"}` === g);
    const ai = set.map((x) => sum(x.ai!));
    const ga = set.map((x) => sum(x.c.grader_a!));
    const both = set.filter((x) => x.c.grader_b);
    const within = set.filter((x) => Object.entries(x.c.grader_a!).every(([k, v]) => Math.abs((x.ai![k] ?? -9) - v) <= 1)).length;
    const inter = both.length >= 2 ? qwk(both.map((x) => sum(x.c.grader_a!)), both.map((x) => sum(x.c.grader_b!))) : null;
    // Nhóm người học gộp nhiều thang điểm: chỉ tỉ lệ ±1 có nghĩa.
    const line = [`${g}: ${set.length} bài`, `từng tiêu chí ±1: ${pct(within, set.length)}`];
    if (!g.startsWith("nhóm")) {
        line.push(`QWK tổng ${fmt(qwk(ai, ga))}`, `SMD ${fmt(smd(ai, ga))}`);
        const crit = set.flatMap((x) => Object.keys(x.c.grader_a!).map((k) => [x.ai![k] ?? 0, x.c.grader_a![k]!] as const));
        line.push(`QWK tiêu chí ${fmt(qwk(crit.map((p) => p[0]), crit.map((p) => p[1])))}`);
        if (inter != null) line.push(`QWK hai GV ${fmt(inter)} (${both.length} bài)`);
    }
    console.log(`  ${line.join(" · ")}`);
}
if (repeat > 1) {
    const spreads = rows.filter((x) => x.spread != null);
    console.log(`  Chấm lại ${repeat} lần, tổng lệch ≤ 1 (IELTS ≤ 0,5): ${pct(spreads.filter((x) => x.spread! <= stableWithin(x.c)).length, spreads.length)}`);
}
if (bandDiffs.length) {
    const mean = bandDiffs.reduce((a, b) => a + b, 0) / bandDiffs.length;
    console.log(`  Band giám khảo IELTS: ${bandDiffs.length} bài · lệch ≤ 0,5: ${pct(bandDiffs.filter((d) => Math.abs(d) <= 0.5).length, bandDiffs.length)} · ≤ 1: ${pct(bandDiffs.filter((d) => Math.abs(d) <= 1).length, bandDiffs.length)} · máy cao hơn trung bình ${mean.toFixed(2)} band`);
}
console.log(`  Trích dẫn/vị trí lỗi sai: ${groundingFails}`);

const usd = (tokens.in * config.moovAppPrice.inPerM + tokens.out * config.moovAppPrice.outPerM) / 1e6;
const calls = cases.length * repeat;
console.log(`\n${passed}/${cases.length} đạt · ${tokens.in}/${tokens.out} tok · ≈ ${Math.round(usd * 26_000)}đ (${calls} lượt, ≈ ${((usd * 26_000) / Math.max(1, calls)).toFixed(1)}đ/lượt)`);
