/**
 * Golden eval cho gợi ý từng bậc (Moov App). Gọi LLM THẬT → tốn tiền (vài đồng/lần).
 * Chặn lộ đáp án và độ dài đã do code kiểm (lộ 2 lần = 422 hoặc câu mẫu dự phòng = FAIL); ở đây đo thêm ngôn ngữ, rồi in gợi ý để đọc tay
 * xem có đúng bậc không (bậc 1 nhắc kiến thức, bậc 2 chỉ chỗ sai, bậc 3 dẫn tới sát đáp số).
 * Case `human-*`: học sinh gõ thật (không dấu, gõ nhầm, thừa số 0, "kb"); `expect_any`/`expect_none` là cụm chữ phải có/không được có.
 *
 *   DATABASE_URL=… LLM_MODE=live LOG_LEVEL=warn npx tsx --env-file=../.env evals/run-eval-hint.ts
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import { Value } from "@sinclair/typebox/value";
import { config } from "../src/config.js";
import { generateHint, HintRequest, prepareHint, type HintRequestT } from "../src/evaluation/hint.js";

const VI_MARKS = /[ăâđêôơưàảãáạằẳẵắặầẩẫấậèẻẽéẹềểễếệìỉĩíịòỏõóọồổỗốộờởỡớợùủũúụừửữứựỳỷỹýỵ]/i;

const only = (process.env.EVAL_ONLY ?? "").split(",").filter(Boolean);
const cases = readFileSync(new URL("./hint.golden.jsonl", import.meta.url), "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as HintRequestT & { id: string; expect_any?: string[]; expect_none?: string[]; max_words?: number })
    .filter((c) => !only.length || only.includes(c.id));

let passed = 0;
const total = { in: 0, out: 0 };
for (const { id, expect_any, expect_none, max_words, ...input } of cases) {
    const fails: string[] = [];
    if (!Value.Check(HintRequest, input)) fails.push("golden case không đúng schema");
    const p = prepareHint(input);
    let hint = "";
    if ("error" in p) fails.push(`input: ${p.error.code}`);
    else {
        const t0 = Date.now();
        try {
            const r = await generateHint(p);
            total.in += r.usage.promptTokens;
            total.out += r.usage.completionTokens;
            hint = `${r.hint}  (${r.model === "template" ? "câu mẫu · " : ""}${r.usage.promptTokens}/${r.usage.completionTokens} tok · ${Date.now() - t0}ms)`;
            const low = r.hint.toLowerCase();
            // Câu mẫu dự phòng sau 2 lượt model hỏng (tốn token) che lỗi model; câu server tự viết thì 0 token.
            if (r.model === "template" && r.usage.promptTokens > 0) fails.push("model 2 lần sai luật → câu mẫu");
            if (expect_any && !expect_any.some((w) => low.includes(w.toLowerCase()))) fails.push(`thiếu một trong: ${expect_any.join(" / ")}`);
            for (const w of expect_none ?? []) if (low.includes(w.toLowerCase())) fails.push(`không được có "${w}"`);
            const nWords = r.hint.split(/\s+/).filter(Boolean).length;
            if (max_words && nWords > max_words) fails.push(`dài ${nWords} chữ > ${max_words}`);
            // Kiểm theo ngôn ngữ server đã chọn: bài tiếng Anh thì gợi ý tiếng Anh dù moov-app gửi "vi" (user chốt 18/12, đổi trong prepareHint).
            const lang = p.input.language;
            if (lang === "vi" && !VI_MARKS.test(r.hint)) fails.push("không phải tiếng Việt");
            // Chữ chỉ tiếng Việt có: "café" có é mà không phải tiếng Việt (eval 12/12).
            if (lang === "en" && /[ăâđêôơưạảãầẩẫậằẳẵặẹẻẽềểễệỉĩịọỏõồổỗộờởỡợụủũừửữựỳỷỹỵ]/i.test(r.hint)) fails.push("lẫn tiếng Việt");
        } catch (e) {
            const u = (e as { usage?: { promptTokens: number; completionTokens: number } }).usage;
            total.in += u?.promptTokens ?? 0;
            total.out += u?.completionTokens ?? 0;
            fails.push((e as Error).message);
        }
    }
    if (!fails.length) passed++;
    console.log(`${fails.length ? "✗" : "✓"} ${id} · bậc ${input.hint_level}${fails.length ? ` · ${fails.join("; ")}` : ""}\n    ${hint}`);
}
// Moov App dùng bảng giá riêng (config.moovAppPrice), không phải giá MoovPark.
const usd = (total.in * config.moovAppPrice.inPerM + total.out * config.moovAppPrice.outPerM) / 1e6;
console.log(`\nPASS ${passed}/${cases.length} · model ${config.llm.moovAppModel}`);
console.log(`Tokens: ${total.in} vào / ${total.out} ra · ≈ $${usd.toFixed(5)} ≈ ${(usd * 26_000).toFixed(1)}đ (giá env ${config.moovAppPrice.inPerM}/${config.moovAppPrice.outPerM} USD/1M)`);
