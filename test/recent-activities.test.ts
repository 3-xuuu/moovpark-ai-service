import { describe, expect, it } from "vitest";
import { recentActivities, rememberActivity } from "../src/evaluation/recent-activities.js";

describe("nhớ bài vừa sinh theo đề", () => {
    const item = (n: number) => ({ summary: `bài ${n}`, question: `câu ${n}`, answer: n });

    it("hết hạn sau 10 phút kể từ bài cuối, giữ 30 bài gần nhất (1 bài học tới 30 bài tập)", () => {
        for (let n = 1; n <= 32; n++) rememberActivity("đề", item(n), 1_000 + n);
        expect(recentActivities("đề", 2_000).map((x) => x.answer)).toEqual(Array.from({ length: 30 }, (_, i) => i + 3));
        expect(recentActivities("đề", 1_032 + 10 * 60_000)).toHaveLength(30);
        expect(recentActivities("đề", 1_033 + 10 * 60_000)).toEqual([]);
    });

    it("quá 500 đề thì bỏ đề lâu nhất", () => {
        for (let n = 0; n <= 500; n++) rememberActivity(`đề ${n}`, item(n), 5_000);
        expect(recentActivities("đề 0", 5_000)).toEqual([]);
        expect(recentActivities("đề 1", 5_000)).toHaveLength(1);
        expect(recentActivities("đề 500", 5_000)).toHaveLength(1);
    });
});
