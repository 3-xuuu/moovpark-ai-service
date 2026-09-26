import { describe, expect, it } from "vitest";
import { MetaStreamFilter, mayBecomeToken, parseMeta, splitMeta, META_SENTINEL } from "../src/chat/meta.js";

const FULL = `Dạ bé 5 tuổi hợp lớp **Kids A** ạ. SĐT <PHONE_1> đúng không ạ?\n${META_SENTINEL}\n{"lead_state":{"child_age":5},"suggest":["Học phí?","Lịch học?"],"answered":true,"source":"faq"}`;

function stream(filter: MetaStreamFilter, text: string, size: number): string {
    let out = "";
    for (let i = 0; i < text.length; i += size) out += filter.feed(text.slice(i, i + size));
    const f = filter.finish();
    return out + f.tail;
}

describe("MetaStreamFilter", () => {
    it.each([1, 3, 7, 40, 1000])("chunk size %i: sentinel never leaks, visible complete", (size) => {
        const f = new MetaStreamFilter();
        const out = stream(f, FULL, size);
        expect(out).not.toContain("<<<");
        expect(out).toBe("Dạ bé 5 tuổi hợp lớp **Kids A** ạ. SĐT <PHONE_1> đúng không ạ?");
    });
    it("de-masks refs even when split across chunks", () => {
        const map = new Map([["<PHONE_1>", "0912345678"]]);
        for (const size of [1, 2, 5]) {
            const f = new MetaStreamFilter((s) => s.replace(/<PHONE_1>/g, map.get("<PHONE_1>")!));
            const out = stream(f, FULL, size);
            expect(out).toContain("SĐT 0912345678 đúng");
            expect(out).not.toContain("<PHONE");
        }
    });
    it.each([1, 4, 30, 1000])("chunk %i: model echo <state …/> / <reminder> → cắt khỏi visible, META sau đó vẫn parse", (size) => {
        const leaked =
            `Bé năm nay bao nhiêu tuổi? <state today="2026-09-15" turn="1" lead_state='{"phone_ref":"<PHONE_1>"}'/>\n` +
            `<reminder>Latest message overrides lead_state.</reminder>\n${META_SENTINEL}\n{"lead_state":{"child_age":5},"answered":true}`;
        const f = new MetaStreamFilter();
        const out = stream(f, leaked, size);
        expect(out).toBe("Bé năm nay bao nhiêu tuổi?");
        expect(out).not.toContain("<state");
        expect(f.droppedScaffold).toBe(true);
        const fin = f.finish();
        expect(fin.visible).toBe("Bé năm nay bao nhiêu tuổi?");
        expect(fin.meta?.lead_state?.child_age).toBe(5);
    });
    it("không cắt nhầm từ thường có 'state' / '<b>'", () => {
        const f = new MetaStreamFilter();
        const txt = `Trạng thái (state) của lớp: <b>mở</b>. The statement is <statement>. Còn 3 chỗ?`;
        const out = stream(f, txt, 5);
        expect(out).toBe(txt);
        expect(f.droppedScaffold).toBe(false);
    });
    it("model echo <server_hint> → cắt khỏi visible", () => {
        const f = new MetaStreamFilter();
        const out = stream(f, `Câu trả lời.<server_hint>internal only</server_hint>`, 3);
        expect(out).toBe("Câu trả lời.");
        expect(f.droppedScaffold).toBe(true);
    });
    it("parses META", () => {
        const f = new MetaStreamFilter();
        stream(f, FULL, 5);
        const r = f.finish();
        expect(r.meta?.lead_state).toEqual({ child_age: 5 });
        expect(r.meta?.suggest).toEqual(["Học phí?", "Lịch học?"]);
        expect(r.visible.endsWith("?")).toBe(true);
    });
    it("no META → whole text visible, meta null", () => {
        const f = new MetaStreamFilter();
        const out = stream(f, "Xin chào anh/chị!", 4);
        expect(out).toBe("Xin chào anh/chị!");
        expect(f.finish().meta).toBeNull();
    });
    it("broken META JSON → null, does not throw", () => {
        expect(parseMeta('{"lead_state": ')).toBeNull();
        expect(parseMeta("```json\n{\"answered\":false}\n```")?.answered).toBe(false);
    });
    describe("nhiều vòng tool (nextRound) — review 2026-09-25 P0-4", () => {
        const R1_META = `Dạ để em kiểm tra lịch ạ.\n${META_SENTINEL}\n{"answered":true,"suggest":["r1"]}`;
        const R2_META = `Lớp Kids A học thứ 7 lúc 9:00. Anh/chị muốn đăng ký không ạ?\n${META_SENTINEL}\n{"answered":true,"suggest":["r2"]}`;
        const R2_TEXT = "Lớp Kids A học thứ 7 lúc 9:00. Anh/chị muốn đăng ký không ạ?";
        function rounds(parts: string[], size: number) {
            const f = new MetaStreamFilter();
            let out = "";
            parts.forEach((p, i) => {
                if (i > 0) f.nextRound();
                for (let j = 0; j < p.length; j += size) out += f.feed(p.slice(j, j + size));
            });
            const fin = f.finish();
            return { out: out + fin.tail, fin };
        }

        it.each([1, 3, 7, 1000])("chunk %i: META ở vòng gọi tool không nuốt câu trả lời vòng sau", (size) => {
            const { out, fin } = rounds([R1_META, R2_META], size);
            expect(out).toBe(`Dạ để em kiểm tra lịch ạ.\n\n${R2_TEXT}`);
            expect(fin.visible).toBe(out);
            expect(fin.meta?.suggest).toEqual(["r2"]); // META vòng cuối thắng
        });

        it("vòng cuối không có META → dùng META vòng trước", () => {
            const { out, fin } = rounds([R1_META, R2_TEXT], 4);
            expect(out).toBe(`Dạ để em kiểm tra lịch ạ.\n\n${R2_TEXT}`);
            expect(fin.meta?.suggest).toEqual(["r1"]);
        });

        it("vòng 1 chỉ gọi tool (không text) → không chèn ngắt đoạn thừa", () => {
            const { out } = rounds(["", "\n", R2_META], 5);
            expect(out).toBe(R2_TEXT);
        });

        it("vòng 1 có text nhưng không META (đuôi còn trong buffer) → ngắt đoạn đúng chỗ", () => {
            const { out } = rounds(["Để em xem lịch", R2_META], 3);
            expect(out).toBe(`Để em xem lịch\n\n${R2_TEXT}`);
        });

        it("vòng 1 echo scaffold → vòng sau vẫn hiện bình thường", () => {
            const { out } = rounds([`Đợi em chút.<state today="x"/>rác`, R2_META], 4);
            expect(out).toBe(`Đợi em chút.\n\n${R2_TEXT}`);
        });
    });

    describe("dấu `<` thường trong câu trả lời — review 2026-09-25 P1-8", () => {
        it("không đứng stream tới hết câu", () => {
            const f = new MetaStreamFilter();
            const toks = ["Trẻ ", "< 6 tuổi ", "học lớp ", "Mầm, trẻ ", "lớn hơn ", "học lớp ", "Lá. Anh ", "chị cần ", "thêm gì ", "không ạ?"];
            let streamed = "";
            for (const t of toks) streamed += f.feed(t);
            const full = toks.join("");
            // Trước fix: chỉ "Trẻ " ra được, phần còn lại dồn tới finish(). Giờ chỉ còn đuôi KEEP chưa xả.
            expect(streamed.length).toBeGreaterThanOrEqual(full.length - 12);
            expect(streamed + f.finish().tail).toBe(full);
        });

        it("mayBecomeToken: chỉ giữ tiền tố của token thật", () => {
            for (const s of ["<", "<<", "<<<MET", "<PHO", "<PHONE_", "<PHONE_12", "<CHILD_1", "<sta", "<state", "<server_h", '<data type="par', "<remin"]) {
                expect(mayBecomeToken(s), s).toBe(true);
            }
            for (const s of ["< 6 tuổi", "<3 cả nhà", "<b", "<PHONE_x", "<statement", "<data type=\"tuition", "<< quan trọng"]) {
                expect(mayBecomeToken(s), s).toBe(false);
            }
        });

        it("fuzz 3000 cách cắt token: sentinel/ref không lọt, `<` thường giữ nguyên, output đúng từng ký tự", () => {
            const map = new Map([["<PHONE_1>", "0912345678"], ["<CHILD_1>", "Bin"]]);
            const demask = (s: string) => s.replace(/<(PHONE|CHILD)_1>/g, (m) => map.get(m)!);
            const reply = "Dạ, trẻ < 6 tuổi học lớp Mầm <3. Lịch của <CHILD_1> là 16:30-17:30, khi << đông >> thì chờ. Em đã ghi nhận <PHONE_1>. Anh/chị cần gì thêm ạ?";
            const full = `${reply}\n${META_SENTINEL}\n{"answered":true,"suggest":["a"]}`;
            const expected = demask(reply);
            let seed = 7;
            const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
            for (let trial = 0; trial < 3000; trial++) {
                const f = new MetaStreamFilter(demask);
                let out = "";
                for (let i = 0; i < full.length; ) {
                    const n = 1 + Math.floor(rand() * 14);
                    out += f.feed(full.slice(i, i + n));
                    i += n;
                }
                const fin = f.finish();
                out += fin.tail;
                expect(out).toBe(expected);
                expect(fin.meta?.answered).toBe(true);
            }
        });
    });

    it("splitMeta", () => {
        const r = splitMeta(FULL);
        expect(r.visible).not.toContain(META_SENTINEL);
        expect(r.meta?.source).toBe("faq");
    });
});
