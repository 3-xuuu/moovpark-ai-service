/**
 * Eval ngân hàng câu thi (BE 12/12 mục 7): cùng một nguồn, câu HARD phải khó hơn câu EASY (model chấm 1–5), không câu nào trùng
 * `avoid`, không câu nào nhắc câu khác. Gọi LLM THẬT → tốn tiền (~2đ/câu + ~0,5đ/lượt chấm).
 *
 *   LLM_MODE=live npx tsx evals/run-eval-exam-difficulty.ts [số câu mỗi mức, mặc định 5]
 */
import "dotenv/config";
import { config } from "../src/config.js";
import { generateActivity, OTHER_QUESTION, parseJson, sameIdea, sameQuestion, type ActivityGenerateRequestT } from "../src/evaluation/activity-generate.js";
import { streamChat } from "../src/llm/gateway.js";

const N = Number(process.argv[2] ?? 5);
const WATER = `Vòng tuần hoàn của nước. Nước trên Trái Đất luôn chuyển động không ngừng. Dưới ánh nắng Mặt Trời, nước ở sông, hồ, biển nóng lên và bốc hơi thành hơi nước bay lên cao. Lên cao, gặp không khí lạnh, hơi nước ngưng tụ thành những hạt nước rất nhỏ, tạo thành mây. Các hạt nước trong mây nhập lại thành hạt lớn hơn, khi đủ nặng thì rơi xuống thành mưa. Ở vùng núi cao lạnh giá, nước có thể rơi xuống thành tuyết. Nước mưa chảy trên mặt đất thành suối, sông rồi đổ ra biển; một phần thấm xuống đất thành nước ngầm. Cây cũng hút nước từ đất và thoát hơi nước qua lá. Nhờ vòng tuần hoàn này, nước được làm sạch tự nhiên và luôn có nước ngọt cho con người, động vật và cây cối.`;
const SOURCES: { name: string; input: Partial<ActivityGenerateRequestT> }[] = [
    { name: "khoa học: vòng tuần hoàn nước", input: { subject: "Khoa học", topic: "Vòng tuần hoàn của nước", source: { kind: "TEXT", text: WATER } } },
    { name: "toán lớp 4: nhân với số có hai chữ số", input: { subject: "Toán", topic: "Nhân với số có hai chữ số", source: null } },
];
const JUDGE = `You rate how hard one multiple-choice exam question is for a 10-year-old Vietnamese pupil.
1 = recall or recognise one fact stated plainly; 2 = understand one fact; 3 = apply one idea in one step; 4 = two steps or comparing close options; 5 = several steps of reasoning with very close, believable wrong options.
Judge the question and its options, not the topic. Output only JSON: {"score": n}`;

const price = config.moovAppPrice;
const tok = { in: 0, out: 0 };
const fails: string[] = [];
// EVAL_SOURCE=toán chỉ chạy nguồn có tên chứa chữ đó.
for (const src of SOURCES.filter((s) => !process.env.EVAL_SOURCE || s.name.includes(process.env.EVAL_SOURCE))) {
    const avoid: string[] = [];
    const scores: Record<"EASY" | "HARD", number[]> = { EASY: [], HARD: [] };
    console.log(`\n=== ${src.name}`);
    for (const difficulty of ["EASY", "HARD"] as const) {
        for (let i = 0; i < N; i++) {
            const input = {
                requested_type: "MCQ", lesson_kind: "EXAM", section: "Phần 1", level: null, learner_age: 10, instruction_language: "vi", content_language: "vi",
                objective: null, instructions: null, points: null, difficulty, avoid: avoid.slice(-30), ...src.input,
            } as ActivityGenerateRequestT;
            try {
                const r = await generateActivity(input);
                tok.in += r.usage.promptTokens;
                tok.out += r.usage.completionTokens;
                const c = r.activity.content as { prompt: { markdown: string }[]; options: { text: string; correct: boolean }[] };
                const question = c.prompt.map((b) => b.markdown).join(" ");
                // Trùng chữ, hoặc cùng ý viết lại (≥ 55% chữ chung, cùng phép tính): mục 7 cấm cả hai.
                const twin = avoid.find((q) => sameQuestion(q, question) || sameIdea(q, question.slice(0, 200)));
                if (twin) fails.push(`${src.name}: câu trùng ý avoid "${question.slice(0, 80)}" ~ "${twin.slice(0, 80)}"`);
                const ref = OTHER_QUESTION.exec(question)?.[0];
                if (ref) fails.push(`${src.name}: câu nhắc câu khác ("${ref}")`);
                avoid.push(question.slice(0, 200));
                const judged = await streamChat({ purpose: "activity-generate", messages: [{ role: "system", content: JUDGE }, { role: "user", content: JSON.stringify({ question, options: c.options.map((o) => o.text) }) }], thinking: false, temperature: 0, maxTokens: 50, jsonMode: true });
                tok.in += judged.usage.promptTokens;
                tok.out += judged.usage.completionTokens;
                const score = Number((parseJson(judged.content) as { score?: unknown }).score);
                scores[difficulty].push(score);
                console.log(`  ${difficulty} ${score} | ${question.replace(/\s+/g, " ").slice(0, 140)} → ${c.options.find((o) => o.correct)?.text}`);
            } catch (error) {
                fails.push(`${src.name} ${difficulty}: ${(error as Error).message}`);
                console.log(`  ${difficulty} LỖI ${(error as Error).message}`);
            }
        }
    }
    const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
    const [easy, hard] = [mean(scores.EASY), mean(scores.HARD)];
    console.log(`  → trung bình EASY ${easy.toFixed(2)} · HARD ${hard.toFixed(2)}`);
    if (!(hard > easy)) fails.push(`${src.name}: HARD (${hard.toFixed(2)}) không khó hơn EASY (${easy.toFixed(2)})`);
}
const usd = (tok.in * price.inPerM + tok.out * price.outPerM) / 1e6;
console.log(`\n${fails.length ? "FAIL" : "PASS"} ${fails.length ? `\n- ${fails.join("\n- ")}` : ""}`);
console.log(`Tokens ${tok.in} vào / ${tok.out} ra · ≈ ${(usd * 26_000).toFixed(1)}đ · model ${config.llm.moovAppModel}`);
process.exit(fails.length ? 1 : 0);
