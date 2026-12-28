import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * POST /api/moov-app/sources/extract — file → chữ cho source.text. Chạy app thật (buildApp) để test đúng
 * giới hạn upload (400MB; trên 30MB chỉ PDF, đọc từ đĩa bằng pdftotext). Fixture PDF do Chrome xuất (pdf-parse cũ ném "bad XRef entry").
 */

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

async function upload(bytes: Uint8Array | string, name: string, type = "") {
    const fd = new FormData();
    fd.set("file", new Blob([bytes], { type }), name);
    const res = await fetch(url, { method: "POST", headers: KEY(), body: fd });
    return { status: res.status, body: await res.json() };
}

describe("POST /api/moov-app/sources/extract", () => {
    it("gate key, không phải multipart → 400", async () => {
        const fd = new FormData();
        fd.set("file", new Blob(["x"]), "a.txt");
        expect((await fetch(url, { method: "POST", body: fd })).status).toBe(401);
        const json = await fetch(url, { method: "POST", headers: { ...KEY(), "Content-Type": "application/json" }, body: "{}" });
        expect(json.status).toBe(400);
        expect((await json.json()).error.code).toBe("INVALID_REQUEST");
    });

    it("PDF tiếng Việt giữ đủ dấu", async () => {
        const r = await upload(fixture("vi-text.pdf"), "bai.pdf", "application/pdf");
        expect(r.status).toBe(200);
        expect(r.body).toMatchObject({ file_kind: "pdf", truncated: false });
        for (const word of ["Lục lạp", "sử dụng", "Phượng", "Đặng", "ỹ", "ỵ", "ự", "ụ", "ọ", "ẹ", "ị"]) expect(r.body.text).toContain(word);
        expect(r.body.total_chars).toBe(r.body.text.length);
    });

    it("Word .docx giữ heading", async () => {
        const r = await upload(fixture("bai-giang.docx"), "bai-giang.docx");
        expect(r.status).toBe(200);
        expect(r.body.file_kind).toBe("docx");
        expect(r.body.text).toMatch(/^# Bài 5: Quang hợp ở thực vật/);
    });

    it("PowerPoint, Excel, trang web (Studio cho chọn 3 loại này)", async () => {
        const ppt = await upload(fixture("lesson-animals.pptx"), "Bai 3 - Animals.PPTX");
        expect(ppt.body.file_kind).toBe("pptx");
        // Slide xếp theo số (slide10 sau slide2), chữ nhiều đoạn nối lại, ghi chú giáo viên kèm theo, bỏ số trang trong notes.
        expect(ppt.body.text).toBe(
            "## Slide 1\nAnimals & their homes\nA bird lives in a nest.\nGhi chú: Ask students where a bird lives.\n\n## Slide 2\nA fish lives in the sea.\nCon cá sống ở biển.\n\n## Slide 10\nReview: bird, fish, bee",
        );
        const xls = await upload(fixture("vocab.xlsx"), "tu-vung.xlsx");
        expect([xls.body.file_kind, xls.body.text]).toEqual(["xlsx", "## Sheet 1\nWord | Meaning\napple | quả táo & lê | 12\n\n## Sheet 2\nLesson 2"]);
        const html = await upload(fixture("worksheet.html"), "worksheet.htm");
        expect(html.body.file_kind).toBe("html");
        expect(html.body.text).toBe('# Weather words\n\nIt is "sunny" & warm.\n\n- rain\n- snow');
        // Giáo viên đổi đuôi: nội dung thật thắng tên file.
        expect((await upload(fixture("lesson-animals.pptx"), "slides.pdf")).body.file_kind).toBe("pptx");
    });

    it("lỗi theo dạng hợp đồng { error: { code, message } }", async () => {
        const cases: [Uint8Array | string, string, number, string][] = [
            // Deck toàn hình: trước đây ra "## Slide 1\n\n## Slide 2" và AI bịa bài từ đó.
            [fixture("pictures-only.pptx"), "phonics.pptx", 422, "FILE_NO_TEXT"],
            ["not a pdf", "hong.pdf", 422, "FILE_UNREADABLE"],
            ["PK fake", "bai.docx", 422, "FILE_UNREADABLE"],
            ["x", "anh.png", 400, "FILE_TYPE_NOT_SUPPORTED"],
            ["x", "word-cu.doc", 400, "FILE_TYPE_NOT_SUPPORTED"],
            // Ảnh/file chạy đổi đuôi .txt, .html: trước đây đọc ra rác rồi AI tạo bài "đây là file PNG".
            [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]), "anh.txt", 422, "FILE_UNREADABLE"],
            [new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, 0, 0]), "trang.html", 422, "FILE_UNREADABLE"],
        ];
        for (const [bytes, name, status, code] of cases) {
            const r = await upload(bytes, name);
            expect([name, r.status, r.body.error?.code]).toEqual([name, status, code]);
            expect(typeof r.body.error.message).toBe("string");
        }
    });

    it("file người dùng thật: .txt UTF-16 / ANSI / Mac (NFD), file Word đổi đuôi", async () => {
        const vi = "Bài 5: Quang hợp\r\nLá cây có lục lạp.";
        const utf16le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(vi, "utf16le")]);
        const utf16be = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(vi, "utf16le").swap16()]);
        // "Bài học" theo bảng mã windows-1258 (dấu thanh là ký tự riêng: 0xCC huyền, 0xF2 nặng).
        const ansi = Buffer.from([0x42, 0x61, 0xcc, 0x69, 0x20, 0x68, 0x6f, 0xf2, 0x63]);
        for (const [bytes, name] of [[utf16le, "word-unicode.txt"], [utf16be, "be.txt"], [Buffer.from(vi.normalize("NFD")), "mac.txt"]] as const) {
            const r = await upload(new Uint8Array(bytes), name);
            expect([name, r.status, r.body.text]).toEqual([name, 200, "Bài 5: Quang hợp\nLá cây có lục lạp."]);
        }
        expect((await upload(new Uint8Array(ansi), "cu.txt")).body.text).toBe("Bài học");
        for (const name of ["giao-an.pdf", "giao-an-cu.doc", "GIAO AN.DOCX"]) {
            const r = await upload(fixture("bai-giang.docx"), name);
            expect([name, r.status, r.body.file_kind]).toEqual([name, 200, "docx"]);
        }
        expect((await upload(fixture("vi-text.pdf"), "de-kiem-tra.docx")).body.file_kind).toBe("pdf");
    });

    it("chữ dài hơn trần source.text → cắt và báo truncated", async () => {
        const r = await upload("a".repeat(500_005), "dai.txt", "text/plain");
        expect(r.status).toBe(200);
        expect(r.body).toMatchObject({ file_kind: "text", total_chars: 500_005, truncated: true });
        expect(r.body.text).toHaveLength(500_000);
    });

    // Đệm sau %%EOF: pdftotext vẫn đọc như file gốc, file vượt 30MB để đi đường đọc từ đĩa.
    const padded = (name: string) => Buffer.concat([fixture(name), Buffer.from("\n%"), Buffer.alloc(31 * 1024 * 1024, 0x20), Buffer.from("\n")]);

    it("file > 30MB không phải PDF → 413, nói cách lưu lại", async () => {
        const r = await upload(new Uint8Array(30 * 1024 * 1024 + 1), "to.pdf");
        expect(r.status).toBe(413);
        expect(r.body.error.code).toBe("FILE_TOO_LARGE");
        expect(r.body.error.message).toContain("chỉ nhận PDF");
    });

    it("PDF chữ > 30MB (tới 400MB) → đọc từ đĩa, giữ đủ dấu", async () => {
        const r = await upload(padded("vi-text.pdf"), "sach.pdf", "application/pdf");
        expect(r.status).toBe(200);
        expect(r.body).toMatchObject({ file_kind: "pdf", truncated: false });
        for (const word of ["Lục lạp", "Phượng", "Đặng", "ỹ"]) expect(r.body.text).toContain(word);
        expect(r.body.total_chars).toBe(r.body.text.length);
        // Xin ảnh (job nền): file lớn không tách ảnh, vẫn trả chữ.
        const fd = new FormData();
        fd.set("file", new Blob([padded("vi-text.pdf")]), "sach.pdf");
        const withImages = await (await fetch(`${url}?images=1`, { method: "POST", headers: KEY(), body: fd })).json();
        expect(withImages).toMatchObject({ file_kind: "pdf", images: [], image_info: { found: 0 } });
    });

    it("không để lại file tạm, kể cả khi trả lỗi", async () => {
        const { readdirSync } = await import("node:fs");
        const { tmpdir } = await import("node:os");
        const temp = () => readdirSync(tmpdir()).filter((x) => x.startsWith("source-")).length;
        const before = temp();
        await upload(new Uint8Array(30 * 1024 * 1024 + 1), "to.pdf");
        await upload(padded("scan-2p.pdf"), "scan.pdf");
        await upload("xin chào", "a.txt", "text/plain");
        // fail() gửi trả lời ngay, thư mục tạm xoá trong finally ngay sau đó.
        for (let i = 0; i < 40 && temp() !== before; i++) await new Promise((r) => setTimeout(r, 50));
        expect(temp()).toBe(before);
    });

    it("PDF scan > 30MB → 413 nhờ nén lại (không nạp cả file vào RAM để OCR)", async () => {
        const r = await upload(padded("scan-2p.pdf"), "scan.pdf", "application/pdf");
        expect(r.status).toBe(413);
        expect(r.body.error.message).toContain("PDF scan trên 30MB");
    });
});
