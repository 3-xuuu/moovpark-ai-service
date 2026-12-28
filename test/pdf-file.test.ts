import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { extractPdfFile } from "../src/kb/extract.js";

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

describe("extractPdfFile (PDF trên 30MB đọc từ đĩa bằng pdftotext)", () => {
    it("đếm trang theo dấu ngắt trang, giữ đủ dấu", async () => {
        const one = await extractPdfFile(fixture("vi-text.pdf"), 200_000, 20_000);
        expect(one.pages).toBe(1);
        expect(one.text).toContain("Phượng");
        expect(one.totalChars).toBe(one.text.length);
        expect((await extractPdfFile(fixture("scan-2p.pdf"), 200_000, 20_000)).pages).toBe(2);
    });

    it("chỉ giữ keepChars ký tự, phần sau vẫn đếm vào totalChars", async () => {
        const cut = await extractPdfFile(fixture("vi-text.pdf"), 10, 20_000);
        expect(cut.text.length).toBeLessThanOrEqual(10);
        expect(cut.totalChars).toBeGreaterThan(50);
    });

    it("file hỏng → lỗi", async () => {
        await expect(extractPdfFile(fixture("old-word.doc"), 1000, 20_000)).rejects.toThrow(/pdftotext/);
    });
});
