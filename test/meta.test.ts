import { describe, expect, it } from "vitest";
import { MetaStreamFilter, parseMeta, splitMeta, META_SENTINEL } from "../src/chat/meta.js";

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
    it("splitMeta", () => {
        const r = splitMeta(FULL);
        expect(r.visible).not.toContain(META_SENTINEL);
        expect(r.meta?.source).toBe("faq");
    });
});
