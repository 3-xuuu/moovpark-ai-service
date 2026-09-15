import { describe, expect, it } from "vitest";
import { detectLang } from "../src/prompt/lang-detect.js";

describe("detectLang", () => {
    it.each([
        ["hi", "vi", "en"],
        ["hello", "vi", "en"],
        ["What programs does the center offer?", "vi", "en"],
        ["Let me know what the tuition fees are like.", "vi", "en"],
        ["Học phí bao nhiêu?", "en", "vi"],
        ["hoc phi bao nhieu", "en", "vi"],
        ["con tui hôm nay có học không", "en", "vi"],
        ["ค่าเรียนเท่าไหร่", "vi", "th"],
        ["学费多少", "vi", "zh"],
        ["berapa biaya kelas", "vi", "id"],
        ["berapa yuran kelas", "ms", "ms"],
        ["ok", "vi", "vi"],
        ["?", "en", "en"],
        ["0963021555", "vi", "vi"],
    ])("%s (fallback %s) → %s", (text, fallback, want) => {
        expect(detectLang(text, fallback)).toBe(want);
    });
});
