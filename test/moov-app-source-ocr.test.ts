import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { config } from "../src/config.js";
import { ocrMockCalls } from "../src/llm/mock.js";

let app: Awaited<ReturnType<typeof import("../src/app.js").buildApp>>;
let url = "";
const KEY = () => ({ "X-AI-Service-Key": process.env.AI_SERVICE_KEY ?? "" });
const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));

beforeAll(async () => {
    const { buildApp } = await import("../src/app.js");
    app = await buildApp();
    await app.listen({ port: 0, host: "127.0.0.1" });
    const addr = app.server.address();
    url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/api/moov-app/sources/extract`;
});
afterAll(async () => {
    await app?.close();
});

async function upload(bytes: Uint8Array, name: string, type = "") {
    const fd = new FormData();
    fd.set("file", new Blob([bytes], { type }), name);
    const res = await fetch(url, { method: "POST", headers: KEY(), body: fd });
    return { status: res.status, body: await res.json() };
}

function env(name: string, value: string | undefined) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
}

describe("OCR nguồn Moov App", () => {
    it("nhận diện PNG, JPEG và WebP bằng magic bytes rồi OCR một trang", async () => {
        for (const [file, name] of [["math.png", "toan.png"], ["math.jpg", "toan.jpg"], ["math.webp", "toan.webp"]] as const) {
            const result = await upload(fixture(file), name);
            expect(result.status).toBe(200);
            expect(result.body).toMatchObject({ file_kind: "image", ocr: { pages: 1, uncertain_marks: 1 } });
            expect(result.body.text).toContain("Bài 1");
        }
    });

    it("OCR PDF scan có marker từng trang theo thứ tự, còn PDF có chữ không gọi OCR", async () => {
        const scan = await upload(fixture("scan-2p.pdf"), "scan.pdf");
        expect(scan.status).toBe(200);
        expect(scan.body).toMatchObject({ file_kind: "pdf", ocr: { pages: 2 } });
        expect(scan.body.text.indexOf("<!-- trang 1 -->")).toBeLessThan(scan.body.text.indexOf("Bài 1"));
        expect(scan.body.text.indexOf("Bài 1")).toBeLessThan(scan.body.text.indexOf("<!-- trang 2 -->"));
        expect(scan.body.text.indexOf("<!-- trang 2 -->")).toBeLessThan(scan.body.text.indexOf("Bài 2"));

        const before = ocrMockCalls;
        const textPdf = await upload(fixture("vi-text.pdf"), "text.pdf");
        expect(textPdf.status).toBe(200);
        expect(textPdf.body).not.toHaveProperty("ocr");
        expect(ocrMockCalls).toBe(before);
    });

    it("báo giới hạn ảnh và số trang PDF scan trước khi gọi OCR", async () => {
        const oldBytes = config.ocr.maxImageBytes;
        const oldPages = config.ocr.maxPages;
        try {
            Object.assign(config.ocr, { maxImageBytes: 1 });
            const image = await upload(fixture("math.png"), "toan.png");
            expect([image.status, image.body.error.code]).toEqual([413, "IMAGE_TOO_LARGE"]);
            Object.assign(config.ocr, { maxPages: 1 });
            const pdf = await upload(fixture("scan-2p.pdf"), "scan.pdf");
            expect([pdf.status, pdf.body.error.code]).toEqual([422, "TOO_MANY_PAGES"]);
        } finally {
            Object.assign(config.ocr, { maxImageBytes: oldBytes, maxPages: oldPages });
        }
    });

    it("tiếp tục khi một trang lỗi và trả lỗi có cấu trúc khi mọi trang lỗi", async () => {
        const before = process.env.MOCK_OCR_FAIL_PAGES;
        try {
            env("MOCK_OCR_FAIL_PAGES", "2");
            const partial = await upload(fixture("scan-2p.pdf"), "scan.pdf");
            expect(partial.status).toBe(200);
            expect(partial.body.text).toContain("Bài 1");
            expect(partial.body.text).toContain("[TRANG 2 LỖI]");
            expect(partial.body.ocr.failed_pages).toBe(1);
            // Trang lỗi + trang trắng/mờ: không còn chữ đọc được → cho thử lại, không trả 200 rỗng (review 17/12).
            env("MOCK_OCR_BLANK", "1");
            const failedBlank = await upload(fixture("scan-2p.pdf"), "scan.pdf");
            expect([failedBlank.status, failedBlank.body.error.code]).toEqual([502, "OCR_FAILED"]);
            env("MOCK_OCR_BLANK", undefined);
            env("MOCK_OCR_BLURRY", "1");
            const failedBlurry = await upload(fixture("scan-2p.pdf"), "scan.pdf");
            expect([failedBlurry.status, failedBlurry.body.error.code]).toEqual([502, "OCR_FAILED"]);
            env("MOCK_OCR_BLURRY", undefined);
            env("MOCK_OCR_FAIL_PAGES", "1,2");
            const failed = await upload(fixture("scan-2p.pdf"), "scan.pdf");
            expect([failed.status, failed.body.error.code]).toEqual([502, "OCR_FAILED"]);
        } finally {
            env("MOCK_OCR_FAIL_PAGES", before);
        }
    });

    it("chữ trắng trả FILE_NO_TEXT, ảnh hỏng không làm route crash", async () => {
        const before = process.env.MOCK_OCR_BLANK;
        try {
            env("MOCK_OCR_BLANK", "1");
            const blank = await upload(fixture("math.png"), "toan.png");
            expect([blank.status, blank.body.error.code]).toEqual([422, "FILE_NO_TEXT"]);
            const blankPdf = await upload(fixture("blank.pdf"), "blank.pdf");
            expect([blankPdf.status, blankPdf.body.error.code]).toEqual([422, "FILE_NO_TEXT"]);
        } finally {
            env("MOCK_OCR_BLANK", before);
        }
        const blurry = process.env.MOCK_OCR_BLURRY;
        try {
            env("MOCK_OCR_BLURRY", "1");
            const res = await upload(fixture("scan-2p.pdf"), "scan.pdf");
            expect([res.status, res.body.error.code]).toEqual([422, "FILE_NO_TEXT"]);
            expect(res.body.error.message).toContain("quá mờ");
        } finally {
            env("MOCK_OCR_BLURRY", blurry);
        }
        const corrupt = await upload(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("garbage")]), "hong.png");
        expect([200, 422, 502]).toContain(corrupt.status);
    });
});
