/**
 * Golden eval cho lời nhận xét phát âm (Moov App). Gọi LLM THẬT → tốn tiền (vài đồng/lần).
 * Kết quả chấm của Alibaba được dựng từ dạng gọn trong golden (từ, điểm, điểm từng âm, "omit"/"repeat") theo mẫu JSON tài liệu
 * Alibaba — chưa phải kết quả thật. Code đã chặn: thiếu từ cần sửa, nêu số, ký hiệu phiên âm, sai ngôn ngữ (2 lần → câu mẫu).
 * Ở đây đo thêm: model có phải lùi về câu mẫu không (FAIL, trừ case `expect_template`), xưng hô theo tuổi ("em" dưới 12,
 * "bạn" từ 12), và cụm chữ phải có/không được có. In nhận xét để đọc tay xem mẹo phát âm có đúng không.
 *
 *   DATABASE_URL=… LLM_MODE=live LOG_LEVEL=warn npx tsx --env-file=../.env evals/run-eval-pronunciation.ts
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import { Value } from "@sinclair/typebox/value";
import { config } from "../src/config.js";
import { generateFeedback, preparePronunciation, PronunciationFeedbackRequest, type PronunciationFeedbackRequestT } from "../src/evaluation/pronunciation.js";

type Spec = [string, number, Record<string, number>?, ("omit" | "repeat")?];
interface Case {
    id: string;
    ref_text: string;
    language: "vi" | "en";
    learner_age: number | null;
    overall: number;
    fluency: number;
    integrity: number;
    words: Spec[];
    expect_any?: string[];
    expect_none?: string[];
    expect_template?: boolean;
}

/** Dựng `result` đúng dạng Alibaba trả cho app (details[].char/score/dp_type/phone[]). */
const toResult = (c: Case) => ({
    overall: c.overall,
    accuracy: c.overall,
    pron: c.overall,
    integrity: c.integrity,
    fluency: { overall: c.fluency, pause: 0, speed: 100 },
    rank: 100,
    details: c.words.map(([char, score, phones = {}, flag]) => ({
        char,
        score,
        ...(flag === "omit" ? { dp_type: 1 } : flag === "repeat" ? { dp_type: 2 } : {}),
        phone: Object.entries(phones).map(([p, s]) => ({ char: p, score: s })),
    })),
});

const ADDRESS_EM = /(?<![\p{L}])em(?![\p{L}])/iu;
const only = (process.env.EVAL_ONLY ?? "").split(",").filter(Boolean);
const cases = readFileSync(new URL("./pronunciation.golden.jsonl", import.meta.url), "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Case)
    .filter((c) => !only.length || only.includes(c.id));

let passed = 0;
const total = { in: 0, out: 0 };
for (const c of cases) {
    const input: PronunciationFeedbackRequestT = { ref_text: c.ref_text, result: toResult(c), language: c.language, learner_age: c.learner_age };
    const fails: string[] = [];
    if (!Value.Check(PronunciationFeedbackRequest, input)) fails.push("golden case không đúng schema");
    const p = preparePronunciation(input);
    let line = "";
    if ("error" in p) fails.push(`input: ${p.error.code}`);
    else {
        const t0 = Date.now();
        try {
            const r = await generateFeedback(p);
            total.in += r.usage.promptTokens;
            total.out += r.usage.completionTokens;
            const focus = p.focus.map((f) => f.word).join(", ") || "—";
            line = `${r.feedback}\n    [từ cần sửa: ${focus}] (${r.model === "template" ? "câu mẫu · " : ""}${r.usage.promptTokens}/${r.usage.completionTokens} tok · ${Date.now() - t0}ms)`;
            const low = r.feedback.toLowerCase();
            if ((r.model === "template") !== !!c.expect_template) fails.push(c.expect_template ? "đáng lẽ dùng câu mẫu" : "model 2 lần sai luật → câu mẫu");
            if (c.expect_any && !c.expect_any.some((w) => low.includes(w.toLowerCase()))) fails.push(`thiếu một trong: ${c.expect_any.join(" / ")}`);
            for (const w of c.expect_none ?? []) if (low.includes(w.toLowerCase())) fails.push(`không được có "${w}"`);
            if (c.language === "vi") {
                const child = c.learner_age != null && c.learner_age < 12;
                if (child && !ADDRESS_EM.test(r.feedback)) fails.push('dưới 12 tuổi phải gọi "em"');
                if (!child && ADDRESS_EM.test(r.feedback)) fails.push('từ 12 tuổi phải gọi "bạn", không gọi "em"');
            }
        } catch (e) {
            fails.push((e as Error).message);
        }
    }
    if (!fails.length) passed++;
    console.log(`${fails.length ? "✗" : "✓"} ${c.id} · ${c.language} · ${c.learner_age ?? "?"} tuổi${fails.length ? ` · ${fails.join("; ")}` : ""}\n    ${line}`);
}
// Moov App dùng bảng giá riêng (config.moovAppPrice), không phải giá MoovPark.
const usd = (total.in * config.moovAppPrice.inPerM + total.out * config.moovAppPrice.outPerM) / 1e6;
console.log(`\nPASS ${passed}/${cases.length} · model ${config.llm.moovAppModel}`);
console.log(`Tokens: ${total.in} vào / ${total.out} ra · ≈ $${usd.toFixed(5)} ≈ ${(usd * 26_000).toFixed(1)}đ (giá env ${config.moovAppPrice.inPerM}/${config.moovAppPrice.outPerM} USD/1M)`);
