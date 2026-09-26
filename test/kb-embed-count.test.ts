import { describe, expect, it, vi } from "vitest";

/**
 * Race `lastEmbeddedCount` (review 2026-09-25 P1-2): số chunk phải embed của 1 lần index từng đi qua
 * biến module dùng chung với `searchDocs` của mọi lượt chat. Chat chen vào lúc index đang chờ embed →
 * số bị ghi đè 0/1 → tính 0–1 credit + trần chunk/tháng không bao giờ đầy.
 *
 * DB + embed giả (máy dev không có pgvector nên bảng emb_cache không tồn tại): chỉ cần mô phỏng thứ
 * tự await giống thật — index chờ embed lâu, search chen vào giữa.
 */
const fake = vi.hoisted(() => ({
    cached: new Set<string>(),
}));
vi.mock("../src/db/client.js", () => ({
    db: {
        select: () => ({ from: () => ({ where: async () => [...fake.cached].map((sha256) => ({ sha256, embedding: [1] })) }) }),
        insert: () => ({ values: () => ({ onConflictDoNothing: async () => {} }) }),
    },
    sql: Object.assign(async () => [], { end: async () => {} }),
}));
vi.mock("../src/llm/gateway.js", () => ({
    embed: async (texts: string[]) => {
        await new Promise((r) => setTimeout(r, texts.length > 1 ? 40 : 1));
        return texts.map(() => [0]);
    },
}));

const { embedCachedCounted, embedCached } = await import("../src/kb/index.js");

describe("embedCachedCounted — số chunk embed không bị lượt chat song song ghi đè", () => {
    it("index 60 chunk + search chen giữa → vẫn báo 60 chunk đã embed", async () => {
        const indexing = embedCachedCounted(Array.from({ length: 60 }, (_, i) => `chunk ${i}`));
        await new Promise((r) => setTimeout(r, 5)); // index đang chờ batch embed đầu tiên
        await embedCached(["câu hỏi của khách"]);
        await embedCached(["câu hỏi khác"]);
        const r = await indexing;
        expect(r.embedded).toBe(60);
        expect(r.vectors).toHaveLength(60);
    });
});
