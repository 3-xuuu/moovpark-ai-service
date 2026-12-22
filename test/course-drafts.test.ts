import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { afterAll, describe, expect, it } from "vitest";
import { DraftStore } from "../src/course-build/draft-store.js";
import { registerCourseDraftRoutes } from "../src/http/course-drafts.js";

/** Kho bản nháp khoá T1 + 4 đường moov-app kéo/ai-service gửi (BE TRA-LOI-BE-LAN-3). */
const key = { "x-ai-service-key": process.env.AI_SERVICE_KEY ?? "" };
const CENTER = "6f1c2a9e-4b7d-4e8a-9c3f-1a2b3c4d5e6f";
const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const draft = (media: Buffer[] = [png]) => ({
    schemaVersion: 1, draftId: "bị-đè", targetCenterId: CENTER, title: "Khoá thử", teachingLanguage: "vi", modules: [],
    media: media.map((b, i) => ({ id: `m${i}`, kind: "IMAGE", locale: null, alt: null, hasText: false, sha256: sha(b), bytes: b.length, contentType: "image/png", source: {} })),
});

const cleanup: (() => Promise<unknown>)[] = [];
afterAll(async () => {
    for (const f of cleanup) await f();
});

async function setup(maxBytes = 10 * 1024 * 1024, keepMs = 60_000) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "drafts-"));
    const store = new DraftStore(dir, maxBytes, keepMs);
    const app = Fastify();
    cleanup.push(() => app.close(), () => rm(dir, { recursive: true, force: true }));
    registerCourseDraftRoutes(app, store);
    const putDraft = (jobId: string, body: object, headers = key) => app.inject({ method: "PUT", url: `/api/moov-app/courses/build/${jobId}/draft`, headers, payload: body });
    const putMedia = (jobId: string, s: string, b: Buffer) =>
        app.inject({ method: "PUT", url: `/api/moov-app/courses/build/${jobId}/media/${s}`, headers: { ...key, "content-type": "application/octet-stream" }, payload: b });
    const get = (url: string, headers = key) => app.inject({ method: "GET", url: `/api/moov-app/courses/build/${url}`, headers });
    return { dir, store, app, putDraft, putMedia, get };
}

