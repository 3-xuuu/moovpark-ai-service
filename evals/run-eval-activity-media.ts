// T7 live: đọc file thật có ảnh (như sources/extract?images=1) → sinh bài có available_media → in chỗ gắn ảnh để người kiểm chấm.
// npx tsx evals/run-eval-activity-media.ts <file.docx|pptx> <lang vi|en> <type:topic> [type:topic ...] [--out f.json] [--count]
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { docxWithImages, pptxWithImages } from "../src/kb/extract.js";
import { describeImages, pickImages, placeImages } from "../src/evaluation/source-images.js";
import { generateActivity, type ActivityGenerateRequestT } from "../src/evaluation/activity-generate.js";

const args = process.argv.slice(2);
const outAt = args.indexOf("--out");
const out = outAt >= 0 ? args.splice(outAt, 2)[1] : null;
const countOnly = args.includes("--count");
const [file, lang, ...cases] = args.filter((a) => a !== "--count");
const vnd = (u: { promptTokens: number; completionTokens: number }) => ((u.promptTokens * 0.15 + u.completionTokens * 0.47) / 1e6) * 26000;

const buf = readFileSync(file!);
const { text, images: raw } = file!.endsWith(".pptx") ? pptxWithImages(buf) : docxWithImages(buf);
const picked = pickImages(text, raw);
const images = placeImages(picked.text, picked.images, picked.skipped);
console.log(`ảnh: tìm ${raw.length}, giữ ${images.length}, bỏ ${JSON.stringify(picked.skipped)}; chữ ${picked.text.length} ký tự`);
if (countOnly) process.exit(0);
const d = await describeImages(images, picked.text, AbortSignal.timeout(300_000));
let cost = vnd(d.usage);
console.log(`mô tả ảnh: ${vnd(d.usage).toFixed(1)}đ`);
const uuid = (id: string) => { const h = createHash("sha1").update(id).digest("hex"); return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`; };
const media = images.filter((i) => i.description).map((i) => ({ mediaId: uuid(i.id), kind: "IMAGE", description: i.description!.slice(0, 300), source_ref: i.id }));
const byId = new Map(media.map((m) => [m.mediaId, m]));
const results: unknown[] = [];
for (const c of cases) {
    const [type, ...rest] = c.split(":");
    const input = {
        requested_type: type, lesson_kind: "STANDARD", subject: null, level: null, learner_age: 10,
        instruction_language: lang, content_language: lang, topic: rest.join(":"), objective: null,
        source: { kind: "TEXT", text: picked.text.slice(0, 100_000) }, instructions: null, points: 10, section: null, available_media: media,
    } as unknown as ActivityGenerateRequestT;
    try {
        const r = await generateActivity(input);
        cost += vnd(r.usage ?? { promptTokens: 0, completionTokens: 0 });
        const a = r.activity as { title: string; content: Record<string, unknown> };
        const shown: string[] = [];
        const blocks = (a.content.blocks ?? a.content.prompt ?? []) as { type: string; markdown?: string; mediaId?: string }[];
        blocks.forEach((b, i) => {
            if (b.type !== "IMAGE") return;
            const near = [blocks[i - 1], blocks[i + 1]].map((x) => (x?.markdown ?? "").replace(/\s+/g, " ").slice(-160)).join(" ⟂ ");
            shown.push(`IMAGE ${byId.get(b.mediaId!)?.source_ref}: «${byId.get(b.mediaId!)?.description?.slice(0, 120)}» | cạnh: ${near}`);
        });
        for (const card of (a.content.cards ?? []) as { front: string; imageMediaId: string | null }[]) if (card.imageMediaId) shown.push(`CARD "${card.front}" ← «${byId.get(card.imageMediaId)?.description?.slice(0, 120)}»`);
        for (const p of (a.content.pairs ?? []) as { left: string; leftImageMediaId: string | null }[]) if (p.leftImageMediaId) shown.push(`PAIR "${p.left}" ← «${byId.get(p.leftImageMediaId)?.description?.slice(0, 120)}»`);
        console.log(`\n== ${type} "${a.title}": ${shown.length} ảnh`);
        shown.forEach((s) => console.log("  ", s));
        results.push({ case: c, activity: a });
    } catch (e) {
        console.log(`\n== ${type}: LỖI ${(e as Error).message.slice(0, 200)}`);
    }
}
console.log(`\ntổng ≈ ${cost.toFixed(1)}đ`);
if (out) writeFileSync(out, JSON.stringify({ media, results }, null, 1));
