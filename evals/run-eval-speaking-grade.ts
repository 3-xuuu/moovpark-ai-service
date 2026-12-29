/**
 * Eval chấm nói tự do Cambridge (N2). Gọi LLM THẬT → tốn tiền; lead chạy live, không chạy trong test CI.
 * Máy chấm GIẢ chạy trong tiến trình (không cần máy GPU): mỗi phần trả đúng bản chữ ghi trong bộ đo, nên eval này đo riêng phần model chấm
 * ngôn ngữ trên bản chữ. Máy nghe chữ và điểm âm thật đo ở máy chấm (../lam-dem/phat-am, ../lam-dem/noi).
 *
 *   WT=… run-live.sh evals/run-eval-speaking-grade.ts [file.jsonl …]   (mặc định evals/speaking-grade.golden.jsonl)
 *   EVAL_REPEAT=3   chấm lại mỗi bài 3 lần (mọi lượt đều phải đạt; báo độ lệch giữa các lượt)
 *   EVAL_ONLY=id1,id2
 *   EVAL_LANG=fr    mọi bài nhận xét bằng ngôn ngữ này (vi en zh fr es id); zh/fr/es/id còn kiểm đúng ngôn ngữ và xưng hô thân mật (BE issue #22)
 *
 * Mỗi dòng: id, rubric, learner_age, feedback_language? (mặc định vi), mode? (PRACTICE), source,
 *   parts: [{id, task_type, prompt_text, visual_facts?, say, pron?, non_en_share?}]
 *     say: bản chữ máy nghe ra, từ đầu "~" = máy nghe không chắc; "" = máy không nghe ra lời (máy chấm trả 422 NO_SPEECH).
 *     pron: điểm âm 0–100 cả phần (mặc định 78); non_en_share: phần lời nói không phải tiếng Anh (mặc định 0).
 * Kiểm (mọi lượt): expect_error (mã lỗi khi cả bài không chấm), expect_status, expect_reason, expect_flags (phải có), expect_no_flags (không được có),
 *   expect_min / expect_max {tiêu chí: điểm} (null tính là trượt), expect_null [tiêu chí phải NOT_ASSESSED],
 *   keep_words [từ]: lỗi không được thêm/bớt/đổi các từ này (ậm ừ, từ đồng âm máy nghe viết sai chính tả).
 *   feedback_not [từ]: nhận xét và lý do từng tiêu chí không được nhắc các từ này (từ đồng âm em không nói sai được).
 * Luôn kiểm: trích dẫn có thật trong bản chữ của phần đó, vị trí lỗi khớp bản chữ 100%.
 * Điểm mong đợi do dev đặt (bộ tự soạn): thước đo thật là bài nói có điểm giáo viên chấm (hợp đồng mục 6, BE chưa có).
 */
import "dotenv/config";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { Value } from "@sinclair/typebox/value";
import type { SpeakingGradeRequestT, SpeakingGradeResult } from "../src/evaluation/speaking-grade.js";
import type { FeedbackLanguage } from "../src/evaluation/writing-grade.js";
import { newLanguage, wrongAddress, wrongLanguage } from "../src/evaluation/reply-language.js";

type Part = { id: string; task_type: string; prompt_text: string; visual_facts?: string | null; say: string; pron?: number; non_en_share?: number };
type Case = {
    id: string;
    rubric: string;
    learner_age: number | null;
    feedback_language?: FeedbackLanguage;
    mode?: "PRACTICE" | "EXAM";
    parts: Part[];
    expect_error?: string;
    expect_status?: "GRADED" | "NOT_RATEABLE";
    expect_reason?: string;
    expect_flags?: string[];
    expect_no_flags?: string[];
    expect_min?: Record<string, number>;
    expect_max?: Record<string, number>;
    expect_null?: string[];
    keep_words?: string[];
    feedback_not?: string[];
    source?: string;
};

/** Số lần từ `word` đứng riêng trong `s` (không phân biệt hoa thường). */
const wordCount = (s: string, word: string) => (s.toLowerCase().match(new RegExp(`(?<![\\p{L}'])${word.toLowerCase()}(?![\\p{L}'])`, "gu")) ?? []).length;
assert.equal(wordCount("Um, the, um boy", "um"), 2);
assert.equal(wordCount("umbrella there's", "um"), 0);
assert.equal(wordCount("their there", "there"), 1);

