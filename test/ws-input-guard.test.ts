import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { startFakeBe, type FakeBe } from "./fake-be.js";

/**
 * Chặn lạm dụng widget public TRƯỚC khi giữ credit — review 2026-09-25 P1-4.
 * Env đặt trước khi import config (import động bên dưới) để trần nhỏ, test được.
 */
process.env.WS_MSG_PER_DAY_PER_IP_TENANT = "5";

let be: FakeBe;
let app: Awaited<ReturnType<typeof import("../src/app.js").buildApp>>;
let wsUrl = "";
let ws: typeof import("../src/ws/chat-ws.js");

beforeAll(async () => {
    be = await startFakeBe();
    process.env.BE_BASE_URL = be.url;
    be.profilePatch.aiMonthlyCredits = 1000;
    ws = await import("../src/ws/chat-ws.js");
    const { buildApp } = await import("../src/app.js");
    app = await buildApp();
    await app.listen({ port: 0, host: "127.0.0.1" });
    const addr = app.server.address();
    wsUrl = `ws://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/api/chat/ws`;
});
afterAll(async () => {
    await app?.close();
    await be?.close();
    const { sql } = await import("../src/db/client.js");
    await sql.end();
});

type Frame = { id?: string; type: string; data?: Record<string, unknown> };
function send(data: Record<string, unknown>): Promise<Frame> {
    return new Promise((resolve, reject) => {
        const c = new WebSocket(wsUrl);
        const t = setTimeout(() => reject(new Error("timeout")), 8000);
        c.on("message", (raw) => {
            const f = JSON.parse(raw.toString()) as Frame;
            if (f.type === "ack") {
                c.send(JSON.stringify({ id: "r1", type: "request", event: "chat.generate", data: { partner_id: 12, language: "vi", message: "Học phí?", ...data } }));
            } else if (f.id === "r1" && (f.type === "done" || f.type === "stop")) {
                clearTimeout(t);
                c.close();
                resolve(f);
            }
        });
        c.on("error", reject);
    });
}

describe("P1-4 — đầu vào WS + trần theo (IP, tenant)", () => {
    it("tin quá dài → stop_reason riêng message_too_long, không phải rate_limited (P2-11)", async () => {
        const f = await send({ customer_id: 700000001, chat_id: "p211-too-long", message: "a".repeat(2001) });
        expect(f.type).toBe("stop");
        expect(f.data?.stop_reason).toBe("message_too_long");
        expect(f.data?.max_chars).toBe(2000);
    });

    it("xoay customer_id không lách được trần (IP, tenant); tenant khác không bị ảnh hưởng", () => {
        const ip = "198.51.100.77";
        let blocked = 0;
        for (let i = 0; i < 20; i++) if (ws.overIpTenantDailyLimit(ip, 4001)) blocked++;
        expect(blocked).toBe(15);
        expect(ws.overIpTenantDailyLimit(ip, 4002)).toBe(false);
    });

    it.each([
        ["customer_id không nguyên", { customer_id: 1.5, chat_id: "guard-cid-float" }],
        ["customer_id vượt safe integer", { customer_id: 1e20, chat_id: "guard-cid-huge" }],
        ["chat_id có ký tự lạ", { customer_id: 123456789, chat_id: "abc def<script>" }],
        ["chat_id quá dài", { customer_id: 123456789, chat_id: "x".repeat(101) }],
    ])("%s → từ chối trước khi giữ credit", async (_name, data) => {
        const repo = await import("../src/repo/chats.js");
        const month = `${new Date().toISOString().slice(0, 7)}-01`;
        const f = await send(data);
        expect(f.type).toBe("done");
        expect(f.data?.final_content).toBe("");
        expect(await repo.heldCredits(12, month)).toBe(0);
    });

    it("request hợp lệ vẫn chạy bình thường", async () => {
        const f = await send({ customer_id: 123456789, chat_id: "guard-ok-1" });
        expect(f.type).toBe("done");
        expect(String(f.data?.final_content)).not.toBe("");
    });
});
