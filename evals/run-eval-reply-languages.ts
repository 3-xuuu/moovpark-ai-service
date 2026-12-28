/**
 * Gợi ý, Buddy, tìm lỗi code, Parent Pulse bằng zh, fr, es, id (hộp thư chung issue 22): chạy lại golden của từng tính năng ở mỗi tiếng.
 * Gọi LLM THẬT (~400đ cho EVERY=3). Hỏng = 422, câu mẫu sau 2 lượt model hỏng, sai tiếng hay sai xưng hô. In câu trả lời để đọc tay.
 *
 *   npm run eval:reply-languages            EVERY=3 (lấy 1/3 số ca) OFFSET=1 LANGS=zh,fr ONLY=hint,buddy
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import { askBuddy, type BuddyRequestT } from "../src/evaluation/buddy.js";
import { debugCode, type CodeDebugRequestT } from "../src/evaluation/code-debug.js";
import { generateHint, prepareHint, type HintRequestT } from "../src/evaluation/hint.js";
import { writeParentPulse, type ParentPulseRequestT } from "../src/evaluation/parent-pulse.js";
import { newLanguage, wrongAddress, wrongLanguage } from "../src/evaluation/reply-language.js";

type Usage = { promptTokens: number; completionTokens: number };
const every = Number(process.env.EVERY ?? 3);
const langs = (process.env.LANGS ?? "zh,fr,es,id").split(",");
const offset = Number(process.env.OFFSET ?? 0);
const only = (process.env.ONLY ?? "hint,buddy,debug,pulse").split(",");
const golden = (name: string) => readFileSync(new URL(`./${name}.golden.jsonl`, import.meta.url), "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as Record<string, unknown> & { id: string }).filter((_, i) => i % every === offset);
const RUN: Record<string, { file: string; ask: (c: Record<string, unknown>, lang: string) => Promise<{ text: string; usage: Usage; template?: boolean } | null> }> = {
    hint: {
        file: "hint",
        ask: async (c, lang) => {
            const p = prepareHint({ ...c, language: lang } as unknown as HintRequestT);
            if ("error" in p) return null;
            const r = await generateHint(p);
            return { text: r.hint, usage: r.usage, template: r.model === "template" && r.usage.promptTokens > 0 };
        },
    },
    buddy: { file: "buddy", ask: async (c, lang) => { const r = await askBuddy({ ...c, language: lang } as unknown as BuddyRequestT); return { text: r.answer, usage: r.usage }; } },
    debug: { file: "code-debug", ask: async (c, lang) => { const r = await debugCode({ ...c, answer_language: lang } as unknown as CodeDebugRequestT); return { text: r.explanation, usage: r.usage }; } },
    pulse: { file: "parent-pulse", ask: async (c, lang) => { const r = await writeParentPulse({ ...c, language: lang } as unknown as ParentPulseRequestT); return { text: [r.summary, ...r.strengths, ...r.next_steps].join("\n"), usage: r.usage }; } },
};
const jobs = only.flatMap((kind) => golden(RUN[kind]!.file).flatMap((c) => langs.map((lang) => ({ kind, lang, c }))));
const tally: Record<string, [number, number]> = {};
const total = { in: 0, out: 0 };
const lines: string[] = [];
await Promise.all(Array.from({ length: 12 }, async () => {
    for (let j; (j = jobs.shift()); ) {
        const { kind, lang, c } = j;
        const score = (tally[`${kind} ${lang}`] ??= [0, 0]);
        let text = "";
        let fail: string | null;
        try {
            const r = await RUN[kind]!.ask(c, lang);
            if (!r) continue;
            total.in += r.usage.promptTokens;
            total.out += r.usage.completionTokens;
            text = r.text;
            const l = newLanguage(lang);
            fail = r.template ? "câu mẫu sau 2 lượt hỏng" : l && (wrongLanguage(text, l) ?? wrongAddress(text, l, kind === "pulse" ? "parent" : "learner"));
        } catch (e) {
            fail = (e as Error).message;
        }
        score[1]++;
        if (!fail) score[0]++;
        lines.push(`${fail ? "✗" : "✓"} ${kind} ${lang} ${c.id}${fail ? ` · ${fail}` : ""}\n    ${text.replace(/\n/g, "\n    ")}`);
    }
}));
console.log(lines.sort().join("\n"));
console.log(Object.entries(tally).sort().map(([k, [a, b]]) => `${k}: ${a}/${b}`).join(" · "));
console.log(`${total.in}/${total.out} token`);
process.exit(0);
