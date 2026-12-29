/**
 * Dịch bài tập và chữ rời của khoá sang zh, fr, es, id (hộp thư chung issue 22): bài tự viết (nhiều bài dạy tiếng Anh) + các bài của golden gợi ý.
 * Gọi LLM THẬT (~600đ cho 4 tiếng). Hỏng = 422, lời giải sai tiếng hay sai xưng hô, ô tiếng Anh đang dạy bị dịch (`KEEP`). In bản dịch để đọc tay.
 *
 *   npm run eval:translate-languages            LANGS=zh,fr ONLY=own (bỏ golden gợi ý) SOURCES=vi
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import { translateActivity, type TranslateRequestT } from "../src/evaluation/translate.js";
import { translateTexts } from "../src/evaluation/translate-texts.js";
import { viShare } from "../src/evaluation/activity-generate.js";
import { newLanguage, withoutQuotes, wrongAddress, wrongLanguage, type ReplyLanguage } from "../src/evaluation/reply-language.js";

type Case = { id: string; source_language: "vi" | "en"; activity: TranslateRequestT["activity"] };
const langs = (process.env.LANGS ?? "zh,fr,es,id").split(",") as ReplyLanguage[];
const lines = (name: string) => readFileSync(new URL(`./${name}.golden.jsonl`, import.meta.url), "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as Case);
const seen = new Set<string>();
const borrowed = process.env.ONLY === "own" ? [] : lines("hint").filter((c) => !seen.has(c.activity.title) && seen.add(c.activity.title))
    .map((c) => ({ ...c, source_language: viShare([JSON.stringify(c.activity)]) > 0.1 ? "vi" as const : "en" as const }));
// Chữ tiếng Anh em đang học: phải còn nguyên trong bản dịch.
const KEEP: Record<string, string[]> = {
    "en-grammar-mcq": ["She ___ to school every day", "goes", "going"], "en-meaning-mcq": ["rabbit"], "en-fill": ["Yesterday, Tom {{1}} (play) football.", "\"played\"", "\"ate\""],
    "en-cards": ["\"red\"", "\"blue\"", "\"yellow\""], "en-cards-en": ["\"lion\"", "\"parrot\""], "en-listening": ["How much is this pencil?", "It's two dollars.", "Ten dollars"], "en-writing": ["My best friend is"],
    "human-spell-vi-unmarked-l1": ["rửa", "võng"], "math-content": ["$a \\\\times b = b \\\\times a$"], "stage-sprite": ["Bóng", "Forever"],
    "human-form-plays": ["My brother {{1}} (play) football", "\"plays\""], "en-forms": ["She {{1}} (go) to school by bus.", "They {{2}} (not like) milk.", "\"goes\""], "thousand-en": ["\"1000\"", "\"12500\""], "stage-decimal": ["0.5"], "en-gaps": ["{{1}} (u n c l _)", "{{2}} (a _ n t)", "\"uncle\""],
};
const total = { in: 0, out: 0 };
const spend = (u: { promptTokens: number; completionTokens: number }) => { total.in += u.promptTokens; total.out += u.completionTokens; };
const tally: Record<string, [number, number]> = {};
const out: string[] = [];
const jobs = [...lines("translate-languages"), ...borrowed].flatMap((c) => langs.filter((l) => l !== c.source_language).map((lang) => ({ c, lang })));
await Promise.all(Array.from({ length: 12 }, async () => {
    for (let j; (j = jobs.shift()); ) {
        const { c, lang } = j;
        const score = (tally[lang] ??= [0, 0]);
        let text = "";
        let fail: string | null;
        try {
            const r = await translateActivity({ activity: c.activity, source_language: c.source_language, target_language: lang });
            spend(r.usage);
            text = JSON.stringify({ title: r.activity.title, ...r.activity.content }).replace(/"(?:id|type|correct|multiple|caseSensitive|audioMediaId|rubric|phonetic)":(?:"[^"]*"|\{[^}]*\}|[a-z0-9]+),?/gu, "");
            const l = newLanguage(lang);
            const said = String(r.activity.content.explanation ?? "").replace(/dấu (?:hỏi|ngã)/gu, "");
            const lost = (KEEP[c.id] ?? []).find((k) => !text.includes(k) && !text.includes(k.replace(/"/g, "\\\"")));
            const c2 = r.activity.content as { text?: string; blanks?: { answers: string[] }[] };
            // Câu đã dịch mà đáp án còn nguyên chữ gốc.
            const mixed = c2.text && c2.text !== c.activity.content.text && !/[A-Za-z]+ \{\{\d\}\} \(/u.test(c2.text) && (c2.blanks ?? []).some((b, i) => /^[a-z]{3,}$/i.test(b.answers[0]!) && b.answers[0] === (c.activity.content.blanks as { answers: string[] }[])[i]!.answers[0]);
            fail = lost ? `mất "${lost}"` : mixed ? "câu đã dịch, đáp án chưa" : l && /\p{L}{2,}(?:[^\p{L}]+\p{L}{2,}){3}/u.test(withoutQuotes(String(c.activity.content.explanation ?? ""))) ? wrongLanguage(said, l) ?? wrongAddress(text, l, "learner") : null;
        } catch (e) {
            fail = (e as Error).message;
        }
        score[1]++;
        if (!fail) score[0]++;
        out.push(`${fail ? "✗" : "✓"} ${lang} ${c.id}${fail ? ` · ${fail}` : ""}\n    ${text}`);
    }
}));
const titles = ["Khoá Tiếng Anh cho bé", "Chương 1: Chào hỏi (Hello, Good morning)", "Bài 3: Màu sắc", "Animals: cat, dog, bird", "Luyện thi Cambridge Starters", "Lập trình Scratch: nhân vật và phông nền", "Em học cách giới thiệu bản thân bằng tiếng Anh và nghe hiểu những câu ngắn.", "Ôn tập giữa kì"];
for (const lang of langs) {
    const r = await translateTexts({ target_language: lang, source_language: "vi", texts: titles.map((text, i) => ({ key: String(i), text })) });
    spend(r.usage);
    out.push(`${r.skipped.length ? "✗" : "✓"} ${lang} texts\n    ${r.translations.map((t) => t.text).join(" | ")}`);
}
console.log(out.sort().join("\n"));
console.log(Object.entries(tally).map(([k, [a, b]]) => `${k}: ${a}/${b}`).join(" · "));
console.log(`${total.in}/${total.out} token ≈ ${(((total.in * 0.15 + total.out * 0.47) / 1e6) * 26_000).toFixed(0)}đ`);
process.exit(0);