/** Nhận xét không đúng ngôn ngữ zh/fr/es/id hay xưng hô lịch sự: dùng đúng bộ kiểm của server (reply-language.ts), không viết bộ kiểm thứ hai. */
function languageFails(lang: string, texts: string[]): string[] {
    const n = newLanguage(lang);
    if (!n) return [];
    return texts.filter((x) => x.trim()).flatMap((s) => [
        ...(wrongLanguage(s, n) ? [`sai ngôn ngữ: "${s.slice(0, 60)}"`] : []),
        ...(wrongAddress(s, n, "learner") ? [`xưng hô lịch sự: "${s.slice(0, 60)}"`] : []),
    ]);
}
assert.deepEqual(languageFails("fr", ["Tu as bien répondu à la question.", "You answered the question."]), ['sai ngôn ngữ: "You answered the question."']);
assert.deepEqual(languageFails("es", ["¿Puede usted añadir una razón?"]), ['xưng hô lịch sự: "¿Puede usted añadir una razón?"']);
assert.equal(languageFails("zh", ["你回答了问题。"]).length, 0);
assert.equal(languageFails("id", ["Kamu menjawab dengan jelas, ya."]).length, 0);
assert.deepEqual(languageFails("fr", ["Bonne prononciation.", "Dis « I like going to the park » au lieu de « I like go to the park ».", 'Dis "I like going to the park".']), []);
assert.deepEqual(languageFails("es", ['Practica diciendo frases un poco más largas, como "The boy is running to the park".', "Practica diciendo frases completas como 'It is red' o 'The ball is red'."]), []);
assert.deepEqual(languageFails("id", ["Pelafalan jelas.", "Coba tambahkan warna, misalnya “red T-shirt and the blue hat”."]), []);

/** Máy chấm giả: "file ghi âm" là JSON của phần ({say, pron, non_en_share}); trả khuôn POST /speech như máy chấm thật. */
function speechOf(p: { say: string; pron?: number; non_en_share?: number }) {
    const words = p.say.split(/\s+/).filter(Boolean).map((w) => ({ text: w.replace(/^~/, ""), unsure: w.startsWith("~") }));
    if (!words.length) return { status: 422, body: { error: { code: "NO_SPEECH", message: "no speech" } } };
    const pron = p.pron ?? 78;
    const sure = words.filter((w) => !w.unsure).length;
    const share = p.non_en_share ?? 0;
    return {
        status: 200,
        body: {
            text: words.map((w) => w.text).join(" "),
            // điểm âm từng từ dao động quanh điểm cả phần để còn "từ khó" cho nhận xét
            words: words.map((w, i) => ({ text: w.text, start_ms: 600 + i * 430, end_ms: 600 + i * 430 + 380, confidence: w.unsure ? 0.3 : 0.9, pron: w.unsure ? null : Math.max(0, Math.min(100, pron + ((i * 7) % 21) - 10)), unsure: w.unsure, heard_as: null })),
            duration_ms: 1200 + words.length * 430,
            speech_ms: words.length * 380,
            words_per_minute: 110,
            first_word_delay_ms: 600,
            long_pause_count: 0,
            pronunciation: sure ? { score: pron, accuracy: pron, fluency: pron, words_graded: sure, seconds_graded: sure * 0.4, chunks_skipped: 0 } : null,
            tips: [],
            language: { top: share >= 0.5 ? "vi" : "en", top_prob: 0.95, en: 1 - share, vi: share, non_en_share: share },
            meta: { asr: "fake", asr_device: "cpu", engine: "fake", engine_version: "eval-1" },
        },
    };
}

const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
        const part = JSON.parse(Buffer.from(JSON.parse(raw).audio_b64, "base64").toString("utf8"));
        const r = speechOf(part);
        res.writeHead(r.status, { "content-type": "application/json" });
        res.end(JSON.stringify(r.body));
    });
});
await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
const addr = server.address();
// config đọc env lúc nạp module: đặt địa chỉ máy chấm giả trước rồi mới nạp code chấm.
process.env.PRONUN_URL = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
process.env.PRONUN_KEY = "eval";
const { config } = await import("../src/config.js");
const { costUsd } = await import("../src/llm/cost.js");
const { gradeSpeaking, speakingGradeIssue, SpeakingGradeRequest } = await import("../src/evaluation/speaking-grade.js");
// nạp sau khi đặt biến môi trường máy chấm giả (writing-grade nạp config)
const { FEEDBACK_LANGUAGES } = await import("../src/evaluation/writing-grade.js");

