import { describe, expect, it } from "vitest";
import { buildActivityMessages, contentProblem as contentProblemFor, toActivity, type ActivityGenerateRequestT } from "../src/evaluation/activity-generate.js";
import type { Activity } from "../src/evaluation/activity-generate.js";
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
/** Lỗi toActivity ném (lỗi mềm mang theo bài đã dựng để lượt cuối vẫn trả được). */
function thrown(fn: () => unknown): Error & { soft?: boolean; activity?: Activity } {
    try {
        fn();
    } catch (e) {
        return e as Error & { soft?: boolean; activity?: Activity };
    }
    throw new Error("expected toActivity to throw");
}

describe("T7: gắn ảnh tài liệu vào bài", () => {
    it("chỉ ảnh IMAGE có mô tả/vị trí được đánh nhãn; dấu ảnh trong tài liệu đổi sang nhãn, ảnh lạ bị xoá", () => {
        const labels = mediaLabels(media);
        expect(labels.map((l) => [l.label, l.mediaId])).toEqual([["m1", A], ["m2", B]]);
        expect(sourceWithImages(base.source!.text, labels)).toBe("Bài 2. Di chuyển\n\n[IMAGE m1]\n\nKhối di chuyển 10 bước đưa nhân vật đi tới.\n\n[IMAGE m2]\n\nChú mèo là nhân vật có sẵn.");
        expect(mediaLabels([{ mediaId: A, kind: "image", description: " ", source_ref: null }])).toEqual([]);
    });

    it("model thấy nhãn + mô tả, không thấy mediaId; dạng có ảnh chung (issue 25) được dặn ghi \"image\" ở gốc JSON", () => {
        const user = buildActivityMessages(base)[1]!.content as string;
        expect(user).toContain('"available_images":[{"id":"m1"');
        expect(user).toContain("[IMAGE m1]");
        expect(user).not.toContain(A);
        expect(user).toMatch(/attach every listed picture that clearly shows/);
        const fill = buildActivityMessages(of({ requested_type: "FILL_BLANK" }))[1]!.content as string;
        expect(fill).toContain('"available_images":[{"id":"m1"');
        expect(fill).toMatch(/"image": "m1" at the top level of the JSON/);
    });

    it("CONTENT: dòng [IMAGE m2] thành khối IMAGE đúng chỗ; nhãn bịa / dùng lần hai → lỗi mềm (làm lại), bài lượt cuối bỏ dấu đó", () => {
        const e = thrown(() => toActivity(base, {
            title: "Khối di chuyển",
            blocks: ["## Khối di chuyển\n\nKhối di chuyển 10 bước đưa nhân vật đi tới.\n\n[IMAGE m1]\n\nEm thử bấm vào khối nhé.", "Chú mèo là nhân vật có sẵn.\n[IMAGE m9]\n[IMAGE m2]\n[IMAGE m1]"],
        }));
        expect([e.soft, e.message]).toEqual([true, expect.stringMatching(/\[IMAGE m9\]" is not in available_images/)]);
        expect(e.activity!.content.blocks).toEqual([
            { type: "TEXT", markdown: "## Khối di chuyển\n\nKhối di chuyển 10 bước đưa nhân vật đi tới." },
            { type: "IMAGE", mediaId: A, alt: media[0]!.description },
            { type: "TEXT", markdown: "Em thử bấm vào khối nhé." },
            { type: "TEXT", markdown: "Chú mèo là nhân vật có sẵn." },
            { type: "IMAGE", mediaId: B, alt: media[1]!.description },
        ]);
    });

    it("MCQ: ảnh vào prompt; không có available_media mà đề trỏ hình → lỗi mềm, dấu vẫn bị xoá", () => {
        const raw = {
            title: "Khối di chuyển", question: "Nhìn hình.\n\n[IMAGE m1]\n\nKhối này làm nhân vật làm gì?", multiple: false, explanation: "Khối di chuyển 10 bước đưa nhân vật đi tới.",
            options: [{ text: "Đi tới", correct: true }, { text: "Nói", correct: false }, { text: "Ẩn đi", correct: false }],
        };
        const a = toActivity(of({ requested_type: "MCQ" }), raw, () => 0);
        expect((a.content.prompt as { type: string }[]).map((b) => b.type)).toEqual(["TEXT", "IMAGE", "TEXT"]);
        const none = thrown(() => toActivity(of({ requested_type: "MCQ", available_media: [] }), raw, () => 0));
        expect([none.soft, none.message]).toEqual([true, expect.stringMatching(/no pictures for this activity/)]);
        expect(none.activity!.content.prompt).toEqual([{ type: "TEXT", markdown: "Nhìn hình.\n\nKhối này làm nhân vật làm gì?" }]);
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

    it("MATCH hai cặp trùng vế phải (Stage 1 24/12 bài 13.4): bài dự phòng bỏ cặp sau, ảnh vẫn đúng cặp; còn 1 cặp thì vẫn báo lỗi", () => {
        const match = (pairs: object[]) => toActivity(of({ requested_type: "MATCH" }), { title: "Nối", explanation: "Mỗi khối một việc.", pairs });
        // Bỏ cặp trùng = lỗi mềm kèm bài đã bỏ cặp (bài dự phòng khi lượt làm lại hỏng).
        const repaired = (pairs: object[]) => {
            try {
                match(pairs);
            } catch (error) {
                const e = error as { soft?: boolean; activity?: { content: Record<string, unknown> } };
                if (e.soft && e.activity) return e.activity;
                throw error;
            }
            throw new Error("expected a soft error carrying the repaired activity");
        };
        const a = repaired([{ left: "di chuyển", right: "đi tới", left_image: "m1" }, { left: "bước", right: "Đi tới" }, { left: "nói", right: "hiện lời", left_image: "M2" }]);
        expect((a.content.pairs as { id: string; left: string; leftImageMediaId: string | null }[]).map((p) => [p.id, p.left, p.leftImageMediaId])).toEqual([["p1", "di chuyển", A], ["p2", "nói", B]]);
        const two = () => match([{ left: "di chuyển", right: "đi tới" }, { left: "bước", right: "đi tới" }]);
        expect(two).toThrow(/pairs right must not repeat/);
        expect(two).toThrow(expect.not.objectContaining({ soft: true }));
    });

    it("mô tả ảnh viết theo ngôn ngữ tài liệu: dấu [ẢNH img-k] không làm tài liệu tiếng Anh thành tiếng Việt", () => {
        expect(docLang("[ẢNH img-1]\n\nThe Moon orbits the Earth.\n\n[ẢNH img-2]\n\nWe see different phases of the Moon.")).toBe("en");
        expect(docLang("[ẢNH img-1]\n\nMặt Trăng quay quanh Trái Đất.")).toBe("vi");
        expect(docLang("[TRANG 2 LỖI]\n[KHÔNG RÕ: ảnh quá mờ]\n[TRANG TRỐNG]\nThe Moon orbits the Earth and we see its phases.")).toBe("en");
    });

    it("tách ảnh làm quá 30 khối: lỗi mềm; lượt cuối bỏ ảnh thừa từ cuối, nối lại hai đoạn chữ", () => {
        const blocks = Array.from({ length: 30 }, (_, i) => `Đoạn ${i + 1} nói về khối di chuyển.${i === 0 ? "\n\n[IMAGE m1]\n\nTiếp đoạn 1." : ""}`);
        const e = thrown(() => toActivity(base, { title: "Dài", blocks }));
        expect([e.soft, e.message]).toEqual([true, expect.stringMatching(/32 blocks, more than 30/)]);
        const out = e.activity!.content.blocks as { type: string; markdown: string }[];
        expect(out).toHaveLength(30);
        expect(out.every((b) => b.type === "TEXT")).toBe(true);
        expect(out[0]!.markdown).toBe("Đoạn 1 nói về khối di chuyển.\n\nTiếp đoạn 1.");
    });

    it("dấu ảnh không bao giờ tới học sinh: lựa chọn, thẻ, cặp, biến thể ![IMAGE], [IMAGE: m2], [IMAGE m3, m4]", () => {
        const mcq = {
            title: "Khối [IMAGE m2]", question: "Nhìn hình.\n\n![IMAGE m1]\n\nKhối này làm gì?", multiple: false, explanation: "Khối  đi tới.",
            options: [{ text: "Đi tới [IMAGE m2]", correct: true }, { text: "Nói", correct: false }, { text: "Ẩn đi", correct: false }],
        };
        const e = thrown(() => toActivity(of({ requested_type: "MCQ" }), mcq, () => 0));
        expect([e.soft, e.message]).toEqual([true, expect.stringMatching(/outside the question/)]);
        const a = e.activity!;
        expect(a.title).toBe("Khối");
        expect((a.content.prompt as { type: string }[]).map((b) => b.type)).toEqual(["TEXT", "IMAGE", "TEXT"]);
        expect(JSON.stringify(a)).not.toMatch(/\[\s*(IMAGE|ẢNH)/);

        const colon = toActivity(of({ requested_type: "MCQ" }), { ...mcq, title: "Khối", question: "Nhìn hình.\n\n[IMAGE: m2]\n\nĐây là ai?", options: mcq.options.map((o) => ({ ...o, text: o.text.replace(" [IMAGE m2]", "") })) }, () => 0);
        expect((colon.content.prompt as { mediaId?: string }[])[1]!.mediaId).toBe(B);

        const pair = thrown(() => toActivity(base, { title: "Hai hình", blocks: ["Hai hình:\n[IMAGE m1, m2]\nHết."] }));
        expect(pair.message).toMatch(/on a line of its own/);
        expect(pair.activity!.content.blocks).toEqual([{ type: "TEXT", markdown: "Hai hình:\n\nHết." }]);

        const card = thrown(() => toActivity(of({ requested_type: "FLASHCARD" }), { title: "Thẻ", cards: [{ front: "di chuyển [IMAGE m1]", back: "đi tới", image: "[IMAGE m1]" }, { front: "mèo", back: "nhân vật", image: "IMAGE m2" }] }));
        expect(card.message).toMatch(/only in the "image" field/);
        expect(card.activity!.content.cards).toMatchObject([{ front: "di chuyển", imageMediaId: A }, { front: "mèo", imageMediaId: B }]);
    });

    it("đề chỉ có dấu ảnh, không chữ → lỗi cứng (bài không dùng được)", () => {
        const e = thrown(() => toActivity(of({ requested_type: "MCQ", available_media: [] }), { title: "Hình", question: "[IMAGE m1]", multiple: false, explanation: "x", options: [{ text: "A", correct: true }, { text: "B", correct: false }] }, () => 0));
        expect(e.soft).toBeFalsy();
        expect(e.message).toMatch(/only a picture mark/);
    });

    it("nhãn: ảnh của đoạn bài xếp trước theo thứ tự chữ, ≤ 40 nhãn, mediaId phải là UUID, source_ref chỉ nhận img-k", () => {
        const id = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
        const many = Array.from({ length: 60 }, (_, i) => ({ mediaId: id(i), kind: "IMAGE", description: `Ảnh ${i}`, source_ref: `img-${i}` }));
        const labels = mediaLabels(many, "Đoạn [ẢNH img-55] rồi [ẢNH img-50].");
        expect(labels).toHaveLength(40);
        expect(labels.slice(0, 3).map((l) => [l.label, l.sourceRef])).toEqual([["m1", "img-55"], ["m2", "img-50"], ["m3", "img-0"]]);
        expect(labels[11]!.label).toBe("m12");
        expect(mediaLabels([{ mediaId: "not-a-uuid", kind: "IMAGE", description: "x" }, { mediaId: A, kind: "IMAGE", description: null, source_ref: "a".repeat(64) }])).toEqual([]);
        const long = toActivity(of({ requested_type: "MCQ", available_media: [{ mediaId: A, kind: "IMAGE", description: "x".repeat(300) }] }), { title: "Nhân vật trên sân khấu", question: "Nhìn hình.\n[IMAGE m1]\nĐây là nhân vật nào?", multiple: false, explanation: "Đây là chú mèo có sẵn.", options: [{ text: "Chú mèo", correct: true }, { text: "Chú chó", correct: false }] }, () => 0);
        expect((long.content.prompt as { alt?: string }[])[1]!.alt).toHaveLength(200);
    });

    it("mô tả ảnh gửi model đã che SĐT/email; luật PASSAGE nói đúng ô passage", () => {
        const user = buildActivityMessages(of({ available_media: [{ mediaId: A, kind: "IMAGE", description: "Giấy khen, liên hệ 0912345678 hoặc co.lan@truong.vn", source_ref: "img-1" }] }))[1]!.content as string;
        expect(user).not.toContain("0912345678");
        expect(user).not.toContain("co.lan@truong.vn");
        expect(buildActivityMessages(of({ requested_type: "PASSAGE" }))[1]!.content as string).toMatch(/\[IMAGE m1\]" in the passage/);
    });

    it("issue 25: ảnh chung đầu prompt (FILL_BLANK), ảnh lựa chọn MCQ sau khi xáo, mục ORDER", () => {
        const fill = toActivity(of({ requested_type: "FILL_BLANK" }), { title: "Nhân vật trên sân khấu", text: "Chú {{1}} đứng giữa sân khấu.", blanks: [{ answers: ["mèo"] }], explanation: "Chú mèo là nhân vật có sẵn.", image: "m2" });
        expect(fill.content.prompt).toEqual([{ type: "IMAGE", mediaId: B, alt: media[1]!.description }]);
        expect(toActivity(of({ requested_type: "FILL_BLANK" }), { title: "Nhân vật trên sân khấu", text: "Chú {{1}} đứng giữa sân khấu.", blanks: [{ answers: ["mèo"] }], explanation: "Chú mèo là nhân vật có sẵn." }).content.prompt).toBeUndefined();
        const mcq = toActivity(of({ requested_type: "MCQ" }), {
            title: "Nhân vật", question: "Nhân vật nào có sẵn trên sân khấu?", multiple: false, explanation: "Chú mèo là nhân vật có sẵn.",
            options: [{ text: "Mèo", correct: true, image: "m2" }, { text: "Chó", correct: false }, { text: "Khối", correct: false, image: "m1" }],
        }, () => 0.99);
        const opts = mcq.content.options as { text: string; imageMediaId?: string }[];
        expect(opts.find((o) => o.text === "Mèo")!.imageMediaId).toBe(B);
        expect(opts.find((o) => o.text === "Khối")!.imageMediaId).toBe(A);
        expect("imageMediaId" in opts.find((o) => o.text === "Chó")!).toBe(false);
        const order = toActivity(of({ requested_type: "ORDER", subject: "Tin học" }), {
            title: "Thứ tự", items: [{ text: "Kéo khối di chuyển vào vùng lập trình", image: "m1" }, { text: "Bấm vào chú mèo" }, { text: "Xem chú mèo đi tới" }], explanation: "Kéo khối trước, bấm mèo rồi xem mèo đi.",
        });
        expect((order.content.items as { imageMediaId?: string }[])[0]!.imageMediaId).toBe(A);
    });

    it("chủ đề đòi hình mà tài liệu có ảnh, bài không gắn ảnh nào → lỗi mềm; gắn rồi, không có ảnh hay chủ đề thường thì qua", () => {
        const en = (topic: string, media = true) => of({ requested_type: "FLASHCARD", subject: "English", content_language: "en", instruction_language: "en", topic, source: null, available_media: media ? [{ mediaId: B, kind: "IMAGE", description: "A cartoon green crocodile.", source_ref: "img-2" }] : [] });
        const cards = { title: "Animals", cards: [{ front: "crocodile", back: "a big green animal with many teeth" }, { front: "frog", back: "a small green animal that jumps" }, { front: "duck", back: "a bird that swims and says quack" }] };
        const e = thrown(() => toActivity(en("Words and pictures: animals"), cards));
        expect([e.soft, e.message]).toEqual([true, expect.stringMatching(/topic asks for pictures/)]);
        expect(() => toActivity(en("Words and pictures: animals"), { ...cards, cards: [{ ...cards.cards[0], image: "m1" }, ...cards.cards.slice(1)] })).not.toThrow();
        expect(() => toActivity(en("Words and pictures: animals", false), cards)).not.toThrow();
        expect(() => toActivity(en("Animals"), cards)).not.toThrow();
        // "tranh luận", "ảnh hưởng", "hình ảnh" (hình tượng trong bài văn) không phải hình; giáo viên dặn không dùng hình thì thôi.
        for (const topic of ["Tranh luận: ảnh hưởng của mạng xã hội", "Hình ảnh người lính trong bài thơ Đồng chí", "Animals, no pictures", "Con vật (không dùng tranh)"])
            expect(() => toActivity(en(topic), cards)).not.toThrow();
        // Lời dặn giáo viên cũng tính; lượt làm lại không xét (review 02/01).
        expect(thrown(() => toActivity({ ...en("Animals"), instructions: "Nhìn tranh và viết tên con vật" }, cards)).message).toMatch(/topic asks for pictures/);
        expect(() => toActivity(en("Words and pictures: animals"), cards, Math.random, false)).not.toThrow();
    });

    it("issue 25: chữ bảo nhìn hình mà bài không có ảnh → lỗi mềm ở mọi dạng; có \"image\" thì qua", () => {
        const look = { title: "Beach fun", question: "Look at the family on the beach. What are they doing?", multiple: false, explanation: "They are swimming.", options: [{ text: "Swimming", correct: true }, { text: "Cooking", correct: false }, { text: "Reading", correct: false }] };
        const en = (t: string) => of({ requested_type: t, subject: "English", content_language: "en", instruction_language: "en", topic: "At the beach", source: null, available_media: [{ mediaId: B, kind: "IMAGE", description: "A family playing on a sunny beach.", source_ref: "img-2" }] });
        const e = thrown(() => toActivity({ ...en("MCQ"), available_media: [] }, look, () => 0));
        expect([e.soft, e.message]).toEqual([true, expect.stringMatching(/no picture comes with it/)]);
        // Ảnh ở lựa chọn: "Look at the pictures" có hình (review 30/12).
        const optionPics = { ...look, question: "Look at the pictures. Which one is a family on the beach?", options: [{ text: "This one", correct: true, image: "m1" }, { text: "That one", correct: false }, { text: "The other one", correct: false }] };
        expect(() => toActivity(en("MCQ"), optionPics, () => 0)).not.toThrow();
        // Câu luyện "Look at the boys. They …" ở bài điền: phần sau đủ để điền, không cần hình.
        expect(() => toActivity({ ...en("FILL_BLANK"), available_media: [], topic: "Present continuous" }, { title: "What are they doing?", text: "Look at the boys. They {{1}} (play) football now.", blanks: [{ answers: ["are playing"] }], explanation: "Now → present continuous: are playing." })).not.toThrow();
        expect(() => toActivity(en("MCQ"), { ...look, question: "Look at the family on the beach. What are they doing?\n\n[IMAGE m1]" }, () => 0)).not.toThrow();
        // ORDER không có lời dặn riêng: chỉ tên bài là lời dặn, mục là nội dung em sắp xếp.
        const raw = { title: "Look at the family on the beach", items: ["the children swim", "they eat lunch", "they go home"], explanation: "First swim, then lunch, then home." };
        const o = thrown(() => toActivity({ ...en("ORDER"), available_media: [] }, raw));
        expect([o.soft, o.message]).toEqual([true, expect.stringMatching(/no picture comes with this activity.*Look at the family/)]);
        const pictured = toActivity(en("ORDER"), { ...raw, image: "m1" });
        expect((pictured.content.prompt as { type: string }[])[0]!.type).toBe("IMAGE");
        // Review 30/12: các bước kiểm sau chép content sang object mới; bản chép vẫn được coi là có ảnh.
        expect(contentProblemFor(en("ORDER"), "ORDER", raw.title, { ...pictured.content })).toBeNull();
        // Báo nhầm review bắt: mục ORDER, chữ "board/cards/sequence", lời nhân vật.
        for (const items of [["Look at the family on the beach", "find the children", "say what they do"], ["Look at the underlined word", "read it aloud", "write it down"]])
            expect(() => toActivity({ ...en("ORDER"), available_media: [] }, { ...raw, title: "Beach day", items })).not.toThrow();
        for (const title of ["Look at the board", "Look at the cards", "Look at the sequence", "Mum said: Look at the sea"])
            expect(() => toActivity({ ...en("ORDER"), available_media: [] }, { ...raw, title, items: ["the children swim", "they eat lunch", "they go home"] })).not.toThrow();
    });
});
