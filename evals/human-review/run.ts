/**
 * Kiểm thử "như người thật": sinh bài bằng LLM THẬT → dựng trang giống trình học moov-app (Be Vietnam Pro 20px, react-markdown
 * + GFM, công thức chỉ trong `$$…$$`) → chụp PNG bằng Chrome headless để agent `human-content-tester` nhìn như học sinh/giáo viên.
 * Bài MCQ/FILL_BLANK/NUMERIC có thêm gợi ý bậc 1 cho một câu trả lời sai, gửi language "vi" như moov-app đang gửi (HintService.java).
 *
 *   WT=<worktree> /home/fuong/MoovParkAI/lam-dem/run-live.sh evals/human-review/run.ts [--only id1,id2] [--out dir]   sinh mới (≈ 3–5đ/bài)
 *   npx tsx evals/human-review/run.ts --from dump.jsonl [--out dir]   dựng lại bài có sẵn (dòng {id, activity, hint?}, như EVAL_DUMP), miễn phí
 */
import "dotenv/config";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { generateActivity, type Activity, type ActivityGenerateRequestT } from "../../src/evaluation/activity-generate.js";
import { generateHint, prepareHint, type HintRequestT } from "../../src/evaluation/hint.js";
import { clearRecentActivities } from "../../src/evaluation/recent-activities.js";

type Case = Partial<ActivityGenerateRequestT> & { id: string; requested_type: ActivityGenerateRequestT["requested_type"]; content_language: string; instruction_language: string };
type Rec = { id: string; activity: Activity; hint?: string | null; note?: string };

const arg = (name: string) => {
    const i = process.argv.indexOf(name);
    return i > 0 ? process.argv[i + 1] : undefined;
};
const out = resolve(arg("--out") ?? `/tmp/human-review-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}`);
mkdirSync(out, { recursive: true });

/** Câu trả lời sai điển hình để xin gợi ý (đáp số lệch 1, chọn lựa chọn sai đầu tiên). */
function wrongAnswer(a: Activity): Record<string, unknown> | null {
    const c = a.content as Record<string, any>;
    if (a.type === "MCQ") {
        const wrong = (c.options as { id: string; correct: boolean }[]).find((o) => !o.correct);
        return wrong ? { selected: [wrong.id] } : null;
    }
    if (a.type === "NUMERIC") return { value: Number(c.answer) + 1 };
    if (a.type === "FILL_BLANK") return { blanks: (c.blanks as { answers: string[] }[]).map((b) => (/^\d+$/.test(b.answers[0] ?? "") ? String(Number(b.answers[0]) + 1) : "nha")) };
    return null;
}

async function hintFor(a: Activity, input: Case): Promise<string | null> {
    const answer = wrongAnswer(a);
    if (!answer) return null;
    const req: HintRequestT = { activity: { type: a.type, title: a.title, content: a.content }, student_answer: answer, hint_level: 1, previous_hints: [], language: "vi", learner_age: input.learner_age ?? null, level: input.level ?? null, focus_question_id: null };
    const p = prepareHint(req);
    if ("error" in p) return `[${p.error.code}]`;
    return (await generateHint(p)).hint;
}

async function generate(): Promise<Rec[]> {
    const only = arg("--only")?.split(",");
    const cases = readFileSync(new URL("./cases.jsonl", import.meta.url), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Case).filter((c) => !only || only.includes(c.id));
    const recs: Rec[] = [];
    for (const c of cases) {
        clearRecentActivities();
        const { id, ...rest } = c;
        const input = { lesson_kind: "STANDARD", subject: null, level: null, learner_age: null, topic: null, objective: null, source: null, instructions: null, points: 10, section: null, available_media: [], ...rest } as ActivityGenerateRequestT;
        try {
            const { activity } = await generateActivity(input);
            const rec: Rec = { id, activity, hint: await hintFor(activity, c).catch((e: Error) => `[hint error: ${e.message}]`) };
            recs.push(rec);
            appendFileSync(`${out}/records.jsonl`, `${JSON.stringify(rec)}\n`);
            console.log(`✓ ${id}`);
        } catch (e) {
            console.log(`✗ ${id}: ${(e as { body?: { error?: { code?: string } } }).body?.error?.code ?? (e as Error).message}`);
        }
    }
    return recs;
}

