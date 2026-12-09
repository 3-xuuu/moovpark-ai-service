import { describe, expect, it } from "vitest";
import { recentActivities, rememberActivity } from "../src/evaluation/recent-activities.js";

describe("nhớ bài vừa sinh theo đề", () => {
    const item = (n: number) => ({ summary: `bài ${n}`, question: `câu ${n}`, answer: n });

    it("hết hạn sau 10 phút kể từ bài cuối, giữ 10 bài gần nhất", () => {
        for (let n = 1; n <= 12; n++) rememberActivity("đề", item(n), 1_000 + n);
        expect(recentActivities("đề", 2_000).map((x) => x.summary)).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((n) => `bài ${n}`));
        expect(recentActivities("đề", 1_012 + 10 * 60_000)).toHaveLength(10);
        expect(recentActivities("đề", 1_013 + 10 * 60_000)).toEqual([]);
    });

    it("quá 500 đề thì bỏ đề lâu nhất", () => {
        for (let n = 0; n <= 500; n++) rememberActivity(`đề ${n}`, item(n), 5_000);
        expect(recentActivities("đề 0", 5_000)).toEqual([]);
        expect(recentActivities("đề 1", 5_000)).toHaveLength(1);
        expect(recentActivities("đề 500", 5_000)).toHaveLength(1);
    });
});