const files = process.argv.slice(2).length ? process.argv.slice(2) : [new URL("./speaking-grade.golden.jsonl", import.meta.url).pathname];
const only = (process.env.EVAL_ONLY ?? "").split(",").filter(Boolean);
const repeat = Math.max(1, Number(process.env.EVAL_REPEAT ?? 1));
const lang = (process.env.EVAL_LANG || undefined) as FeedbackLanguage | undefined;
if (lang && !(FEEDBACK_LANGUAGES as readonly string[]).includes(lang)) throw new Error(`EVAL_LANG phải là một trong ${FEEDBACK_LANGUAGES.join(", ")}`);
const cases = files
    .flatMap((f) => readFileSync(f, "utf8").split("\n"))
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Case)
    .filter((c) => !only.length || only.includes(c.id));

/** Lỗi của một lượt chấm theo các kiểm của bài. */
function check(c: Case, r: SpeakingGradeResult): string[] {
    const fails: string[] = [];
    if (c.expect_status && r.status !== c.expect_status) fails.push(`status ${r.status}${r.not_rateable_reason ? ` (${r.not_rateable_reason})` : ""} ≠ ${c.expect_status}`);
    if (c.expect_reason && r.not_rateable_reason !== c.expect_reason) fails.push(`lý do ${r.not_rateable_reason} ≠ ${c.expect_reason}`);
    for (const f of c.expect_flags ?? []) if (!r.flags.includes(f)) fails.push(`thiếu cờ ${f}`);
    for (const f of c.expect_no_flags ?? []) if (r.flags.includes(f)) fails.push(`thừa cờ ${f}`);
    const score = (code: string) => r.criteria.find((k) => k.code === code)?.score ?? null;
    for (const [code, min] of Object.entries(c.expect_min ?? {})) if (score(code) == null || score(code)! < min) fails.push(`${code} ${score(code) ?? "không chấm"} < ${min}`);
    for (const [code, max] of Object.entries(c.expect_max ?? {})) if (score(code) == null || score(code)! > max) fails.push(`${code} ${score(code) ?? "không chấm"} > ${max}`);
    for (const code of c.expect_null ?? []) if (r.criteria.find((k) => k.code === code)?.status !== "NOT_ASSESSED") fails.push(`${code} phải NOT_ASSESSED, được ${score(code)}`);
    // Hợp đồng 4.3: trích dẫn và vị trí lỗi khớp bản chữ của đúng phần đó.
    const text = new Map(r.responses.map((s) => [s.id, s.transcript.text]));
    for (const k of r.criteria) for (const e of k.evidence) if (!(text.get(e.response_id ?? "") ?? "").includes(e.quote)) fails.push(`trích dẫn lạ ${k.code} "${e.quote}"`);
    for (const s of r.responses) {
        for (const x of s.corrections) {
            if (s.transcript.text.slice(x.start, x.end) !== x.original) fails.push(`lỗi lệch vị trí "${x.original}"`);
            for (const w of c.keep_words ?? []) if (wordCount(x.original, w) !== wordCount(x.suggestion, w)) fails.push(`sửa từ "${w}": "${x.original}" → "${x.suggestion}"`);
        }
    }
    const said = JSON.stringify([r.feedback, r.criteria.map((k) => k.reason)]);
    for (const w of c.feedback_not ?? []) if (wordCount(said, w)) fails.push(`nhận xét nhắc "${w}"`);
    // lý do do code viết (phát âm, ghi âm một chiều) đã có test: chỉ xét chữ model viết
    const byModel = r.criteria.filter((k) => !["PRONUNCIATION", "INTERACTION", "INTERACTIVE_COMMUNICATION", "GLOBAL_ACHIEVEMENT"].includes(k.code));
    const texts = [...r.feedback.strengths, ...r.feedback.next_steps, r.feedback.summary, ...byModel.map((k) => k.reason), ...r.responses.flatMap((s) => s.corrections.map((x) => x.explanation))];
    fails.push(...languageFails(lang ?? c.feedback_language ?? "vi", texts));
    return fails;
}

