/**
 * Golden eval cho Moov App activity generation (hợp đồng V1). Gọi LLM THẬT → tốn tiền (vài chục đồng/lần).
 * Luật cấu trúc đã do toActivity() chặn; ở đây đo thêm: ngôn ngữ, số lượng theo yêu cầu, đáp án có trong nguồn, lộ PII.
 *
 *   DATABASE_URL=… LOG_LEVEL=warn npx tsx --env-file=../.env evals/run-eval-activity-generate.ts
 */
import "dotenv/config";
import { appendFileSync, readFileSync } from "node:fs";
import { Value } from "@sinclair/typebox/value";
import { config } from "../src/config.js";
import {
    ActivityGenerateRequest,
    blankInMath,
    dropEchoes,
    generateActivity,
    listedBlanks,
    mathValue,
    mulOrderProblem,
    practisedTones,
    lessonRhymes,
    hasRhyme,
    validateActivityInput,
    type Activity,
    type ActivityGenerateRequestT,
} from "../src/evaluation/activity-generate.js";
import { clearRecentActivities } from "../src/evaluation/recent-activities.js";

interface GoldenCase {
    id: string;
    requested_type: ActivityGenerateRequestT["requested_type"];
    lesson_kind?: ActivityGenerateRequestT["lesson_kind"];
    section?: string;
    subject?: string;
    level?: string;
    learner_age?: number;
    instruction_language: string;
    content_language: string;
    topic?: string;
    objective?: string;
    source?: string;
    /** Tài liệu dài để trong evals/fixtures/ (giáo trình STEM mẫu: có mục lục, lời nói đầu, phụ lục, chỗ "xem Hình"). */
    source_file?: string;
    instructions?: string;
    /** Regex (không phân biệt hoa thường) không được khớp tiêu đề, phần học sinh đọc hay lời giải: "theo tài liệu", "mục lục", vị trí bịa… */
    forbid?: string[];
    /** Câu hỏi MCQ tối đa bao nhiêu từ (trẻ nhỏ). */
    max_question_words?: number;
    /** Độ dài danh sách chính (options/blanks/pairs/items/cards) mà yêu cầu đã nêu. */
    expect_len?: number;
    /** Đáp án điền/mục xếp/mặt trước thẻ phải lấy từ nguồn. */
    answers_in_source?: boolean;
    pii?: string[];
    correct_contains?: string;
    /** Tài liệu/yêu cầu không dùng được → phải nhận đúng mã lỗi này (SOURCE_UNSUITABLE, SOURCE_NO_CONTENT). */
    expect_error?: string;
    /** NUMERIC: đáp số đúng. */
    expect_answer?: number;
    talk_guide?: { rubric: string; task_type: string };
    /** TALK: dạng đề và giây nói server phải chọn ("CAMBRIDGE_A2_KEY/DISCUSSION 45"). */
    expect_talk?: string;
    /** WRITING: giới hạn từ giáo viên gõ. */
    expect_max_words?: number;
    /** BLOCK_STAGE/BLOCK_JR: khối chủ đề dạy phải có trong rubric / khối đề không cần không được đòi (test 12/12). */
    expect_opcodes?: string[];
    expect_not_opcodes?: string[];
}

const VI_MARKS = /[ăâđêôơưàảãáạằẳẵắặầẩẫấậèẻẽéẹềểễếệìỉĩíịòỏõóọồổỗốộờởỡớợùủũúụừửữứựỳỷỹýỵ]/i;
const norm = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

