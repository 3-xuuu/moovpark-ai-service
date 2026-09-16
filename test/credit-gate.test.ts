import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { startFakeBe } from "./fake-be.js";

// KHÔNG import tĩnh bất kỳ module nào dưới src/: config.ts đọc env MỘT LẦN lúc
// import, nên import ở đây sẽ chốt BE_BASE_URL trước khi beforeAll kịp set →
// mọi lượt chat fetch vào cổng cũ và rơi hết vào nhánh be_unavailable.

/**
 * Gate trần AI theo credit — chặn thật, không chỉ ghi sổ.
 *
 * Trước đây BE hardcode `aiMonthlyTurns=-1` nên gate này CHƯA BAO GIỜ chạy trên
 * production. Test ở đây vừa khoá hành vi chặn, vừa khoá cửa sổ deploy lệch giữa
 * ai-service và BE — chỗ mà chọn sai giá trị mặc định sẽ hoặc tắt Moov AI của toàn
 * bộ tenant, hoặc mở toang miễn phí, và cả hai đều im lặng.
 */

type Frame = { id?: string; type: string; data?: Record<string, unknown> };

let be: Awaited<ReturnType<typeof startFakeBe>>;
let app: Awaited<ReturnType<typeof import("../src/app.js").buildApp>>;
let wsUrl = "";

const PARTNER = 12;

beforeAll(async () => {
    be = await startFakeBe();
    process.env.BE_BASE_URL = be.url;
    const { buildApp } = await import("../src/app.js");
    app = await buildApp();
    await app.listen({ port: 0, host: "127.0.0.1" });
    const addr = app.server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    wsUrl = `ws://127.0.0.1:${port}/api/chat/ws`;
});

afterAll(async () => {
    await app?.close();
    await be?.close();
    const { sql } = await import("../src/db/client.js");
    await sql.end();
});

beforeEach(async () => {
    for (const k of Object.keys(be.profilePatch)) delete be.profilePatch[k];
    // Profile được cache (config.chat.profileCacheMs) → không xoá thì profilePatch
    // của ca sau không có tác dụng và test sẽ xanh/đỏ theo thứ tự chạy.
    const { beClient } = await import("../src/context/be-client.js");
    beClient.invalidate(PARTNER);
});

function connect(): Promise<{ ws: WebSocket; next: (p: (f: Frame) => boolean, ms?: number) => Promise<Frame> }> {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(wsUrl);
        const frames: Frame[] = [];
        const waiters: { pred: (f: Frame) => boolean; res: (f: Frame) => void }[] = [];
        ws.on("message", (raw) => {
            const f = JSON.parse(raw.toString()) as Frame;
            frames.push(f);
            for (let i = waiters.length - 1; i >= 0; i--) {
                if (waiters[i]!.pred(f)) waiters.splice(i, 1)[0]!.res(f);
            }
        });
        ws.on("error", reject);
        const next = (pred: (f: Frame) => boolean, ms = 8000) =>
            new Promise<Frame>((res, rej) => {
                const hit = frames.find(pred);
                if (hit) return res(hit);
                const t = setTimeout(() => rej(new Error("timeout waiting frame")), ms);
                waiters.push({ pred, res: (f) => { clearTimeout(t); res(f); } });
            });
        ws.once("open", () => resolve({ ws, next }));
    });
}

const gen = (id: string, chatId: string) =>
    JSON.stringify({
        id, type: "request", event: "chat.generate",
        data: { partner_id: PARTNER, customer_id: 555000111, chat_id: chatId, language: "vi", message: "Học phí bao nhiêu?" },
    });

/** Chạy 1 lượt, trả về terminal frame + resource đầu tiên (nếu có) + nội dung stream/final. */
async function turn(id: string, chatId: string) {
    const c = await connect();
    await c.next((f) => f.type === "ack");
    c.ws.send(gen(id, chatId));
    const terminal = await c.next((f) => (f.type === "done" || f.type === "stop") && f.id === id);
    const chunk = await c.next((f) => f.type === "chunk" && f.id === id, 50).catch(() => null);
    const handoff = await c.next(
        (f) => f.type === "resource" && (f.data as { type?: string } | undefined)?.type === "handoff",
        50,
    ).catch(() => null);
    c.ws.close();
    return { text: String(terminal.data?.final_content ?? chunk?.data?.token ?? ""), handoff, terminal };
}

describe("gate chặn thật qua WS", () => {
    it("còn credit → trả lời bình thường", async () => {
        be.profilePatch.aiMonthlyCredits = 1000;
        const { text, handoff } = await turn("g-ok", "moov-12-gate-ok");
        expect(text).toContain("mock");
        expect(handoff).toBeNull();
    });

    it("hết credit → câu chuẩn + handoff{quota}, KHÔNG gọi LLM", async () => {
        // 0 credit: đã tiêu (0) >= trần (0) ngay từ lượt đầu.
        be.profilePatch.aiMonthlyCredits = 0;
        const { text, handoff, terminal } = await turn("g-out", "moov-12-gate-out");

        expect(handoff).not.toBeNull();
        expect((handoff!.data as { reason?: string }).reason).toBe("insufficient_credits");
        expect(terminal.type).toBe("stop");
        expect(terminal.data?.stop_reason).toBe("insufficient_credits");
        // Khách cuối là PHỤ HUYNH — không được thấy lỗi kỹ thuật hay thông báo rỗng.
        expect(text).not.toContain("mock");
        expect(text.length).toBeGreaterThan(10);
    });

    it("credit -1 → không giới hạn, không chặn", async () => {
        be.profilePatch.aiMonthlyCredits = -1;
        const { text, handoff } = await turn("g-unl", "moov-12-gate-unl");
        expect(text).toContain("mock");
        expect(handoff).toBeNull();
    });

    it("BE cũ (chỉ có aiMonthlyTurns=0) vẫn chặn được — fallback không phải lỗ hổng", async () => {
        be.profilePatch.aiMonthlyTurns = 0;
        const { handoff, terminal } = await turn("g-old", "moov-12-gate-old");
        expect((handoff?.data as { reason?: string } | undefined)?.reason).toBe("insufficient_credits");
        expect(terminal.data?.stop_reason).toBe("insufficient_credits");
    });
});