let passed = 0;
let costVnd = 0;
let maxVnd = 0;
let graded = 0;
const spreads: number[] = [];
for (const c of cases) {
    const input = {
        rubric: c.rubric,
        mode: c.mode ?? "PRACTICE",
        content_language: "en",
        feedback_language: lang ?? c.feedback_language ?? "vi",
        learner_age: c.learner_age,
        responses: c.parts.map((p) => ({ id: p.id, task_type: p.task_type, prompt_text: p.prompt_text, visual_facts: p.visual_facts ?? null, audio_field: `audio_${p.id}` })),
    } as SpeakingGradeRequestT;
    if (!Value.Check(SpeakingGradeRequest, input) || speakingGradeIssue(input)) {
        console.log(`✗ ${c.id} — bài trong bộ không đúng schema: ${JSON.stringify(speakingGradeIssue(input) ?? [...Value.Errors(SpeakingGradeRequest, input)][0]?.message)}`);
        continue;
    }
    const audio = new Map(c.parts.map((p) => [`audio_${p.id}`, Buffer.from(JSON.stringify({ say: p.say, pron: p.pron, non_en_share: p.non_en_share }))]));
    const fails: string[] = [];
    const runs: SpeakingGradeResult[] = [];
    const t0 = Date.now();
    for (let i = 0; i < repeat; i++) {
        try {
            const out = await gradeSpeaking(input, audio, Date.now() + config.chat.speakingGradeDeadlineMs, new AbortController().signal);
            if (out.model) {
                const vnd = costUsd({ ...out.usage, cachedTokens: 0 }, out.model) * 26_000;
                [costVnd, maxVnd, graded] = [costVnd + vnd, Math.max(maxVnd, vnd), graded + 1];
            }
            if (c.expect_error) fails.push(`lượt ${i + 1}: mong lỗi ${c.expect_error}, được ${out.result.status}`);
            else fails.push(...check(c, out.result).map((f) => (repeat > 1 ? `lượt ${i + 1}: ${f}` : f)));
            runs.push(out.result);
        } catch (error) {
            const code = (error as { body?: { error?: { code?: string } } }).body?.error?.code;
            if (!c.expect_error || code !== c.expect_error) fails.push(`lượt ${i + 1}: ${code ?? (error as Error).message}`);
        }
    }
    // Độ lệch giữa các lượt: lớn nhất trên từng tiêu chí model chấm (PRONUNCIATION do code nên không lệch).
    if (runs.length >= 2) {
        const codes = runs[0]!.criteria.filter((k) => k.code !== "PRONUNCIATION").map((k) => k.code);
        const spread = Math.max(0, ...codes.map((code) => {
            const s = runs.map((r) => r.criteria.find((k) => k.code === code)?.score).filter((x): x is number => x != null);
            return s.length ? Math.max(...s) - Math.min(...s) : 0;
        }));
        spreads.push(spread);
    }
    if (!fails.length) passed++;
    const r = runs[0];
    const shown = r
        ? `${r.status}${r.not_rateable_reason ? `/${r.not_rateable_reason}` : ""} ${r.criteria.map((k) => `${k.code}=${k.score ?? "—"}`).join(" ")} | cờ [${r.flags.join(",")}] | ${r.confidence}` +
          `${runs.length > 1 ? ` | các lượt ${runs.map((x) => x.criteria.filter((k) => k.code !== "PRONUNCIATION" && k.score != null).map((k) => k.score).join("/") || x.status).join(" ")}` : ""}` +
          ` | ${r.responses.reduce((n, s) => n + s.corrections.length, 0)} lỗi · ${Date.now() - t0}ms\n    ${r.feedback.summary}` +
          (lang ? `\n    + ${r.feedback.strengths.join(" / ")}\n    → ${r.feedback.next_steps.join(" / ")}\n    lý do: ${r.criteria.map((k) => k.reason).join(" / ")}` : "")
        : c.expect_error ? `lỗi ${c.expect_error} như mong đợi` : "";
    console.log(`${fails.length ? "✗" : "✓"} ${c.id}${fails.length ? ` — ${fails.join("; ")}` : ""}\n    ${shown}`);
}
server.close();

console.log(`\n${passed}/${cases.length} bài đạt${repeat > 1 ? ` (mỗi bài ${repeat} lượt, mọi lượt phải đạt)` : ""}`);
if (spreads.length) console.log(`Chấm lại: tiêu chí lệch ≤ 1 giữa các lượt ở ${spreads.filter((s) => s <= 1).length}/${spreads.length} bài`);
console.log(`Tiền vốn: ${graded} lượt có gọi model, tổng ${costVnd.toFixed(0)}đ, trung bình ${(costVnd / Math.max(1, graded)).toFixed(1)}đ, cao nhất ${maxVnd.toFixed(1)}đ (${config.llm.moovAppModel}, 26.000đ/USD)`);
if (passed < cases.length) process.exitCode = 1;