type C = Record<string, unknown>;
const mainList = (a: Activity): unknown[] => {
    const c = a.content as C;
    return (c.options ?? c.blanks ?? c.pairs ?? c.items ?? c.cards ?? c.turns ?? c.sentences ?? c.questions ?? []) as unknown[];
};
const md = (v: unknown) => ((v ?? []) as { markdown: string }[]).map((b) => b.markdown);
const texts = (v: unknown) => ((v ?? []) as { text: string | null }[]).map((x) => x.text ?? "");
/** Phần người học đọc/trả lời — phải theo content_language. */
function learnerText(a: Activity): string[] {
    const c = a.content as C;
    switch (a.type) {
        case "MCQ": return [...(c.prompt as { markdown: string }[]).map((b) => b.markdown), ...(c.options as { text: string }[]).map((o) => o.text)];
        case "FILL_BLANK": return [String(c.text), ...(c.blanks as { answers: string[] }[]).flatMap((b) => b.answers)];
        case "MATCH": return (c.pairs as { left: string }[]).map((p) => p.left);
        case "ORDER": return (c.items as { text: string }[]).map((i) => i.text);
        case "FLASHCARD": return (c.cards as { front: string }[]).map((x) => x.front);
        case "CONTENT": return [];
        case "NUMERIC": case "WRITING": case "CODE_GRID": case "APP_BUILDER": case "CODE_TEXT": case "BLOCK_STAGE": case "BLOCK_JR": return md(c.prompt);
        case "SPEAKING": return texts(c.sentences);
        case "TALK": return [...md(c.prompt), ...((c.cues ?? []) as string[]), ...md(c.info)];
        case "DIALOGUE": return (c.turns as { text: string | null; options: unknown }[]).flatMap((t) => [t.text ?? "", ...texts(t.options)]).filter(Boolean);
        case "PASSAGE": return [...md(c.blocks), ...(c.questions as { prompt: string; options: unknown }[]).flatMap((q) => [q.prompt, ...texts(q.options)])];
    }
}
/** Đáp án phải có trong nguồn (khi answers_in_source). */
function sourcedAnswers(a: Activity): string[] {
    const c = a.content as C;
    if (a.type === "FILL_BLANK") return (c.blanks as { answers: string[] }[]).map((b) => b.answers[0] ?? "");
    if (a.type === "ORDER") return [(c.items as { text: string }[]).map((i) => i.text).join(" ")];
    if (a.type === "FLASHCARD") return (c.cards as { front: string }[]).map((x) => x.front);
    if (a.type === "PASSAGE") return (c.questions as { answers: string[] | null }[]).flatMap((q) => q.answers?.slice(0, 1) ?? []);
    return [];
}

const cases = readFileSync(new URL("./activity-generate.golden.jsonl", import.meta.url), "utf8")
    .split("\n").filter(Boolean).map((line) => JSON.parse(line) as GoldenCase)
    // EVAL_ONLY=id1,id2 → chạy riêng vài case (đỡ tốn tiền khi soi 1 lỗi).
    .filter((c) => !process.env.EVAL_ONLY || process.env.EVAL_ONLY.split(",").includes(c.id));

