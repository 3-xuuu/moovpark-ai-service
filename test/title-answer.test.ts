import { describe, expect, it } from "vitest";
import { titleAnswer } from "../src/evaluation/activity-generate.js";

const mcq = (right: string, wrong: string[]) => ({ options: [{ text: right, correct: true }, ...wrong.map((text) => ({ text, correct: false }))] });
const fill = (...answers: string[]) => ({ blanks: answers.map((a) => ({ answers: [a] })) });

describe("titleAnswer (soạn lại khoá Explorer 29/12: tiêu đề lộ đáp án)", () => {
    it("bắt tiêu đề nêu sẵn đáp án", () => {
        expect(titleAnswer("MCQ", "What is a library?", mcq("a library", ["a kitchen", "a park"]), "Identifying the correct definition of 'library'")).toBe("a library");
        expect(titleAnswer("MCQ", "Who is your uncle?", mcq("uncle", ["aunt", "cousin"]), "Definition of 'uncle' as dad's brother")).toBe("uncle");
        expect(titleAnswer("FILL_BLANK", "Superlatives: The Coldest Place", fill("the coldest"), "Writing facts using superlatives")).toBe("the coldest");
        expect(titleAnswer("ORDER", "Order the words: We walked along the beach", { items: ["We", "walked", "along", "the", "beach."].map((text) => ({ text })) }, "Arranging words to form: We walked along the beach.")).toBe("we walked along the beach");
    });
    it("bỏ qua tiêu đề so sánh, khung từ, chữ giáo viên ghi trong chủ đề bài điền", () => {
        expect(titleAnswer("FILL_BLANK", "Past Tense: Was or Were?", fill("was"), "Past tense of be")).toBeNull();
        expect(titleAnswer("MCQ", "Carrots: Much or Many?", mcq("many", ["much"]), "Quantifiers")).toBeNull();
        expect(titleAnswer("MCQ", "Feeling thirsty, hungry or tired", mcq("thirsty", ["hungry", "tired"]), "Feelings")).toBeNull();
        expect(titleAnswer("FILL_BLANK", "Sports Collocations: Play, Go, Do", fill("play", "go", "do"), "Sports collocations")).toBeNull();
        expect(titleAnswer("FILL_BLANK", "Past Simple: Went to the Park", fill("went"), "Complete the sentence with 'went'")).toBeNull();
        expect(titleAnswer("MCQ", "Số liền sau trong phạm vi 100", mcq("100", ["99", "10"]), "Các số")).toBeNull();
        expect(titleAnswer("FILL_BLANK", "Ser o estar", fill("ser"), "Verbos")).toBeNull();
        expect(titleAnswer("FILL_BLANK", "选择题：猫还是狗", fill("猫"), "动物")).toBeNull();
        expect(titleAnswer("MCQ", "Colours of fruit", mcq("yellow", ["blue", "red"]), "Colours")).toBeNull();
    });
});
