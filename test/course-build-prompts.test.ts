import { describe, expect, it } from "vitest";
import { coursePrompt } from "../src/course-build/prompts.js";

describe("course prompt packs", () => {
    it("composes common, programming subject and ScratchJr tool prompts", () => {
        const result = coursePrompt("programming", "SCRATCHJR");
        expect(result.prompt).toContain("## ScratchJr tool");
        expect(result.prompt).toContain("`forward` moves right");
        expect(result.version.split("+")).toHaveLength(3);
    });
    it("loads the App Inventor tool-specific prompt", () => {
        const result = coursePrompt("programming", "APPINVENTOR");
        expect(result.version).toContain("course-programming-appinventor-v1");
        expect(result.prompt).toContain("browser-based App Inventor clone");
        expect(result.prompt).toContain("never a Scratch `blocks` DSL image");
    });
});

describe("withoutRawIds (review 18/12)", async () => {
    const { withoutRawIds } = await import("../src/course-build/tools.js");
    it("bỏ mã khối thô trong ngoặc sau tên bài, giữ ngoặc thường", () => {
        expect(withoutRawIds("Đi sang phải (forward)", "SCRATCHJR")).toBe("Đi sang phải");
        expect(withoutRawIds("Hiện ra và ẩn đi (show/hide)", "SCRATCHJR")).toBe("Hiện ra và ẩn đi");
        expect(withoutRawIds("Di chuyển (motion_movesteps)", "SCRATCH3")).toBe("Di chuyển");
        expect(withoutRawIds("Mèo đi dạo (phần 1)", "SCRATCHJR")).toBe("Mèo đi dạo (phần 1)");
        expect(withoutRawIds("Bé nói (say) xin chào", "SCRATCHJR")).toBe("Bé nói xin chào");
    });
});
