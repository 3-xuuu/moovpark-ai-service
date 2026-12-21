/**
 * Đo glossary dịch khoá (T12) với model thật: chữ khoá tiếng Việt nhắc tên khối Scratch, dịch sang tiếng Anh có và không có glossary
 * (glossary = toàn bộ tên in trên khối vi → en, như BE sẽ gửi). Đếm ô thiếu thuật ngữ (`glossaryMisses`), in bản dịch để soát bằng mắt.
 * Chạy: WT=<worktree> lam-dem/run-live.sh evals/run-eval-translate-glossary.ts
 */
import { BLOCK_LABELS } from "../src/blocks/index.js";
import { translateActivity } from "../src/evaluation/translate.js";
import { translateTexts } from "../src/evaluation/translate-texts.js";
import { glossaryMisses } from "../src/translation/glossary.js";

const glossary = Object.values(BLOCK_LABELS).filter((l) => l.vi && l.en && l.vi !== l.en).map((l) => ({ source: l.vi, target: l.en }));
const texts = [
    "Bài 1: Kéo khối \"Khi bấm vào cờ xanh\" vào vùng lập trình",
    "Nhân vật di chuyển 10 bước rồi nói Xin chào trong 2 giây",
    "Dùng khối \"Liên tục\" để mèo chạy mãi không dừng",
    "Chương 2: Chuyển động liên tục và lặp lại",
    "Thêm khối \"Bật lại nếu chạm cạnh\" để nhân vật không chạy ra khỏi sân khấu",
    "Mỗi lần bấm phím, nhân vật xoay phải 15 độ",
    "Lặp lại 4 lần: di chuyển 50 bước, xoay phải 90 độ để vẽ hình vuông",
    "Em hãy dùng \"Lướt trong 1 giây tới điểm x: 0 y: 0\" để đưa mèo về giữa",
    "Đố vui: khối nào làm nhân vật nói một câu rồi tự tắt bóng nói?",
    "Bài 5: Ẩn và hiện nhân vật",
];
const VND = 26_000;
const cost = (u: { promptTokens: number; completionTokens: number }) => ((u.promptTokens * 0.15 + u.completionTokens * 0.47) / 1e6) * VND;

let total = 0;
for (const withGlossary of [false, true]) {
    const input = { target_language: "en" as const, texts: texts.map((text, i) => ({ key: `t${i}`, text, max: 300 })), ...(withGlossary ? { glossary } : {}) };
    const r = await translateTexts(input);
    total += cost(r.usage);
    const missed = r.translations.filter((t) => glossaryMisses(glossary, texts[Number(t.key.slice(1))]!, t.text).length);
    console.log(`\n=== texts/translate ${withGlossary ? "CÓ" : "KHÔNG"} glossary: thiếu thuật ngữ ${missed.length}/${r.translations.length}, skipped ${r.skipped.length}, ${r.calls} lượt, ${cost(r.usage).toFixed(1)}đ`);
    for (const t of r.translations) {
        const miss = glossaryMisses(glossary, texts[Number(t.key.slice(1))]!, t.text);
        console.log(`${miss.length ? "✗" : "✓"} ${t.text}${miss.length ? `   ← thiếu ${miss.map((g) => `"${g.target}"`).join(", ")}` : ""}`);
    }
}

const activity = {
    type: "MCQ" as const,
    title: "Khối bắt đầu chương trình",
    content: {
        prompt: [{ type: "TEXT", markdown: "Khối nào chạy đầu tiên khi em bấm lá cờ xanh? Gợi ý: không phải \"Xoay phải 15 độ\"." }],
        options: [
            { id: "a", text: "Khi bấm vào cờ xanh", correct: true },
            { id: "b", text: "Di chuyển 10 bước", correct: false },
            { id: "c", text: "Xoay phải 15 độ", correct: false },
        ],
        explanation: "Khối \"Khi bấm vào cờ xanh\" là khối mũ: chương trình bắt đầu từ đây, sau đó mới tới \"Di chuyển 10 bước\".",
    },
};
for (const withGlossary of [false, true]) {
    const r = await translateActivity({ activity, target_language: "en", ...(withGlossary ? { glossary } : {}) });
    total += cost(r.usage);
    console.log(`\n=== activities/translate ${withGlossary ? "CÓ" : "KHÔNG"} glossary: glossary_missed ${withGlossary ? r.glossaryMissed : "-"}, ${cost(r.usage).toFixed(1)}đ`);
    console.log(JSON.stringify({ title: r.activity.title, ...r.activity.content }, null, 1));
}
console.log(`\nTổng ≈ ${total.toFixed(1)}đ`);
