/**
 * Eval `source_range` của dàn bài (BE 16/12): BE cắt `source.text.slice(start, end)` để sinh bài tập của từng bài học. Kiểm mỗi bài học có
 * range hợp lệ, đoạn cắt đúng là phần của bài (chữ khoá trong tên bài học, trong chủ đề bài tập có mặt trong đoạn), độ phủ nguồn, và so với
 * cách BE chia đều cũ. Chữ khoá = chữ có trong nguồn nhưng chỉ ở ≤ 30% số khối (bỏ chữ chung như "của", "the").
 * LLM_MODE=live gọi model THẬT (≈ 1 dàn bài); mock chỉ kiểm phần code (range hợp lệ), không chấm độ khớp vì tên bài học mock là "Bài học 1.1".
 *
 *   LLM_MODE=live npx tsx evals/run-eval-course-outline-range.ts [file .docx/.pdf/.txt, mặc định evals/fixtures/stem-scratch3.txt] [số chương 3] [bài học mỗi chương 3]
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import { config } from "../src/config.js";
import { SOURCE_MAX_CHARS } from "../src/evaluation/activity-generate.js";
import { generateOutline, sourceBlocks, type CourseOutlineRequestT } from "../src/evaluation/course-outline.js";
import { detectKind, extractText } from "../src/kb/extract.js";

const file = process.argv[2] ?? "evals/fixtures/stem-scratch3.txt";
const [modules, lessonsPer] = [Number(process.argv[3] ?? 3), Number(process.argv[4] ?? 3)];
const buf = readFileSync(file);
const kind = detectKind(file, undefined, buf);
if (!kind) throw new Error(`không đọc được ${file}`);
const text = (await extractText(buf, kind)).slice(0, SOURCE_MAX_CHARS);

const input: CourseOutlineRequestT = {
    subject: null, level: null, learner_age: 10, instruction_language: "vi", content_language: "vi", topic: null, objective: null,
    source: { kind: "TEXT", text }, instructions: null, modules, lessons_per_module: lessonsPer, activities_per_lesson: 3,
};
const started = Date.now();
const { outline, usage, model } = await generateOutline(input);

const blocks = sourceBlocks(text);
const words = (s: string) => new Set(s.normalize("NFC").toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []);
const df = new Map<string, number>();
for (const b of blocks) for (const w of words(text.slice(b.start, b.end))) df.set(w, (df.get(w) ?? 0) + 1);
const keys = (s: string) => [...words(s)].filter((w) => (df.get(w) ?? 0) > 0 && df.get(w)! <= Math.max(1, blocks.length * 0.3));
/** Tỉ lệ chữ khoá của `s` có trong `slice`; null khi `s` không có chữ khoá nào. */
const hit = (s: string, slice: string) => {
    const ks = keys(s);
    if (!ks.length) return null;
    const have = words(slice);
    return ks.filter((w) => have.has(w)).length / ks.length;
};

const lessons = outline.modules.flatMap((m) => m.lessons);
const fails: string[] = [];
const covered = new Array<boolean>(text.length).fill(false);
let [titleOk, titleScored, evenOk, topicOk, topicScored, overlaps, backwards] = [0, 0, 0, 0, 0, 0, 0];
lessons.forEach((l, i) => {
    const r = l.source_range;
    // Cách BE chia đều cũ: phần thứ i trong L phần bằng nhau.
    const even = text.slice(Math.floor((i * text.length) / lessons.length), Math.floor(((i + 1) * text.length) / lessons.length));
    if (!r || !(Number.isInteger(r.start) && Number.isInteger(r.end) && 0 <= r.start && r.start < r.end && r.end <= text.length)) {
        fails.push(`bài ${i + 1} "${l.title}": source_range ${JSON.stringify(r)} thiếu/sai`);
        return;
    }
    const slice = text.slice(r.start, r.end);
    covered.fill(true, r.start, r.end);
    const prev = lessons[i - 1]?.source_range;
    if (prev && r.start < prev.end) overlaps++;
    if (prev && r.start < prev.start) backwards++;
    const title = hit(l.title, slice) ?? hit(l.objective, slice);
    const titleEven = hit(l.title, even) ?? hit(l.objective, even);
    if (title !== null) {
        titleScored++;
        if (title >= 0.5) titleOk++;
        if ((titleEven ?? 0) >= 0.5) evenOk++;
    }
    const topics = l.plan.map((p) => hit(p.topic, slice)).filter((x): x is number => x !== null);
    topicScored += topics.length;
    topicOk += topics.filter((x) => x >= 0.5).length;
    const pct = (x: number | null) => (x === null ? "  –" : `${Math.round(x * 100)}%`.padStart(4));
    console.log(`${String(i + 1).padStart(2)} [${r.start}, ${r.end}) ${String(r.end - r.start).padStart(6)} ký tự · tên ${pct(title)} (chia đều ${pct(titleEven)}) · chủ đề ${topics.filter((x) => x >= 0.5).length}/${topics.length} · ${l.title.slice(0, 50)} ← "${slice.slice(0, 50).replace(/\s+/g, " ")}"`);
});

const blockChars = blocks.reduce((sum, b) => sum + b.end - b.start, 0);
const coveredChars = blocks.reduce((sum, b) => sum + covered.slice(b.start, b.end).filter(Boolean).length, 0);
const rate = titleScored ? titleOk / titleScored : 1;
console.log(`\n${file}: ${text.length} ký tự, ${blocks.length} khối, ${lessons.length} bài học, ${((Date.now() - started) / 1000).toFixed(1)} giây`);
console.log(`Có source_range: ${lessons.filter((l) => l.source_range).length}/${lessons.length} · phủ ${Math.round((coveredChars / Math.max(1, blockChars)) * 100)}% chữ nguồn · chồng bài trước ${overlaps} · lùi thứ tự ${backwards}`);
console.log(`Tên bài học khớp đoạn: ${titleOk}/${titleScored} (chia đều cũ: ${evenOk}/${titleScored}) · chủ đề bài tập khớp đoạn: ${topicOk}/${topicScored}`);
// Live: ≥ 80% bài học phải khớp. Mock: tên bài học giả, không chấm.
if (config.llmMode === "live" && rate < 0.8) fails.push(`chỉ ${Math.round(rate * 100)}% bài học khớp đoạn (cần ≥ 80%)`);
const usd = (usage.promptTokens * config.moovAppPrice.inPerM + usage.completionTokens * config.moovAppPrice.outPerM) / 1e6;
console.log(`\n${fails.length ? "FAIL" : "PASS"}${fails.length ? `\n- ${fails.join("\n- ")}` : ""}`);
console.log(`Tokens ${usage.promptTokens} vào / ${usage.completionTokens} ra · ≈ ${(usd * 26_000).toFixed(1)}đ · model ${model}`);
process.exit(fails.length ? 1 : 0);
