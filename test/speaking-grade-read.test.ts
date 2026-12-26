import { describe, expect, it } from "vitest";
import { readSpeaking } from "../src/evaluation/speaking-grade.js";

type Ctx = Parameters<typeof readSpeaking>[1];

// Bản chữ như máy chấm trả: từ có "~" ở đầu là từ máy nghe không chắc. Dựng giống `heardOf`.
function ctxOf(say: string, codes: [string, number][] = [["VOCABULARY_GRAMMAR", 5]]): Ctx {
    const words = say.split(" ").map((t) => ({ text: t.replace(/^~/, ""), start_ms: 0, end_ms: 0, confidence: 1, pron: 80, unsure: t.startsWith("~") }));
    let at = 0;
    const unsure: [number, number][] = [];
    for (const w of words) {
        if (w.unsure) unsure.push([at, at + w.text.length]);
        at += w.text.length + 1;
    }
    const text = words.map((w) => w.text).join(" ");
    const clear = words.map((w) => (w.unsure ? " ".repeat(w.text.length) : w.text)).join(" ");
    const h = { input: { id: "r1" }, speech: { words }, text, unsure, clear, marked: clear, reason: null };
    return { lang: "vi", codes, graded: [h] } as unknown as Ctx;
}

const graded = (quote: string, corrections: unknown[] = []) => ({
    status: "GRADED",
    criteria: [{ code: "VOCABULARY_GRAMMAR", score: 3, evidence: [{ response_id: "r1", quote }], reason: "Em dùng câu đúng." }],
    corrections,
    feedback: { summary: "Em nói tốt.", strengths: [], next_steps: [] },
});

describe("speaking readSpeaking", () => {
    it("trích dẫn model đã bỏ tiếng ậm ừ/từ lặp vẫn khớp bản chữ gốc", () => {
        const r = readSpeaking(graded("the girl is running"), ctxOf("Um, the, the girl is, er, running."));
        expect(r.criteria[0]!.evidence).toEqual([{ quote: "the, the girl is, er, running.", response_id: "r1" }]);
        expect(r.soft.join(" ")).not.toContain("evidence");
    });

    it("trích dẫn không khớp vắt qua từ máy nghe không chắc", () => {
        expect(readSpeaking(graded("the girl running"), ctxOf("the girl um ~is running")).criteria[0]!.evidence).toEqual([]);
        expect(readSpeaking(graded("the girl running"), ctxOf("the girl ~is running")).criteria[0]!.evidence).toEqual([]);
        expect(readSpeaking(graded("the girl"), ctxOf("the girl ~is running")).criteria[0]!.evidence).toEqual([{ quote: "the girl", response_id: "r1" }]);
        // chỗ khớp đầu vắt qua từ không chắc thì lấy chỗ sau
        const later = readSpeaking(graded("the girl went home"), ctxOf("the ~the girl, um, went home. The girl, um, went home."));
        expect(later.criteria[0]!.evidence).toEqual([{ quote: "The girl, um, went home.", response_id: "r1" }]);
        // chỗ khớp nguyên văn vắt qua từ không chắc cũng không được che chỗ sau
        const after = readSpeaking(graded("the girl is running"), ctxOf("the girl is ~really running. The girl is, um, running."));
        expect(after.criteria[0]!.evidence).toEqual([{ quote: "The girl is, um, running.", response_id: "r1" }]);
    });

    it("model chép cả dấu [unclear] vào trích dẫn → lấy đoạn nghe rõ dài nhất, không mất điểm", () => {
        const r = readSpeaking(graded("Opening [unclear] in Room A."), ctxOf("Opening ~talk, in Room A."));
        expect(r.criteria[0]).toMatchObject({ score: 3, status: "ASSESSED", evidence: [{ quote: "in Room A.", response_id: "r1" }] });
        expect(r.soft).toEqual([]);
        // chỉ có dấu [unclear] (kèm dấu câu) thì không phải bằng chứng
        for (const q of ["[unclear]", "[unclear].", "[unclear],"]) expect(readSpeaking(graded(q), ctxOf("Opening ~talk, Room A.")).criteria[0]!.evidence, q).toEqual([]);
        // câu sửa còn dấu [unclear] thì không cho em xem
        const fix = (suggestion: string) => [{ response_id: "r1", original: "He go", suggestion, type: "AGREEMENT", explanation: "x" }];
        expect(readSpeaking(graded("He go", fix("He goes [unclear]")), ctxOf("He go ~to school.")).corrections).toEqual([]);
        expect(readSpeaking(graded("He go", fix("He goes")), ctxOf("He go ~to school.")).corrections).toHaveLength(1);
    });

    it("máy nghe lặp một từ hàng nghìn lần: tìm trích dẫn không treo tiến trình", () => {
        const raw = graded("");
        raw.criteria[0]!.evidence = Array.from({ length: 10 }, () => ({ response_id: "r1", quote: "you know" }));
        const ctx = ctxOf(Array<string>(4500).fill("you").join(" "));
        const t = performance.now();
        expect(readSpeaking(raw, ctx).criteria[0]!.evidence).toEqual([]);
        expect(performance.now() - t).toBeLessThan(2000); // không bỏ qua từ lặp: ~8 giây
    });

    it("bỏ lỗi chỉ đổi từ đồng âm, giữ lỗi ngữ pháp thật", () => {
        const fixes = [
            { response_id: "r1", original: "there dog", suggestion: "their dog", type: "GRAMMAR", explanation: "x" },
            { response_id: "r1", original: "He go", suggestion: "He goes", type: "GRAMMAR", explanation: "x" },
        ];
        const r = readSpeaking(graded("He go", fixes), ctxOf("I like there dog. He go to school."));
        expect(r.corrections.map((c) => c.original)).toEqual(["He go"]);
        // model đã trừ điểm/nhắc trong nhận xét vì lỗi đó → làm lại
        expect(r.soft.join(" ")).toContain("homophones");
        const owner = readSpeaking(graded("He go", [
            { response_id: "r1", original: "dogs name", suggestion: "dog's name", type: "GRAMMAR", explanation: "x" },
            { response_id: "r1", original: "were happy", suggestion: "we're happy", type: "GRAMMAR", explanation: "x" },
        ]), ctxOf("He go. My dogs name is Max. Now were happy."));
        expect(owner.corrections.map((c) => c.original)).toEqual(["were happy"]);
        expect(owner.soft).toEqual([]);
        // chỉ đổi hoa/thường: bỏ lỗi, không làm lại
        const caseOnly = readSpeaking(graded("He go", [{ response_id: "r1", original: "he go", suggestion: "He go", type: "GRAMMAR", explanation: "x" }]), ctxOf("he go to school."));
        expect([caseOnly.corrections, caseOnly.soft]).toEqual([[], []]);
    });
});
