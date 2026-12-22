/**
 * Tải bản nháp khoá (do `course-draft-scratch3.ts` hay job dựng khoá ghi ra) lên ai-service để moov-app kéo về.
 *
 *   AI_URL=http://localhost:8090 AI_SERVICE_KEY=… npx tsx scripts/course-draft-upload.ts <thư mục nháp> [--job <jobId>]
 *
 * Thư mục nháp: `draft.json` + `media/<sha256>`. Không nêu --job thì tạo mã mới; nêu mã cũ thì thêm phiên bản.
 * In ra draftId (`jobId:vN`) để giáo viên dán vào màn nhập khoá (BE `POST /api/admin/course-imports/from-ai {draftId}`).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { newJobId } from "../src/course-build/draft-store.js";

const args = process.argv.slice(2);
const dir = args.find((a) => !a.startsWith("--") && args[args.indexOf(a) - 1] !== "--job");
const jobAt = args.indexOf("--job");
const jobId = jobAt >= 0 ? args[jobAt + 1] : newJobId();
const base = (process.env.AI_URL ?? "http://localhost:8090").replace(/\/$/, "");
const key = process.env.AI_SERVICE_KEY ?? "";
if (!dir || !jobId) {
    console.error("Cách dùng: AI_URL=… AI_SERVICE_KEY=… npx tsx scripts/course-draft-upload.ts <thư mục nháp> [--job <jobId>]");
    process.exit(2);
}

const root = `${base}/api/moov-app/courses/build/${jobId}`;
const headers = { "x-ai-service-key": key };

async function call(method: string, url: string, body: BodyInit, type: string): Promise<Response> {
    const res = await fetch(url, { method, headers: { ...headers, "content-type": type }, body });
    if (!res.ok) {
        // Lỗi giữa chừng: chạy lại với cùng --job chỉ tải các file còn thiếu, khỏi để lại job mồ côi 8 ngày.
        console.error(`${method} ${url.slice(base.length)} → ${res.status} ${await res.text()}\nchạy lại: --job ${jobId}`);
        process.exit(1);
    }
    return res;
}

const draft = readFileSync(path.join(dir, "draft.json"));
const saved = (await (await call("PUT", `${root}/draft`, draft, "application/json")).json()) as { draft_id: string; version: number; missing_media: string[] };
console.log(`đã lưu ${saved.draft_id}, còn thiếu ${saved.missing_media.length} file`);

let sent = 0;
for (const sha of saved.missing_media) {
    await call("PUT", `${root}/media/${sha}`, readFileSync(path.join(dir, "media", sha)), "application/octet-stream");
    if (++sent % 50 === 0) console.log(`  ${sent}/${saved.missing_media.length}`);
}

// Kiểm như BE sẽ kéo: bản nháp phải trả 200 khi đã đủ media, draftId khớp.
const check = await fetch(`${root}/draft?version=${saved.version}`, { headers });
const got = check.ok ? ((await check.json()) as { draftId?: string }).draftId : undefined;
if (got !== saved.draft_id) {
    console.error(`kiểm lại hỏng: GET draft → ${check.status}, draftId ${got}`);
    process.exit(1);
}
console.log(JSON.stringify({ jobId, draftId: saved.draft_id, media_uploaded: sent }));
