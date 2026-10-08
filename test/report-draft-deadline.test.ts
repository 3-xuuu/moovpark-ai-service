import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { startFakeBe, type FakeBe } from "./fake-be.js";

/**
 * Nháp báo cáo quá hạn → KHÔNG tính credit (review 2026-09-25 P1-9).
 * BE chờ 45s; trước đây ai-service có thể chạy 2×20s (+fallback; Anthropic 2×60s) rồi vẫn settle 4 credit
 * dù BE đã báo lỗi cho giáo viên. Env đặt trước import config để hạn ngắn, test nhanh.
 */
process.env.REPORT_DRAFT_DEADLINE_MS = "300";

const llm = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../src/llm/gateway.js", async (orig) => {
    const real = (await orig()) as Record<string, unknown>;
    return {
        ...real,
        // LLM "treo": chỉ trả lời khi bị hủy (throw như SDK thật).
        streamChat: (p: { signal?: AbortSignal }) => {
            llm.calls++;
            return new Promise((_res, rej) => {
                const fail = () => rej(Object.assign(new Error("Request was aborted."), { name: "AbortError" }));
                if (p.signal?.aborted) return fail();
                p.signal?.addEventListener("abort", fail);
            });
        },
    };
});

let be: FakeBe;
let app: Awaited<ReturnType<typeof import("../src/app.js").buildApp>>;
let base = "";

beforeAll(async () => {
    be = await startFakeBe();
    process.env.BE_BASE_URL = be.url;
    be.profilePatch.aiMonthlyCredits = 1000;
    const { buildApp } = await import("../src/app.js");
    app = await buildApp();
    await app.listen({ port: 0, host: "127.0.0.1" });
    const addr = app.server.address();
    base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
});
afterAll(async () => {
    await app?.close();
    await be?.close();
    const { sql } = await import("../src/db/client.js");
    await sql.end();
});

const body = {
    root_id: 12,
    partner_id: 12,
    lang: "vi",
    student: { placeholder: "{{child}}", age: 6, gender: "M" },
    course: { title: "STEM Junior", level: "K1", term: "HK1" },
    criteria: [{ section: "Kỹ năng", label: "Tập trung", type: "SCORE", value: "8", max: 10 }],
    section_scores: [{ section: "Kỹ năng", score: 8 }],
};

describe("P1-9 — nháp báo cáo quá hạn", () => {
    it("hủy LLM, trả lỗi, nhả chỗ giữ, không ghi credit", async () => {
        const repo = await import("../src/repo/chats.js");
        const month = `${new Date().toISOString().slice(0, 7)}-01`;
        const t0 = Date.now();
        const res = await fetch(`${base}/api/evaluation/report-draft`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-AI-Service-Key": process.env.AI_SERVICE_KEY ?? "" },
            body: JSON.stringify(body),
        });
        expect(res.status).toBe(502);
        expect(Date.now() - t0).toBeLessThan(5000);
        expect(llm.calls).toBe(1); // không thử lần 2 sau khi đã quá hạn
        expect(await repo.monthlyCredits(12, month)).toBe(0);
        expect(await repo.heldCredits(12, month)).toBe(0);
    });
});
