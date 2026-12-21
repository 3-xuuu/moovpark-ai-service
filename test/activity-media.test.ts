import { describe, expect, it } from "vitest";
import { buildActivityMessages, toActivity, type ActivityGenerateRequestT } from "../src/evaluation/activity-generate.js";
import { mediaLabels, sourceWithImages } from "../src/evaluation/activity-media.js";
import { docLang } from "../src/evaluation/source-images.js";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const C = "33333333-3333-4333-8333-333333333333";
const media = [
    { mediaId: A, kind: "IMAGE", description: "Khối 'di chuyển 10 bước' màu xanh dương trong vùng lập trình.", source_ref: "img-1" },
    { mediaId: B, kind: "IMAGE", description: "Chú mèo đứng giữa sân khấu.", source_ref: "img-2" },
    { mediaId: C, kind: "AUDIO", description: "Tiếng mèo kêu", source_ref: null },
];
const base: ActivityGenerateRequestT = {
    requested_type: "CONTENT", lesson_kind: "STANDARD",
    subject: "Lập trình", level: null, learner_age: 9, instruction_language: "vi", content_language: "vi",
    topic: "Khối di chuyển", objective: null,
    source: { kind: "TEXT", text: "Bài 2. Di chuyển\n\n[ẢNH img-1]\n\nKhối di chuyển 10 bước đưa nhân vật đi tới.\n\n[ẢNH img-2]\n\n[ẢNH img-7]\n\nChú mèo là nhân vật có sẵn." },
    instructions: null, points: 10, section: null, available_media: media,
};
const of = (extra: Partial<ActivityGenerateRequestT>) => ({ ...base, ...extra });

describe("T7: gắn ảnh tài liệu vào bài", () => {
    it("chỉ ảnh IMAGE có mô tả/vị trí được đánh nhãn; dấu ảnh trong tài liệu đổi sang nhãn, ảnh lạ bị xoá", () => {
        const labels = mediaLabels(media);
        expect(labels.map((l) => [l.label, l.mediaId])).toEqual([["m1", A], ["m2", B]]);
        expect(sourceWithImages(base.source!.text, labels)).toBe("Bài 2. Di chuyển\n\n[IMAGE m1]\n\nKhối di chuyển 10 bước đưa nhân vật đi tới.\n\n[IMAGE m2]\n\nChú mèo là nhân vật có sẵn.");
        expect(mediaLabels([{ mediaId: A, kind: "image", description: " ", source_ref: null }])).toEqual([]);
    });

    it("model thấy nhãn + mô tả, không thấy mediaId; loại không có chỗ ảnh thì không gửi ảnh và xoá dấu", () => {
        const user = buildActivityMessages(base)[1]!.content as string;
        expect(user).toContain('"available_images":[{"id":"m1"');
        expect(user).toContain("[IMAGE m1]");
        expect(user).not.toContain(A);
        expect(user).toMatch(/attach every listed picture that clearly shows/);
        const fill = buildActivityMessages(of({ requested_type: "FILL_BLANK" }))[1]!.content as string;
        expect(fill).not.toContain("available_images");
        expect(fill).not.toMatch(/\[(IMAGE|ẢNH)/);
    });

    it("CONTENT: dòng [IMAGE m2] thành khối IMAGE đúng chỗ, nhãn bịa và dùng lần hai bị bỏ", () => {
        const a = toActivity(base, {
            title: "Khối di chuyển",
            blocks: ["## Khối di chuyển\n\nKhối di chuyển 10 bước đưa nhân vật đi tới.\n\n[IMAGE m1]\n\nEm thử bấm vào khối nhé.", "Chú mèo là nhân vật có sẵn.\n[IMAGE m9]\n[IMAGE m2]\n[IMAGE m1]"],
        });
        expect(a.content.blocks).toEqual([
            { type: "TEXT", markdown: "## Khối di chuyển\n\nKhối di chuyển 10 bước đưa nhân vật đi tới." },
            { type: "IMAGE", mediaId: A, alt: media[0]!.description },
            { type: "TEXT", markdown: "Em thử bấm vào khối nhé." },
            { type: "TEXT", markdown: "Chú mèo là nhân vật có sẵn." },
            { type: "IMAGE", mediaId: B, alt: media[1]!.description },
        ]);
    });

    it("MCQ: ảnh vào prompt; không có available_media thì dấu bị xoá, không có khối IMAGE", () => {
        const raw = {
            title: "Khối di chuyển", question: "Nhìn hình.\n\n[IMAGE m1]\n\nKhối này làm nhân vật làm gì?", multiple: false, explanation: "Khối di chuyển 10 bước đưa nhân vật đi tới.",
            options: [{ text: "Đi tới", correct: true }, { text: "Nói", correct: false }, { text: "Ẩn đi", correct: false }],
        };
        const a = toActivity(of({ requested_type: "MCQ" }), raw, () => 0);
        expect((a.content.prompt as { type: string }[]).map((b) => b.type)).toEqual(["TEXT", "IMAGE", "TEXT"]);
        const none = toActivity(of({ requested_type: "MCQ", available_media: [] }), raw, () => 0);
        expect(none.content.prompt).toEqual([{ type: "TEXT", markdown: "Nhìn hình.\n\nKhối này làm nhân vật làm gì?" }]);
    });

    it("FLASHCARD/MATCH: trường image/left_image → mediaId; nhãn lạ hay trùng → null", () => {
        const cards = toActivity(of({ requested_type: "FLASHCARD" }), {
            title: "Thẻ", cards: [{ front: "di chuyển", back: "đưa nhân vật đi tới", image: "m1" }, { front: "mèo", back: "nhân vật có sẵn", image: "m1" }, { front: "sân khấu", back: "nơi nhân vật diễn", image: "x" }],
        });
        expect((cards.content.cards as { imageMediaId: string | null }[]).map((c) => c.imageMediaId)).toEqual([A, null, null]);
        const pairs = toActivity(of({ requested_type: "MATCH" }), {
            title: "Nối", explanation: "Mỗi khối một việc.", pairs: [{ left: "di chuyển", right: "đi tới", left_image: "m1" }, { left: "nói", right: "hiện lời", left_image: "M2" }],
        });
        expect((pairs.content.pairs as { leftImageMediaId: string | null }[]).map((p) => p.leftImageMediaId)).toEqual([A, B]);
    });

    it("mô tả ảnh viết theo ngôn ngữ tài liệu: dấu [ẢNH img-k] không làm tài liệu tiếng Anh thành tiếng Việt", () => {
        expect(docLang("[ẢNH img-1]\n\nThe Moon orbits the Earth.\n\n[ẢNH img-2]\n\nWe see different phases of the Moon.")).toBe("en");
        expect(docLang("[ẢNH img-1]\n\nMặt Trăng quay quanh Trái Đất.")).toBe("vi");
    });

    it("tách ảnh làm quá 30 khối: bỏ ảnh, giữ chữ", () => {
        const blocks = Array.from({ length: 30 }, (_, i) => `Đoạn ${i + 1} nói về khối di chuyển.${i === 0 ? "\n\n[IMAGE m1]\n\nTiếp đoạn 1." : ""}`);
        const a = toActivity(base, { title: "Dài", blocks });
        expect((a.content.blocks as { type: string }[]).every((b) => b.type === "TEXT")).toBe(true);
        expect(a.content.blocks).toHaveLength(31 - 1);
    });
});