const page = (r: Rec) => `<!doctype html><html><head><meta charset="utf-8">
<link href="https://fonts.googleapis.com/css2?family=Be+Vietnam+Pro:wght@400;600;700&display=swap" rel="stylesheet">
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/katex@0.16.22/dist/katex.min.css">
<script src="https://cdn.jsdelivr.net/npm/marked@15/marked.min.js"></script>
<script src="https://cdn.jsdelivr.net/npm/katex@0.16.22/dist/katex.min.js"></script>
<script src="https://cdn.jsdelivr.net/npm/katex@0.16.22/dist/contrib/auto-render.min.js"></script>
<style>
body{margin:0;background:#eef2f8;font-family:'Be Vietnam Pro',sans-serif;color:#0b2447}
.wrap{display:flex;gap:32px;padding:24px;align-items:flex-start}
.card{width:890px;background:#fff;border-radius:16px;padding:32px 40px;box-shadow:0 2px 0 #dfe6f0}
h1{font-size:32px;margin:0 0 20px}
.c{font-size:20px;line-height:1.65}.c p{white-space:pre-line;margin:0 0 12px}.c table{border-collapse:collapse}.c td,.c th{border:1px solid #cfd8e3;padding:6px 12px}
.c blockquote{border-left:4px solid #9cc3ff;margin:0;padding-left:16px;color:#556}
.opt{display:flex;gap:16px;align-items:center;border:2px solid #e3e9f2;border-radius:14px;padding:14px 18px;margin:12px 0;font-size:20px}
.opt b{border:1px solid #cfd8e3;border-radius:6px;padding:2px 10px;font-size:15px;color:#667}
.blank{display:inline-block;width:190px;height:52px;border:2px solid #9aa8bb;border-radius:10px;vertical-align:middle;margin:0 6px}
.ui{font-size:15px;color:#8090a5;margin:10px 0}
.match{display:grid;grid-template-columns:minmax(0,1fr) 9rem minmax(0,1fr);gap:12px 0}
.match div.i{border:2px solid #e3e9f2;border-radius:14px;padding:12px 16px;font-size:20px;line-height:1.5}
.expl{margin-top:24px;border-top:2px dashed #e3e9f2;padding-top:16px}
.hint{width:480px;background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 2px 0 #dfe6f0}
.hint .top{background:#8e1b2c;color:#fff;padding:18px 24px;font-weight:700;font-size:22px}
.hint .h{margin:18px;border:2px solid #c9b8f0;background:#f6f2ff;border-radius:12px;padding:14px;font-size:18px}
.card2{border:2px solid #e3e9f2;border-radius:14px;padding:16px;margin:12px 0}
</style></head><body><div class="wrap"><div class="card" id="card"></div><div id="side"></div></div>
<script>
const R = ${JSON.stringify(r).replace(/</g, "\\u003c")};
const md = (s) => marked.parse(String(s ?? ""), { gfm: true, breaks: true });
const blocks = (v) => (v || []).filter((b) => b.type === "TEXT" || typeof b === "string").map((b) => md(b.markdown ?? b)).join("");
const ui = (s) => '<div class="ui">' + s + '</div>';
const a = R.activity, c = a.content || {};
let h = '<h1>' + (a.title || "") + '</h1><div class="c">';
// Thứ tự hiện của moov-app: vế phải bài nối và mục bài sắp xếp bị xáo (ở đây đảo/xoay cố định để ảnh lặp lại được).
const rot = (xs) => xs.length > 1 ? xs.slice(1).concat(xs.slice(0, 1)) : xs;
switch (a.type) {
  case "MCQ": h += blocks(c.prompt) + c.options.map((o, i) => '<div class="opt"><b>' + "ABCDEF"[i] + '</b>' + md(o.text).replace(/^<p>|<\\/p>\\n?$/g, "") + '</div>').join(""); break;
  case "FILL_BLANK": h += md(String(c.text).replace(/\\{\\{\\d+\\}\\}/g, "@@BLANK@@")).replaceAll("@@BLANK@@", '<span class="blank"></span>'); break;
  case "NUMERIC": h += blocks(c.prompt) + '<span class="blank"></span> ' + (c.unit || ""); break;
  case "MATCH": h += ui("Tap an item on the left, then an item on the right to pair them.") + '<div class="match">' + c.pairs.map((p, i) => '<div class="i">' + md(p.left) + '</div><div></div><div class="i">' + md(rot(c.pairs)[i].right) + '</div>').join("") + '</div>'; break;
  case "ORDER": h += ui("Drag the items into the right order.") + rot(c.items).map((it) => '<div class="opt">' + md(it.text) + '</div>').join(""); break;
  case "FLASHCARD": h += c.cards.map((x) => '<div class="card2"><b style="font-size:24px">' + x.front + '</b>' + (x.phonetic ? ' <i>' + x.phonetic + '</i>' : '') + '<div>' + md(x.back) + '</div>' + (x.example ? '<div style="color:#556">' + md(x.example) + '</div>' : '') + '</div>').join(""); break;
  case "CONTENT": h += blocks(c.blocks); break;
  case "WRITING": h += blocks(c.prompt) + '<div class="blank" style="display:block;width:auto;height:140px"></div>'; break;
  default: h += blocks(c.prompt || c.blocks) + '<pre style="font-size:13px;white-space:pre-wrap">' + JSON.stringify(c, null, 1).slice(0, 1500) + '</pre>';
}
if (c.explanation) h += '<div class="expl">' + ui("Shown after the student submits:") + md(c.explanation) + '</div>';
document.getElementById("card").innerHTML = h + '</div>';
if (R.hint) document.getElementById("side").innerHTML = '<div class="hint"><div class="top">Step-by-step hints</div><div class="h"><b>Hint 1</b><br>' + R.hint + '</div>' + ui("&nbsp;&nbsp;&nbsp;&nbsp;Hint for a wrong answer (app sends language &quot;vi&quot;).") + '</div>';
renderMathInElement(document.body, { delimiters: [{ left: "$$", right: "$$", display: false }], throwOnError: false });
</script></body></html>`;

function shoot(r: Rec) {
    const html = `${out}/${r.id}.html`;
    writeFileSync(html, page(r));
    const size = JSON.stringify(r.activity.content).length;
    const height = Math.min(6000, 900 + Math.round(size * 0.9));
    execFileSync("google-chrome-stable", ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--virtual-time-budget=6000", `--window-size=1480,${height}`, `--screenshot=${out}/${r.id}.png`, `file://${html}`], { stdio: "ignore" });
}

const from = arg("--from");
const recs = from ? readFileSync(from, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Rec) : await generate();
for (const r of recs) shoot(r);
console.log(`\n${recs.length} ảnh ở ${out}`);
process.exit(0);
