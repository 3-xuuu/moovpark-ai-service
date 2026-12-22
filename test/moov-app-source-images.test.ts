import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { config } from "../src/config.js";
import { scanPages } from "../src/evaluation/ocr.js";
import { imageSize, parseDescription, parsePdfImageList, pdfImages, pickImages } from "../src/evaluation/source-images.js";
import { docxWithImages, extractText } from "../src/kb/extract.js";
import { ocrMockCalls } from "../src/llm/mock.js";

// T6: ảnh trong file nguồn (`sources/extract?images=1`), OCR riêng trang scan trong PDF có chữ, báo rõ file Office đời cũ.
let app: Awaited<ReturnType<typeof import("../src/app.js").buildApp>>;
let base = "";
const KEY = () => ({ "X-AI-Service-Key": process.env.AI_SERVICE_KEY ?? "" });
const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));

beforeAll(async () => {
    const { buildApp } = await import("../src/app.js");
    app = await buildApp();
    await app.listen({ port: 0, host: "127.0.0.1" });
    const addr = app.server.address();
    base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/api/moov-app/sources/extract`;
});
afterAll(async () => {
    await app?.close();
});

async function upload(name: string, images = false, fileName = name) {
    const fd = new FormData();
    fd.set("file", new Blob([fixture(name)]), fileName);
    const res = await fetch(images ? `${base}?images=1` : base, { method: "POST", headers: KEY(), body: fd });
    return { status: res.status, body: await res.json() };
}

type Img = { id: string; media_type: string; data: string; width: number; height: number; page: number | null; offset: number; description: string | null; has_text: boolean | null };

describe("ảnh trong file nguồn (T6)", () => {
    it("Word: trả ảnh thật đúng chỗ trong chữ, bỏ logo lặp và icon tí hon; không ?images thì như cũ", async () => {
        const plain = await upload("with-images.docx");
        expect(plain.status).toBe(200);
        expect(plain.body).not.toHaveProperty("images");
        expect(plain.body.text).not.toContain("[ẢNH");

        const r = await upload("with-images.docx", true);
        expect(r.status).toBe(200);
        const images = r.body.images as Img[];
        expect(images.map((img) => [img.id, img.width, img.height])).toEqual([["img-1", 240, 160], ["img-2", 200, 200]]);
        expect(r.body.image_info).toMatchObject({ found: 6, returned: 2, skipped: { small: 1, decoration: 3 } });
        for (const img of images) {
            expect(r.body.text.slice(img.offset, img.offset + 11)).toBe(`[ẢNH ${img.id}]`);
            expect(Buffer.from(img.data, "base64").subarray(1, 4).toString()).toBe("PNG");
            expect(img).toMatchObject({ media_type: "image/png", page: null, description: "Ảnh chụp khối lệnh Scratch", has_text: true });
        }
        expect(images[0]!.offset).toBeLessThan(images[1]!.offset);
        expect(r.body.text).not.toContain("[ẢNH #");
    });

    it("PowerPoint: ảnh gắn số slide; slide chỉ có hình được giữ khi xin ảnh", async () => {
        const r = await upload("with-images.pptx", true);
        expect(r.status).toBe(200);
        expect((r.body.images as Img[]).map((img) => img.page)).toEqual([1, 2]);
        expect(r.body.text.indexOf("[ẢNH img-1]")).toBeLessThan(r.body.text.indexOf("## Slide 2"));

        expect((await upload("pictures-only-img.pptx")).status).toBe(422);
        const pics = await upload("pictures-only-img.pptx", true);
        expect(pics.status).toBe(200);
        expect(pics.body.text).toContain("[ẢNH img-1]");
    });

    it("PDF có chữ: ảnh nhúng gắn trang, chữ có dấu trang; không ?images thì chữ y như trước", async () => {
        const plain = await upload("text-figure.pdf");
        expect(plain.body.text).not.toContain("<!-- trang");
        const r = await upload("text-figure.pdf", true);
        expect(r.status).toBe(200);
        expect(r.body.images).toHaveLength(1);
        expect(r.body.images[0]).toMatchObject({ page: 1, width: 300, height: 200 });
        expect(r.body.text).toMatch(/<!-- trang 1 -->\nBai 3\.[\s\S]*\[ẢNH img-1\]/u);
    });

    it("PDF lẫn trang chữ + trang scan + trang trắng: chỉ OCR trang scan, giữ chữ trang chữ", async () => {
        const before = ocrMockCalls;
        const r = await upload("mixed.pdf");
        expect(r.status).toBe(200);
        expect(ocrMockCalls - before).toBe(2);
        expect(r.body.ocr).toMatchObject({ pages: 2, skipped_pages: 0 });
        expect(r.body.text).toContain("Bai 3. Nhan vat noi");
        expect(r.body.text.indexOf("<!-- trang 2 -->")).toBeLessThan(r.body.text.indexOf("Bài 2"));
        expect(r.body.text).toContain("<!-- trang 4 -->");

        // Xin ảnh: trang scan không trả ảnh (chính là trang đã OCR), chỉ hình trên trang chữ.
        const withImages = await upload("mixed.pdf", true);
        expect((withImages.body.images as Img[]).map((img) => img.page)).toEqual([1]);
    });

    it("quá trần trang scan: đánh dấu trang chưa đọc, không 422", async () => {
        const old = config.ocr.maxPages;
        config.ocr.maxPages = 1;
        try {
            const r = await upload("mixed.pdf");
            expect(r.status).toBe(200);
            expect(r.body.ocr).toMatchObject({ pages: 1, skipped_pages: 1 });
            expect(r.body.text).toContain("[TRANG 3 CHƯA ĐỌC");
        } finally {
            config.ocr.maxPages = old;
        }
    });

    it("model mô tả sai dạng: ảnh vẫn trả, thiếu mô tả; quá số ảnh: đếm vào over_limit", async () => {
        process.env.MOCK_IMAGE_BAD = "1";
        const old = config.sourceImages.maxImages;
        config.sourceImages.maxImages = 1;
        try {
            const r = await upload("with-images.docx", true);
            expect(r.status).toBe(200);
            expect(r.body.images).toHaveLength(1);
            expect(r.body.images[0]).toMatchObject({ description: null, has_text: null });
            expect(r.body.image_info.skipped.over_limit).toBe(1);
            expect(r.body.text).not.toContain("[ẢNH img-2]");
        } finally {
            delete process.env.MOCK_IMAGE_BAD;
            config.sourceImages.maxImages = old;
        }
    });

    it("Word/PowerPoint/Excel đời cũ: báo cách lưu lại thành .docx, kể cả file .doc bị đổi tên thành .docx", async () => {
        for (const name of ["giao-an.doc", "giao-an.docx"]) {
            const r = await upload("old-word.doc", false, name);
            expect(r.status).toBe(400);
            expect(r.body.error).toMatchObject({ code: "FILE_TYPE_NOT_SUPPORTED" });
            expect(r.body.error.message).toContain(".docx");
        }
        // Word mới có mật khẩu cũng là vỏ OLE2 (luồng EncryptedPackage) → báo mật khẩu, không bảo "lưu lại .docx".
        const locked = Buffer.concat([Buffer.from("d0cf11e0a1b11ae1", "hex"), Buffer.alloc(504), Buffer.from("EncryptionInfo\0EncryptedPackage", "utf16le")]);
        const fd = new FormData();
        fd.set("file", new Blob([locked]), "bai-giang.docx");
        const res = await fetch(base, { method: "POST", headers: KEY(), body: fd });
        const body = await res.json();
        expect([res.status, body.error?.code]).toEqual([422, "FILE_UNREADABLE"]);
        expect(body.error.message).toContain("mật khẩu");
    });

    it("xin ảnh mà bỏ ảnh xong không còn chữ (PowerPoint toàn hình tí hon) → 422 như đường thường; zip bomb → 422", async () => {
        const plain = await upload("tiny-pictures.pptx");
        expect([plain.status, plain.body.error?.code]).toEqual([422, "FILE_NO_TEXT"]);
        const r = await upload("tiny-pictures.pptx", true);
        expect([r.status, r.body.error?.code]).toEqual([422, "FILE_NO_TEXT"]);
        const bomb = await upload("zip-bomb.docx", true);
        expect([bomb.status, bomb.body.error?.code]).toEqual([422, "FILE_UNREADABLE"]);
    });
});

describe("hàm phụ ảnh nguồn", () => {
    it("đọc Word bằng XML: heading theo tên kiểu, đánh số, bảng một hàng một dòng, hộp chữ một lần, bỏ chữ đã xoá/mã trường", async () => {
        const buf = readFileSync(new URL("./fixtures/docx-structures.docx", import.meta.url));
        const body = [
            "Đoạn một\tcột\ntrang sau\ndòng hai",
            "- Mục A\n- Mục B",
            "Không phải mục",
        ];
        // Heading/mục rỗng không để lại "#"/"-"; đoạn chuyển chỗ (moveFrom → moveTo) chỉ một lần; OLE 60 MB không bị giải nén.
        expect(await extractText(buf, "docx")).toBe(
            ["# Bài 1: Cộng", ...body, "Tên | Tuổi (năm)\nAn | 7\nTiêu đề trong ô", "Tiêu đề trang", "HỘP CHỮ", "Chữ hiện", "Hình:hết hình", "a & b <3 Đi", "## Hình minh hoạ", "Đoạn giữa", "Câu chuyển chỗ"].join("\n\n"),
        );
        // Ảnh trong ô nằm trong hàng; ảnh link ngoài (TargetMode External) bỏ; heading có ảnh → dấu ảnh dòng riêng.
        const { text, images } = docxWithImages(buf);
        expect(text).toContain("Tiêu đề trong ô | [ẢNH #1]\n");
        expect(text).toContain("Hình:\n[ẢNH #2]\nhết hình");
        expect(text).toContain("## Hình minh hoạ\n\n[ẢNH #3]\n\n[ẢNH #4]\n\nĐoạn giữa\n[ẢNH #5]\n\nCâu chuyển chỗ");
        expect(images.slice(0, 4).map((img) => [img.n, imageSize(img.data)])).toEqual([1, 2, 3, 4].map((n) => [n, { width: 120, height: 90 }]));
        // Ảnh 9 MB (quá trần giải nén 8 MB) không đọc vào RAM nhưng vẫn được đếm too_large, dấu của nó bị xoá.
        expect(images[4]!.data.length).toBe(0);
        const picked = pickImages(text, images);
        expect(picked.skipped.too_large).toBe(1);
        expect(picked.text).toContain("Đoạn giữa\n\nCâu chuyển chỗ");
        // Zip bomb: document.xml 31 MB sau giải nén → từ chối (422 ở route), không đọc vào RAM.
        expect(() => docxWithImages(fixture("zip-bomb.docx"))).toThrow();
    });

    it("đọc cỡ ảnh PNG/JPEG/WebP", () => {
        for (const f of ["math.png", "math.jpg", "math.webp"]) {
            const size = imageSize(fixture(f));
            expect(size?.width).toBeGreaterThan(100);
            expect(size?.height).toBeGreaterThan(100);
        }
        expect(imageSize(Buffer.from("not an image"))).toBeNull();
    });

    it("danh sách ảnh pdfimages: chỉ ảnh thật, bỏ mặt nạ và dòng tiêu đề", () => {
        const list = "page   num  type   width height\n------\n   1     0 image     300   200  rgb\n   1     1 smask     300   200  gray\n   3     2 image     510   660  gray\n";
        expect(parsePdfImageList(list)).toEqual([{ page: 1, num: 0, width: 300, height: 200 }, { page: 3, num: 2, width: 510, height: 660 }]);
    });

    it("ảnh PDF theo trang: trang trước dải trang có ảnh thì số ảnh vẫn khớp (pdfimages đánh số lại từ -f)", async () => {
        // mixed.pdf: trang 1 ảnh 300×200, trang 2 và 3 mỗi trang một ảnh 510×660.
        const got = await pdfImages(fixture("mixed.pdf"), new Set([3]), AbortSignal.timeout(30_000));
        expect(got.map((img) => [img.page, imageSize(img.data)])).toEqual([[3, { width: 510, height: 660 }]]);
    });

    it("trang scan = gần như không chữ mà có ảnh; trang trắng không OCR", () => {
        expect(scanPages(["Bài 1 có rất nhiều chữ ở đây", "", "  ", "12"], new Set([2, 4]))).toEqual([2, 4]);
    });

    it("lọc ảnh: đánh số theo vị trí dấu trong chữ, không theo thứ tự gom ảnh", () => {
        const png = fixture("math.png");
        const other = readFileSync(new URL("./fixtures/math.webp", import.meta.url));
        const picked = pickImages("Ngoài [ẢNH #2]\n\nHộp chữ [ẢNH #1]", [{ n: 1, data: other }, { n: 2, data: png }]);
        expect(picked.text).toBe("Ngoài [ẢNH img-1]\n\nHộp chữ [ẢNH img-2]");
        expect(picked.images.map((img) => img.media_type)).toEqual(["image/png", "image/webp"]);
    });

    it("lọc ảnh: định dạng lạ, trùng, đổi số theo ảnh giữ lại", () => {
        const png = fixture("math.png");
        const r = pickImages("A\n[ẢNH #1]\nB\n[ẢNH #2]\nC\n[ẢNH #3]\nD", [{ n: 1, data: Buffer.from("GIF89a....") }, { n: 2, data: png }, { n: 3, data: png }]);
        expect(r.images.map((img) => img.id)).toEqual(["img-1"]);
        expect(r.skipped).toMatchObject({ format: 1, duplicate: 1 });
        expect(r.text).toBe("A\nB\n[ẢNH img-1]\nC\nD");
    });

    it("đọc câu trả lời mô tả ảnh", () => {
        expect(parseDescription('```json\n{"description":"Khối  di chuyển 10 bước","has_text":true}\n```')).toEqual({ description: "Khối di chuyển 10 bước", has_text: true });
        expect(parseDescription('{"description":"","has_text":true}')).toBeNull();
        expect(parseDescription("không phải JSON")).toBeNull();
    });
});

describe("images=1 một lượt một lúc (T6, BE 21/12)", () => {
    it("lượt images=1 thứ hai lúc lượt đầu đang chạy → 429 BUSY; lượt không images vẫn chạy; xong thì nhận lượt mới", async () => {
        const gateway = await import("../src/llm/gateway.js");
        const real = gateway.streamChat;
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        let entered!: () => void;
        const started = new Promise<void>((r) => (entered = r));
        // Giữ lượt đầu ở bước mô tả ảnh tới khi test cho chạy tiếp.
        let first: ReturnType<typeof upload> | undefined;
        const spy = vi.spyOn(gateway, "streamChat").mockImplementation(async (...args) => {
            entered();
            await gate;
            return real(...args);
        });
        try {
            first = upload("with-images.docx", true);
            await started;
            const second = await upload("with-images.docx", true);
            expect(second).toMatchObject({ status: 429, body: { error: { code: "BUSY" } } });
            expect((await upload("with-images.docx")).status).toBe(200);
            release();
            expect((await first!).status).toBe(200);
            expect((await upload("with-images.docx", true)).status).toBe(200);
        } finally {
            release();
            await first?.catch(() => undefined);
            spy.mockRestore();
        }
    });

    it("lượt images=1 lỗi giữa chừng vẫn nhả khoá cho lượt sau", async () => {
        const gateway = await import("../src/llm/gateway.js");
        const spy = vi.spyOn(gateway, "streamChat").mockRejectedValue(new Error("model down"));
        try {
            await upload("with-images.docx", true);
        } finally {
            spy.mockRestore();
        }
        expect((await upload("with-images.docx", true)).status).toBe(200);
    });
});
