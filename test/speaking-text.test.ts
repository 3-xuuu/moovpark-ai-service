import { describe, expect, it } from "vitest";
import { speakText, type SpeakText } from "../src/evaluation/speaking-text.js";

/** Mọi câu trong bảng: chữ cố định + hàm gọi với số/chữ mẫu (đủ mọi nhánh: có/không danh sách, đọc hơn nửa/phần lớn, sót 1/nhiều từ). */
function allText(t: SpeakText): string[] {
    const gaps = Object.values(t.gaps);
    return [
        t.oneWay, t.examiner, t.pronFew, t.readOnScreen, t.notFound, t.notFoundReason, t.closeReason, t.everyWord, t.phrases, t.intonation,
        ...Object.values(t.canned).flat(), ...t.partial, ...t.unclearPassage, ...Object.values(t.strengths),
        t.pron(80, 12, ""), t.pron(80, 12, '"three"'),
        t.band1(""), t.band1(t.list(gaps)), t.band2("", true), t.band2(t.list(gaps.slice(0, 1)), true), t.band2(t.list(gaps.slice(0, 2)), false), t.band3(true), t.band3(false),
        t.follow("Children's books are now"), t.practise([t.quote("three"), t.quote("think")].join(t.sep)),
        t.readReason(78, 100, 0, ""), t.readReason(62, 81, 1, '"hours"'), t.readReason(62, 81, 8, ""),
    ];
}

describe("speakText: câu chữ chấm nói theo ngôn ngữ nhận xét (BE issue #22)", () => {
    it("học sinh luôn được gọi thân mật: không có vous/votre/vos, usted, Anda, 您 ở câu nào", () => {
        for (const lang of ["zh", "fr", "es", "id"] as const) {
            for (const adult of [false, true]) {
                const all = allText(speakText(lang, adult)).join("\n");
                expect(all, lang).not.toMatch(/(?<!\p{L})(?:vous|votre|vos|usted|ustedes)(?!\p{L})/iu);
                expect(all, lang).not.toMatch(/(?<!\p{L})Anda(?!\p{L})|您/u);
            }
        }
    });

    it("tiếng Trung câu nào cũng có chữ Hán; fr/es/id không có chữ Hán hay chữ chỉ tiếng Việt có; số ít/số nhiều đúng", () => {
        for (const s of allText(speakText("zh", false))) expect(s).toMatch(/\p{Script=Han}/u);
        for (const lang of ["fr", "es", "id"] as const) {
            for (const s of allText(speakText(lang, false))) expect(s, lang).not.toMatch(/\p{Script=Han}|[ăđơưạảãẹẻẽĩỉịọỏõụủũỳỵỷỹấầẩẫậắằẳẵặếềểễệốồổỗộớờởỡợứừửữự]/iu);
        }
        expect(speakText("fr", false).readReason(62, 81, 1, "")).toContain("(1 mot oublié)");
        expect(speakText("es", false).readReason(62, 81, 2, "")).toContain("(2 palabras omitidas)");
    });

    it("danh sách chỗ cần luyện nối theo từng tiếng; tiếng Việt, tiếng Anh giữ y như trước", () => {
        const xs = ["a", "b", "c"];
        expect(["vi", "en", "zh", "fr", "es", "id"].map((l) => speakText(l as never, false).list(xs))).toEqual(["a và b và c", "a and b and c", "a，b，c", "a, b et c", "a, b y c", "a, b, dan c"]);
        expect(speakText("zh", false).practise(["“three”", "“think”"].join(speakText("zh", false).sep))).toBe("再练习一下“three”、“think”的读法。");
        expect(speakText("vi", true).address).toBe("bạn");
        expect(speakText("vi", false).canned.WRONG_LANGUAGE[0]).toBe("Em trả lời lại bằng tiếng Anh nhé.");
    });
});
