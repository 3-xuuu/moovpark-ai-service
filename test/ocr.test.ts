import { describe, expect, it } from "vitest";
import { sourceBlocks } from "../src/evaluation/course-outline.js";
import { countUncertainMarks, isEmptyOcrText, isScannedPdf, joinPages, ocrResponse, cleanPage, UNREADABLE_PAGE, withPageSlot } from "../src/evaluation/ocr.js";
import { detectKind, extractText, imageMediaType, truncateText } from "../src/kb/extract.js";

describe("OCR helpers", () => {
    it("phân loại PDF scan theo ngưỡng ký tự trung bình mỗi trang", () => {
        expect(isScannedPdf("x".repeat(39), 2)).toBe(true);
        expect(isScannedPdf("x".repeat(40), 2)).toBe(false);
        expect(isScannedPdf("", 0)).toBe(true);
    });

    it("ghép trang PDF theo thứ tự, đặt marker trước nội dung và đếm dấu chưa rõ", () => {
        const text = joinPages(["Bài 1", "Bài 2 [KHÔNG RÕ: mờ]"], true);
        expect(text.indexOf("<!-- trang 1 -->")).toBeLessThan(text.indexOf("Bài 1"));
        expect(text.indexOf("Bài 1")).toBeLessThan(text.indexOf("<!-- trang 2 -->"));
        expect(text.indexOf("<!-- trang 2 -->")).toBeLessThan(text.indexOf("Bài 2"));
        expect(countUncertainMarks(text)).toBe(1);
        expect(joinPages(["Bài 1"], false)).toBe("Bài 1");
        expect(isEmptyOcrText("<!-- trang 1 -->\n[TRANG TRỐNG] ")).toBe(true);
    });

    it("nhận magic bytes, giữ chính sách đuôi text và báo cắt nguồn", () => {
        const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        expect(imageMediaType(png)).toBe("image/png");
        expect(detectKind("toan.png", "", png)).toBe("image");
        expect(detectKind("anh.txt", "", png)).toBe("text");
        expect(detectKind("anh.png", "", Buffer.from("random"))).toBe(null);
        expect(truncateText("abcdef", 4)).toEqual({ text: "abcd", total_chars: 6, truncated: true });
    });

    it("đánh dấu cả response OCR và metadata khi nguồn vượt giới hạn", () => {
        const response = ocrResponse({ text: "abcdef", pages: 1, failed_pages: 0, uncertain_marks: 0, model: "mock", usage: { promptTokens: 1, completionTokens: 1 } }, 4);
        expect(response).toMatchObject({ text: "abcd", total_chars: 6, truncated: true, ocr: { truncated: true } });
    });

    it("bỏ khung ``` bao ngoài trang nhưng giữ code trong bài", () => {
        expect(cleanPage("```latex\nBài 1. $25 + 37 = ?$\n```")).toBe("Bài 1. $25 + 37 = ?$");
        expect(cleanPage("```\nBài 2\n```\n")).toBe("Bài 2");
        expect(cleanPage("Bài 3\n```python\nprint(1)\n```")).toBe("Bài 3\n```python\nprint(1)\n```");
    });

    it("đọc dòng tự chấm ĐỘ RÕ: bỏ dòng đó, trang không đọc được thì thay bằng thẻ", () => {
        expect(cleanPage("ĐỘ RÕ: rõ\n\nBài 1")).toBe("Bài 1");
        expect(cleanPage("**ĐỘ RÕ:** mờ một phần\nBài 2 [KHÔNG RÕ: mờ]")).toBe("Bài 2 [KHÔNG RÕ: mờ]");
        expect(cleanPage("```\nĐỘ RÕ: không đọc được\n```")).toBe(UNREADABLE_PAGE);
        expect(cleanPage("ĐỘ RÕ: không đọc được\nBài 10. 3 + 7 = ...")).toBe(UNREADABLE_PAGE);
        // Chữ "Độ rõ" nằm giữa bài thì giữ nguyên.
        expect(cleanPage("Bài 4. Độ rõ: rõ ràng")).toBe("Bài 4. Độ rõ: rõ ràng");
        expect(isEmptyOcrText(`<!-- trang 1 -->\n${UNREADABLE_PAGE}`)).toBe(true);
        expect(isEmptyOcrText("<!-- trang 1 -->\n[TRANG 1 LỖI]\n\n<!-- trang 2 -->\n[TRANG TRỐNG]")).toBe(true);
    });

    it("nhận dòng ĐỘ RÕ có lý do theo sau hoặc sau 1 câu dẫn (review 17/12)", () => {
        expect(cleanPage("ĐỘ RÕ: mờ một phần (góc phải)\nBài 1")).toBe("Bài 1");
        expect(cleanPage("ĐỘ RÕ: không đọc được – chữ quá nhỏ\nBài 10. 3 + 7 = ...")).toBe(UNREADABLE_PAGE);
        expect(cleanPage("Đây là bản chép:\nĐỘ RÕ: không đọc được")).toBe(UNREADABLE_PAGE);
        expect(cleanPage("ĐỘ RÕ: rõ\n```markdown\nBài 1\n```")).toBe("Bài 1");
        // Dòng "Độ rõ:" nằm sâu trong trang là nội dung tài liệu, giữ nguyên.
        expect(cleanPage("Bài 1\nBài 2\nĐộ rõ: không đọc được")).toBe("Bài 1\nBài 2\nĐộ rõ: không đọc được");
    });

    it("cả tiến trình chỉ chạy tối đa 3 trang cùng lúc", async () => {
        let active = 0;
        let peak = 0;
        const task = () =>
            withPageSlot(async () => {
                peak = Math.max(peak, ++active);
                await new Promise((r) => setTimeout(r, 5));
                active--;
            });
        await Promise.all(Array.from({ length: 8 }, task));
        expect(peak).toBe(3);
        await expect(withPageSlot(async () => { throw new Error("x"); })).rejects.toThrow("x");
        await Promise.all(Array.from({ length: 4 }, task));
        expect(peak).toBe(3);
    });

    it("không đọc ảnh như text trong extractText", async () => {
        await expect(extractText(Buffer.from("image"), "image")).rejects.toThrow("images must be processed by OCR");
    });

    it("loại marker trang thành ranh giới riêng khi cắt source blocks", () => {
        const text = "Nội dung trang một.\n\n<!-- trang 2 -->\n\nNội dung trang hai.";
        const blocks = sourceBlocks(text);
        expect(blocks).toHaveLength(2);
        expect(blocks.map(({ start, end }) => text.slice(start, end))).toEqual(["Nội dung trang một.", "Nội dung trang hai."]);
    });
});
