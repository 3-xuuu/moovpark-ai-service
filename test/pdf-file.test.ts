import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { extractPdfFile } from "../src/kb/extract.js";
import { withBigFileSlot } from "../src/http/moov-app.js";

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

    it("hết giờ → lỗi có tên tín hiệu (route trả 502 cho thử lại, không báo file hỏng)", async () => {
        // FIFO không có bên ghi giữ pdftotext chờ đọc cho đến khi hết giờ.
        const dir = mkdtempSync(join(tmpdir(), "pdf-timeout-"));
        try {
            const input = join(dir, "waiting.pdf");
            execFileSync("mkfifo", [input]);
            await expect(extractPdfFile(input, 1000, 100)).rejects.toThrow(/SIGTERM/);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe("withBigFileSlot (tối đa 2 file lớn cùng lúc)", () => {
    it("người thứ ba chờ, được trao chỗ đúng thứ tự, lỗi không làm mất chỗ", async () => {
        const order: string[] = [];
        const gates: (() => void)[] = [];
        const job = (name: string) => withBigFileSlot(async () => {
            order.push(`vào ${name}`);
            await new Promise<void>((resolve) => gates.push(resolve));
            order.push(`ra ${name}`);
        });
        const a = job("a");
        const b = job("b");
        const c = job("c");
        const d = job("d");
        await new Promise((r) => setTimeout(r, 10));
        expect(order).toEqual(["vào a", "vào b"]);
        gates[0]!();
        await a;
        await new Promise((r) => setTimeout(r, 10));
        expect(order.slice(-1)).toEqual(["vào c"]);
        const failing = withBigFileSlot(async () => { throw new Error("hỏng"); });
        gates[1]!();
        await b;
        await new Promise((r) => setTimeout(r, 10));
        expect(order.slice(-1)).toEqual(["vào d"]);
        gates[2]!();
        await c;
        await expect(failing).rejects.toThrow("hỏng");
        gates[3]!();
        await d;
        // Sau khi tất cả ra, chỗ trống lại đủ 2.
        const free: string[] = [];
        await Promise.all([withBigFileSlot(async () => free.push("x")), withBigFileSlot(async () => free.push("y"))]);
        expect(free.sort()).toEqual(["x", "y"]);
    });
});