describe("bản nháp khoá T1 (courses/build/:jobId)", () => {
    it("bản nháp chỉ lấy được khi đủ media; draftId do server đặt; phiên bản tăng dần", async () => {
        const { putDraft, putMedia, get } = await setup();
        const one = await putDraft("cb_test1", draft());
        expect(one.statusCode).toBe(200);
        expect(one.json()).toEqual({ draft_id: "cb_test1:v1", version: 1, missing_media: [sha(png)] });
        expect((await get("cb_test1/draft")).statusCode).toBe(404);

        expect((await putMedia("cb_test1", sha(Buffer.from("khác")), png)).json().error.code).toBe("MEDIA_SHA_MISMATCH");
        expect((await putMedia("cb_test1", sha(png), png)).statusCode).toBe(204);
        expect((await putMedia("cb_test1", sha(png), png)).statusCode).toBe(204);

        const got = await get("cb_test1/draft");
        expect(got.statusCode).toBe(200);
        expect(got.headers["content-type"]).toMatch(/^application\/json/);
        expect(got.json()).toMatchObject({ draftId: "cb_test1:v1", targetCenterId: CENTER, title: "Khoá thử" });
        const file = await get(`cb_test1/media/${sha(png)}`);
        expect(Buffer.compare(file.rawPayload, png)).toBe(0);
        expect(file.headers["content-length"]).toBe(String(png.length));

        expect((await putDraft("cb_test1", { ...draft(), title: "Sửa lần 2" })).json()).toMatchObject({ draft_id: "cb_test1:v2", missing_media: [] });
        expect((await get("cb_test1/draft")).json()).toMatchObject({ draftId: "cb_test1:v2", title: "Sửa lần 2" });
        expect((await get("cb_test1/draft?version=1")).json().title).toBe("Khoá thử");
        expect((await get("cb_test1/draft?version=9")).statusCode).toBe(404);
        expect((await get("cb_test1/draft?version=0")).statusCode).toBe(404);
        expect((await get("cb_test1/draft?version=abc")).statusCode).toBe(400);
    });

    it("file sai cỡ khai, bản nháp hỏng → 404 (BE thử lại vô ích); sha trùng khác mô tả → 400", async () => {
        const { dir, putDraft, putMedia, get } = await setup();
        const lie = draft();
        lie.media[0]!.bytes = 999;
        expect((await putDraft("cb_lie", lie)).json().missing_media).toEqual([sha(png)]);
        await putMedia("cb_lie", sha(png), png);
        expect((await get("cb_lie/draft")).statusCode).toBe(404);

        await putDraft("cb_bad", draft([]));
        await writeFile(path.join(dir, "cb_bad", "v1.json"), '{"cụt');
        expect((await get("cb_bad/draft")).statusCode).toBe(404);

        const twice = draft([png, png]);
        expect((await putDraft("cb_dup", twice)).statusCode).toBe(200);
        twice.media[1]!.alt = "khác" as never;
        expect((await putDraft("cb_dup", twice)).json().error.code).toBe("MEDIA_SHA_CONFLICT");

        // Ảnh > 5 MB thì moov-app từ chối lúc kéo (cả lần nhập hỏng) → chặn ngay khi gửi bản nháp.
        const huge = draft();
        huge.media[0]!.bytes = 5 * 1024 * 1024 + 1;
        expect((await putDraft("cb_big", huge)).json().error.code).toBe("MEDIA_TOO_LARGE");
    });

    it("job hết hạn rồi ghi lại: đánh số tiếp, draftId cũ không trỏ nội dung mới", async () => {
        const { dir, store, putDraft, get } = await setup(10 * 1024 * 1024, 60_000);
        await putDraft("cb_re", draft([]));
        await putDraft("cb_re", draft([]));
        const old = (Date.now() - 120_000) / 1000;
        for (const f of ["v1.json", "v2.json", "media", "."]) await utimes(path.join(dir, "cb_re", f), old, old);
        expect(await store.sweep()).toBe(1);
        expect(await readdir(path.join(dir, "cb_re"))).toEqual(["retired"]);
        expect(await store.sweep()).toBe(0);
        expect((await get("cb_re/draft?version=1")).statusCode).toBe(404);
        expect((await putDraft("cb_re", { ...draft([]), title: "mới" })).json().draft_id).toBe("cb_re:v3");
        expect((await get("cb_re/draft?version=1")).statusCode).toBe(404);
    });

    it("hai lần gửi cùng lúc ra hai phiên bản khác nhau, không đè nhau", async () => {
        const { putDraft } = await setup();
        const [a, b] = await Promise.all([putDraft("cb_race", draft([])), putDraft("cb_race", draft([]))]);
        expect([a.json().version, b.json().version].sort()).toEqual([1, 2]);
    });

    it("chặn thiếu khoá, jobId sai dạng, thiếu targetCenterId, media gửi trước bản nháp", async () => {
        const { putDraft, putMedia, get } = await setup();
        expect((await putDraft("cb_x", draft(), { "x-ai-service-key": "sai" })).statusCode).toBe(401);
        expect((await get("cb_x/draft", { "x-ai-service-key": "sai" })).statusCode).toBe(401);
        expect((await putDraft("cb.x", draft())).statusCode).toBe(400);
        expect((await get("cb.x/draft")).statusCode).toBe(404);
        const { targetCenterId: _, ...noCenter } = draft();
        expect((await putDraft("cb_x", noCenter)).json().error.message).toMatch(/targetCenterId/);
        expect((await putDraft("cb_x", { ...draft(), media: [{ sha256: "ABC" }] })).statusCode).toBe(400);
        expect((await putDraft("cb_x", { ...draft(), media: {} })).statusCode).toBe(400);
        expect((await putMedia("cb_none", sha(png), png)).statusCode).toBe(404);
        expect((await get(`cb_x/media/${"0".repeat(64)}`)).statusCode).toBe(404);
    });

    it("đầy trần thì báo 507, không xoá bản còn hạn; bản quá hạn bị xoá để lấy chỗ", async () => {
        const { dir, store, putDraft } = await setup(2000, 60_000);
        expect((await putDraft("cb_old", { ...draft([]), pad: "x".repeat(1200) })).statusCode).toBe(200);
        const full = await putDraft("cb_new", { ...draft([]), pad: "y".repeat(1200) });
        expect([full.statusCode, full.json().error.code]).toEqual([507, "STORAGE_FULL"]);
        expect(full.json().error.message).toBe("Máy chủ đang đầy, dựng lại sau.");
        expect(await readdir(dir)).toContain("cb_old");

        const old = (Date.now() - 120_000) / 1000;
        for (const f of await readdir(path.join(dir, "cb_old"))) await utimes(path.join(dir, "cb_old", f), old, old);
        await utimes(path.join(dir, "cb_old", "media"), old, old);
        await utimes(path.join(dir, "cb_old"), old, old);
        expect((await putDraft("cb_new", { ...draft([]), pad: "y".repeat(1200) })).statusCode).toBe(200);
        expect(await readdir(path.join(dir, "cb_old"))).toEqual(["retired"]);
        expect(await store.sweep()).toBe(0);
    });
});