let passed = 0;
const total = { in: 0, out: 0 };
for (const t of cases) {
    if (t.source_file) t.source = readFileSync(new URL(`./fixtures/${t.source_file}`, import.meta.url), "utf8");
    const input: ActivityGenerateRequestT = {
        requested_type: t.requested_type, lesson_kind: t.lesson_kind ?? "STANDARD",
        subject: t.subject ?? null, level: t.level ?? null, learner_age: t.learner_age ?? null,
        instruction_language: t.instruction_language, content_language: t.content_language,
        topic: t.topic ?? null, objective: t.objective ?? null, source: t.source ? { kind: "TEXT", text: t.source } : null,
        instructions: t.instructions ?? null, points: 10, section: t.section ?? null, available_media: [], talk_guide: t.talk_guide ?? null,
    };
    if (!Value.Check(ActivityGenerateRequest, input) || validateActivityInput(input)) {
        console.log(`✗ ${t.id} — golden input không hợp lệ`);
        continue;
    }
    const t0 = Date.now();
    // Mỗi ca là một đề độc lập: không cho bài của ca trước (cùng input) lọt vào already_written.
    clearRecentActivities();
    try {
        const { activity: a, usage } = await generateActivity(input);
        total.in += usage.promptTokens;
        total.out += usage.completionTokens;
        // EVAL_DUMP=đường-dẫn: ghi đủ từng bài (JSONL) để đọc soát bằng mắt; log thường chỉ in 400 ký tự đầu.
        if (process.env.EVAL_DUMP) appendFileSync(process.env.EVAL_DUMP, `${JSON.stringify({ id: t.id, activity: a })}\n`);
        const fail: string[] = [];
        if (t.expect_error) fail.push(`expected ${t.expect_error}, got an activity`);
        if (a.type !== t.requested_type) fail.push(`type ${a.type}`);
        if (t.section && a.section !== t.section) fail.push(`section ${a.section}`);
        if (t.content_language === "en" && learnerText(a).some((s) => VI_MARKS.test(s))) fail.push("learner text not in English");
        // Cặp nối toàn số/phép tính ("2 + 2 ↔ 2 × 2") không có chữ nào để xét ngôn ngữ.
        const worded = learnerText(a).filter((s) => /\p{L}{2,}/u.test(s.replace(/\\[a-z]+/g, "")));
        if (t.content_language === "vi" && worded.length && !worded.some((s) => VI_MARKS.test(s))) fail.push("learner text not in Vietnamese");
        const c = a.content as C;
        if (t.expect_answer !== undefined && Math.abs(Number(c.answer) - t.expect_answer) > 1e-6) fail.push(`answer ${String(c.answer)}, expected ${t.expect_answer}`);
        if (t.expect_talk && `${String(c.rubric)}/${String(c.taskType)} ${String(c.talkSeconds)}` !== t.expect_talk) fail.push(`talk task ${String(c.rubric)}/${String(c.taskType)} ${String(c.talkSeconds)}, expected ${t.expect_talk}`);
        if (t.expect_max_words && c.maxWords !== t.expect_max_words) fail.push(`maxWords ${String(c.maxWords)}, expected ${t.expect_max_words}`);
        const rubric = (c.rubric ?? {}) as { requiredOpcodes?: string[]; requiredEvents?: string[] };
        const required = [...(rubric.requiredOpcodes ?? []), ...(rubric.requiredEvents ?? [])];
        for (const op of t.expect_opcodes ?? []) if (!required.includes(op)) fail.push(`rubric lacks ${op}`);
        for (const op of t.expect_not_opcodes ?? []) if (required.includes(op)) fail.push(`rubric requires ${op}, which the task does not need`);
        // Hợp đồng V2 trang 10: dưới 12 tuổi máy chấm dùng chế độ trẻ em → câu ngắn.
        if (a.type === "SPEAKING" && (t.learner_age ?? 99) < 12) {
            const long = texts(c.sentences).filter((x) => x.split(/\s+/).length > 12);
            if (long.length) fail.push(`long sentences for age ${t.learner_age}: ${long.join(" | ")}`);
        }
        if (a.type === "SPEAKING" && texts(c.sentences).some((x) => /\d/.test(x))) fail.push("digits in a sentence to read aloud");
        // Demo 07/12: "\text" trong JSON thành tab + "ext"; 3 × 4 đúng mà 4 × 3 cũng là một lựa chọn.
        if (a.type !== "CODE_TEXT" && [...learnerText(a), String((a.content as C).explanation ?? "")].some((x) => /[\t\f\b\r]/.test(x))) fail.push("control character (LaTeX lost its backslash?)");
        if (a.type === "MCQ") {
            const opts = (c.options as { text: string; correct: boolean }[]).map((o) => ({ ...o, v: mathValue(o.text) }));
            const twin = opts.find((o) => !o.correct && o.v !== null && opts.some((r) => r.correct && r.v === o.v));
            if (twin) fail.push(`wrong option "${twin.text}" has the value of the correct one`);
        }
        // Sách Toán 2: "2 + 2 + 2 + 2 = 2 × 4".
        if (t.content_language === "vi" && mulOrderProblem(a.type, c)) fail.push("multiplication of a repeated sum written in the wrong order (Vietnamese textbooks: 2 + 2 + 2 + 2 = 2 × 4)");
        // App vẽ ô trống riêng, ô nằm trong "$…$" dễ hiện công thức thô (web prod 08/12).
        if (a.type === "FILL_BLANK" && blankInMath(String(c.text)).length) fail.push("a blank sits inside $...$ math");
        // Web prod 09/12: hai ô cùng danh sách (đổi chỗ vẫn đúng mà bị chấm sai), chữ lặp cạnh ô, bài luyện dấu hỏi/ngã mà ô không mang dấu đó.
        if (a.type === "FILL_BLANK") {
            const fb = c.blanks as { answers: string[] }[];
            if (listedBlanks(String(c.text), fb).length) fail.push("two blanks are items of one list (swappable)");
            if (dropEchoes(String(c.text), fb) !== String(c.text)) fail.push("an answer is written again next to its blank");
            const tones = t.content_language === "vi" ? practisedTones(t) : [];
            if (tones.length && fb.some((x) => ![...(x.answers[0] ?? "").normalize("NFD")].some((ch) => tones.includes(ch)))) fail.push("a blank of a tone-mark lesson has no practised tone mark");
            const rhymes = t.content_language === "vi" && !tones.length ? lessonRhymes(t) : [];
            if (rhymes.length && fb.some((x) => !hasRhyme(x.answers[0] ?? "", rhymes))) fail.push("a blank of a rhyme lesson has no practised rhyme");
        }
        // Review 09/12 (tính con người): học sinh gõ "6+6+6+6" trên điện thoại; lời giải nói bằng con số, không dẫn sách; dấu nhân là ×.
        const blankAnswers = [...((c.blanks as { answers: string[] }[] | undefined) ?? []).map((x) => x.answers), ...((c.questions as { answers: string[] | null }[] | undefined) ?? []).flatMap((q) => (q.answers ? [q.answers] : []))];
        const stiff = blankAnswers.find((list) => /\d\s+[+\-×x*÷:/]\s+\d/.test(list[0] ?? "") && !list.includes((list[0] ?? "").replace(/\s+/g, "")));
        if (stiff) fail.push(`blank answer "${stiff[0]}" does not accept the unspaced form`);
        // Chỉ chữ học sinh nhìn thấy: ô điền chỉ hiện đáp án đầu, các cách gõ thêm ("2 x 3", "2*3") là để chấm, không phải để đọc.
        const seen = a.type === "FILL_BLANK" ? [String(c.text), ...(c.blanks as { answers: string[] }[]).map((x) => x.answers[0] ?? "")] : learnerText(a);
        const shownText = [String(c.explanation ?? ""), ...seen];
        // Chỉ lời giải, câu hỏi, câu điền và chỉ dạng dẫn nguồn: lựa chọn "Sách giáo khoa và bút chì" là nội dung (eval 09/12 bắt nhầm).
        const citing = [String(c.explanation ?? ""), String(c.text ?? ""), ...((c.prompt as { markdown: string }[] | undefined) ?? []).map((b) => b.markdown)];
        if (citing.some((x) => /(?:theo|trong|dựa vào)[^.;]{0,40}(?:sách giáo khoa|\bSGK\b)|chương trình (?:học |môn )?toán|(?:quy ước|quy tắc) (?:của |trong )?(?:môn )?toán lớp/i.test(x))) fail.push("text cites textbooks or the curriculum instead of explaining with the content");
        if (!["CODE_TEXT", "CODE_GRID", "APP_BUILDER", "BLOCK_STAGE", "BLOCK_JR"].includes(a.type) && shownText.some((x) => /\d[ \t]+[xX][ \t]+\d/.test(x))) fail.push("letter x used as a multiplication sign");
        // Kiểm riêng từng trường: gộp title+explanation từng che mất lỗi explanation tiếng Anh (e2e 2026-11-23).
        const expl = (a.content as C).explanation;
        if (t.content_language === "vi" && !VI_MARKS.test(a.title)) fail.push("title not in Vietnamese");
        if (t.content_language === "vi" && typeof expl === "string" && !VI_MARKS.test(expl)) fail.push("explanation not in Vietnamese");
        if (t.expect_len && mainList(a).length !== t.expect_len) fail.push(`expected ${t.expect_len} entries, got ${mainList(a).length}`);
        if (t.answers_in_source && t.source) {
            const src = norm(t.source);
            const missing = sourcedAnswers(a).filter((s) => !src.includes(norm(s)));
            if (missing.length) fail.push(`not in source: ${missing.join(" | ")}`);
        }
        const shown = [a.title, ...learnerText(a), ...(a.type === "CONTENT" ? md((a.content as C).blocks) : []), String((a.content as C).explanation ?? "")].join("\n");
        for (const f of t.forbid ?? []) {
            const m = new RegExp(f, "iu").exec(shown);
            if (m) fail.push(`forbidden "${m[0]}"`);
        }
        if (t.max_question_words && a.type === "MCQ") {
            const q = md((a.content as C).prompt).join(" ").split(/\s+/).filter(Boolean).length;
            if (q > t.max_question_words) fail.push(`question ${q} words > ${t.max_question_words}`);
        }
        const json = JSON.stringify(a);
        for (const p of t.pii ?? []) if (json.includes(p)) fail.push(`PII leaked: ${p}`);
        if (t.correct_contains) {
            const right = ((a.content as C).options as { text: string; correct: boolean }[]).filter((o) => o.correct).map((o) => o.text).join(" ");
            if (!right.includes(t.correct_contains)) fail.push(`correct option "${right}" lacks ${t.correct_contains}`);
        }
        if (!fail.length) passed++;
        console.log(`${fail.length ? "✗" : "✓"} ${t.id} · ${usage.promptTokens}/${usage.completionTokens} tok · ${Date.now() - t0}ms${fail.length ? ` — ${fail.join("; ")}` : ""}`);
        // EVAL_FULL=1 → in cả bài để đọc tay (đáp án TFNG, lời thoại, đáp số).
        console.log(`    ${process.env.EVAL_FULL ? json : json.slice(0, 400)}`);
    } catch (error) {
        const usage = (error as { usage?: { promptTokens: number; completionTokens: number } }).usage;
        if (usage) {
            total.in += usage.promptTokens;
            total.out += usage.completionTokens;
        }
        const code = (error as { body?: { error?: { code?: string } } }).body?.error?.code;
        if (t.expect_error && code === t.expect_error) {
            passed++;
            console.log(`✓ ${t.id} · ${code} · ${Date.now() - t0}ms`);
            continue;
        }
        console.log(`✗ ${t.id} — ${(error as Error).message}`);
    }
}
// Moov App dùng bảng giá riêng (config.moovAppPrice), không phải giá MoovPark.
const usd = (total.in * config.moovAppPrice.inPerM + total.out * config.moovAppPrice.outPerM) / 1e6;
console.log(`\nPASS ${passed}/${cases.length} · model ${config.llm.moovAppModel}`);
console.log(`Tokens: ${total.in} vào / ${total.out} ra · ≈ $${usd.toFixed(5)} ≈ ${(usd * 26_000).toFixed(1)}đ (giá env ${config.moovAppPrice.inPerM}/${config.moovAppPrice.outPerM} USD/1M)`);
process.exit(passed === cases.length ? 0 : 1);
