import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startFakeBe } from "./fake-be.js";

/**
 * TC-G-06: BE xoá tài liệu KB bằng DELETE; HttpURLConnection tự thêm Content-Type form-urlencoded dù không có body
 * → trước đây ai-service trả 415 và BE báo "kb delete failed: 415 UNSUPPORTED_MEDIA_TYPE".
 */
let be: Awaited<ReturnType<typeof startFakeBe>>;
let app: Awaited<ReturnType<typeof import("../src/app.js").buildApp>>;
let base = "";
const KEY = () => ({ "X-AI-Service-Key": process.env.AI_SERVICE_KEY! });

beforeAll(async () => {
    be = await startFakeBe();
    process.env.BE_BASE_URL = be.url;
    const { buildApp } = await import("../src/app.js");
    app = await buildApp();
    await app.listen({ port: 0, host: "127.0.0.1" });
    const addr = app.server.address();
    base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
});
afterAll(async () => {
    await app?.close();
    await be?.close();
    const { sql } = await import("../src/db/client.js");
    await sql.end();
});

describe("Content-Type form-urlencoded", () => {
    it("DELETE với Content-Type form-urlencoded và body rỗng không bị 415", async () => {
        const res = await fetch(`${base}/api/kb/documents/00000000-0000-0000-0000-000000000000?partnerId=12`, {
            method: "DELETE",
            headers: { ...KEY(), "Content-Type": "application/x-www-form-urlencoded" },
        });
        expect(res.status).toBe(404); // không tồn tại — quan trọng là đã vào được handler
    });

    it("form-urlencoded có nội dung vẫn bị từ chối 415", async () => {
        const res = await fetch(`${base}/api/kb/documents/00000000-0000-0000-0000-000000000000/reindex`, {
            method: "POST",
            headers: { ...KEY(), "Content-Type": "application/x-www-form-urlencoded" },
            body: "a=b",
        });
        expect(res.status).toBe(415);
    });
});
