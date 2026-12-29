import { describe, expect, it } from "vitest";
import { orderTarget } from "../src/evaluation/activity-generate.js";

describe("orderTarget", () => {
    it("lấy câu chủ đề bài sắp xếp nêu sẵn", () => {
        expect(orderTarget("Arranging words to form: It was very windy yesterday")).toBe("It was very windy yesterday");
        expect(orderTarget("Sentence structure: arranging words to form 'They found gold in the cave'")).toBe("They found gold in the cave");
        expect(orderTarget("Reordering words to fix: Two boys are playing football.")).toBe("Two boys are playing football.");
        expect(orderTarget("Reordering a sentence: When I was three, I couldn't read.")).toBe("When I was three, I couldn't read.");
        expect(orderTarget("Unscrambling sentences with adjectives: Dolphins are very clever.")).toBe("Dolphins are very clever.");
        expect(orderTarget("Sắp xếp các từ: Em đi học bằng xe đạp")).toBe("Em đi học bằng xe đạp");
        expect(orderTarget("Arranging words to form: Can you speak slowly, please?")).toBe("Can you speak slowly, please?");
    });
    it("bỏ qua chủ đề không nêu câu", () => {
        expect(orderTarget("Arranging steps of advice: Rest, drink water, see a doctor")).toBeNull();
        expect(orderTarget("Plural forms: one glass, two glasses")).toBeNull();
        expect(orderTarget("Correcting word order in 'How about...' suggestions")).toBeNull();
        expect(orderTarget("Combining sentences using 'with': A pirate + He has a wooden leg")).toBeNull();
        expect(orderTarget("Using words: There is / There are with plural nouns")).toBeNull();
        // review 29/12: "câu chuyện", "từ năm", xếp nhiều câu, tên bài viết hoa, danh sách chữ, hai câu
        for (const t of [
            "Sắp xếp các sự kiện trong câu chuyện: Sự tích Hồ Gươm",
            "Lịch sử Việt Nam từ năm 938: Chiến thắng Bạch Đằng",
            "Sắp xếp các số từ bé đến lớn: Các Số Có Hai Chữ Số",
            "Câu lệnh Python theo thứ tự: In Ra Màn Hình",
            "Sequencing sentences: The Life Cycle of a Butterfly",
            "Arranging sentences: Making A Cup Of Tea",
            "Words about daily routine: Get up, brush teeth, have breakfast",
            "Sắp xếp từ thành câu: Lan, đi, học, em",
            'Ordering words: "I can swim" and "She can dance"',
            "Sắp xếp từ bé đến lớn: Các số trong phạm vi 100",
            "Sắp xếp từ sớm đến muộn: Các hoạt động trong ngày của em",
            "Xếp từ cao đến thấp: Chiều cao các bạn trong lớp",
            "Word order: Adverbs of frequency go before the main verb",
            "Sentence structure: Subject comes before the verb",
            "Sentence building: Adjectives come before nouns",
            "Put the words in order: Adverbs go after the verb to be",
            "Computer words: The mouse is next to the keyboard",
            "Performing words: Sing a song together",
            "Information question: What is your name?",
        ]) expect(orderTarget(t), t).toBeNull();
        expect(orderTarget("Sequencing events in a short holiday story")).toBeNull();
    });
});
