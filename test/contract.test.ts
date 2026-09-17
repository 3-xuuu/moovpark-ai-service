import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { startFakeBe } from "./fake-be.js";

/**
 * Contract test (plan §18): server THẬT + LLM mock + fake BE → client WS chạy kịch bản
 * đúng như hook useTenantChat: ack → generate → chunk×n → resource → done; stop giữa chừng;
 * 2 generate liên tiếp; REST history.
 */

type Frame = { id?: string; type: string; data?: Record<string, unknown> };

let be: Awaited<ReturnType<typeof startFakeBe>>;
let app: Awaited<ReturnType<typeof import("../src/app.js").buildApp>>;
let base = "";
let wsUrl = "";

beforeAll(async () => {
    be = await startFakeBe();
    process.env.BE_BASE_URL = be.url;
    const { buildApp } = await import("../src/app.js");
    app = await buildApp();
    await app.listen({ port: 0, host: "127.0.0.1" });
    const addr = app.server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    base = `http://127.0.0.1:${port}`;
    wsUrl = `ws://127.0.0.1:${port}/api/chat/ws`;
});
afterAll(async () => {
    await app?.close();
    await be?.close();
    const { sql } = await import("../src/db/client.js");
    await sql.end();
});

function connect(): Promise<{ ws: WebSocket; frames: Frame[]; next: (pred: (f: Frame) => boolean, ms?: number) => Promise<Frame> }> {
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
        const next = (pred: (f: Frame) => boolean, ms = 5000) =>
            new Promise<Frame>((res, rej) => {
                const hit = frames.find(pred);
                if (hit) return res(hit);
                const t = setTimeout(() => rej(new Error("timeout waiting frame")), ms);
                waiters.push({ pred, res: (f) => { clearTimeout(t); res(f); } });
            });
        ws.once("open", () => resolve({ ws, frames, next }));
    });
}

/** Endpoint partner-wide (list/messages) giờ gate service-key (audit P0-1). */
const adm = (url: string) => fetch(url, { headers: { "X-AI-Service-Key": process.env.AI_SERVICE_KEY! } });

const gen = (id: string, message: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
        id, type: "request", event: "chat.generate",
        data: { partner_id: 12, customer_id: 123456789, chat_id: "moov-12-abc", language: "vi", message, ...extra },
    });

describe("WS contract", () => {
    it("ack → generate → chunk×n → resource → done(final_content)", async () => {
        const c = await connect();
        await c.next((f) => f.type === "ack");
        c.ws.send(gen("req-1", "Bé 5 tuổi học lớp nào?"));
        const done = await c.next((f) => f.type === "done" && f.id === "req-1");
        const chunks = c.frames.filter((f) => f.type === "chunk" && f.id === "req-1");
        expect(chunks.length).toBeGreaterThan(3);
        const joined = chunks.map((f) => f.data!.token as string).join("");
        expect(joined).toBe(done.data!.final_content);
        expect(joined).toContain("mock");
        expect(joined).not.toContain("<<<META>>>");
        const res = c.frames.find((f) => f.type === "resource" && f.id === "req-1");
        expect(res?.data?.type).toBe("suggested_questions");
        // Ưu tiên câu center tự đặt (fake BE: 2 câu), không phải gợi ý model.
        expect(res?.data?.questions).toEqual(["Học phí bao nhiêu?", "Lịch học thế nào?"]);
        // resource phải tới TRƯỚC done (hook đọc suggested rồi mới chốt lượt).
        expect(c.frames.indexOf(res!)).toBeLessThan(c.frames.indexOf(done));
        c.ws.close();
    });

    it("chat.stop giữa chừng → frame stop, không còn chunk sau đó", async () => {
        const c = await connect();
        await c.next((f) => f.type === "ack");
        c.ws.send(gen("req-2", "Học phí bao nhiêu?", { chat_id: "moov-12-stop" }));
        await c.next((f) => f.type === "chunk" && f.id === "req-2");
        c.ws.send(JSON.stringify({ id: "req-2", type: "request", event: "chat.stop", data: { chat_id: "moov-12-stop" } }));
        const stop = await c.next((f) => f.type === "stop" && f.id === "req-2");
        expect(stop.data).toEqual({ stopped: true, stop_reason: "user" });
        const after = c.frames.length;
        await new Promise((r) => setTimeout(r, 300));
        expect(c.frames.slice(after).filter((f) => f.id === "req-2")).toHaveLength(0);
        c.ws.close();
    });

    it("2 generate liên tiếp → lượt 1 bị superseded, lượt 2 done", async () => {
        const c = await connect();
        await c.next((f) => f.type === "ack");
        c.ws.send(gen("req-3", "A", { chat_id: "moov-12-dup" }));
        c.ws.send(gen("req-4", "B", { chat_id: "moov-12-dup" }));
        const s = await c.next((f) => f.type === "stop" && f.id === "req-3");
        expect(s.data!.stop_reason).toBe("superseded");
        await c.next((f) => f.type === "done" && f.id === "req-4");
        c.ws.close();
    });

    it("partner không tồn tại → reply cố định + done, không crash", async () => {
        const c = await connect();
        await c.next((f) => f.type === "ack");
        c.ws.send(gen("req-5", "hi", { partner_id: 999, chat_id: "moov-999-x" }));
        const done = await c.next((f) => f.type === "done" && f.id === "req-5");
        expect(String(done.data!.final_content)).toMatch(/chưa được kích hoạt|not available/);
        c.ws.close();
    });

    it("PII: SĐT bị mask trong DB, khách vẫn thấy số thật", async () => {
        const c = await connect();
        await c.next((f) => f.type === "ack");
        c.ws.send(gen("req-6", "SĐT em là 0912345678", { chat_id: "moov-12-pii" }));
        const done = await c.next((f) => f.type === "done" && f.id === "req-6");
        // mock echo lại message → phải là số thật (đã de-mask)
        expect(String(done.data!.final_content)).toContain("0912345678");
        const r = await adm(`${base}/api/conversation/partner/12/chats/moov-12-pii/messages`);
        const rows = (await r.json()) as { role: string; content: string }[];
        expect(rows.map((x) => x.content).join("\n")).not.toContain("0912345678");
        expect(rows[0]!.content).toContain("<PHONE_1>");
        // Chính chủ (pid+cid+chatId đúng) F5 → thấy số thật, không thấy placeholder (audit P1-5).
        const mine = (await (await fetch(`${base}/api/conversation/partner/12/user/123456789/chats/moov-12-pii/messages`)).json()) as { content: string }[];
        expect(mine[0]!.content).toContain("0912345678");
        expect(mine.map((x) => x.content).join()).not.toContain("<PHONE_1>");
        // Không key → list/messages partner-wide bị chặn.
        expect((await fetch(`${base}/api/conversation/partner/12/chats`)).status).toBe(401);
        expect((await fetch(`${base}/api/conversation/partner/12/chats/moov-12-pii/messages`)).status).toBe(401);
        c.ws.close();
    });
});

describe("Tool loop (Phase 1)", () => {
    it("hỏi lịch → tool get_schedule → câu trả lời có dữ liệu tool", async () => {
        const c = await connect();
        await c.next((f) => f.type === "ack");
        c.ws.send(gen("req-t1", "Lịch học tuần này thế nào?", { chat_id: "moov-12-tool" }));
        const done = await c.next((f) => f.type === "done" && f.id === "req-t1");
        expect(String(done.data!.final_content)).toContain("schedule");
        expect(be.calls.some((x) => x === "12/schedule")).toBe(true);
        c.ws.close();
    });

    it("SĐT → create_lead: BE nhận số THẬT, resource lead_captured trước done", async () => {
        const c = await connect();
        await c.next((f) => f.type === "ack");
        c.ws.send(gen("req-t2", "SĐT của em là 0987654321", { chat_id: "moov-12-lead" }));
        const done = await c.next((f) => f.type === "done" && f.id === "req-t2");
        const lead = c.frames.find((f) => f.type === "resource" && f.id === "req-t2" && f.data?.type === "lead_captured");
        expect(lead).toBeTruthy();
        expect(c.frames.indexOf(lead!)).toBeLessThan(c.frames.indexOf(done));
        const sent = be.leads.find((l) => l.chatId === "moov-12-lead");
        expect(sent?.parentPhone).toBe("0987654321");
        expect(sent?.intent).toBe("HOT");
        // LLM (mock) chỉ thấy ref, BE thấy số thật, DB lưu mask.
        const rows = (await (await adm(`${base}/api/conversation/partner/12/chats/moov-12-lead/messages`)).json()) as { content: string }[];
        expect(rows.map((r) => r.content).join()).not.toContain("0987654321");
        const chats = (await (await adm(`${base}/api/conversation/partner/12/chats`)).json()) as { chat_id: string; lead_id: number | null }[];
        expect(chats.find((x) => x.chat_id === "moov-12-lead")?.lead_id).toBe(lead!.data!.lead_id);
        c.ws.close();
    });

    it("model KHÔNG gọi tool nhưng khách đưa SĐT → server tự tạo lead", async () => {
        const c = await connect();
        await c.next((f) => f.type === "ack");
        c.ws.send(gen("req-t2b", "[notool] SĐT em 0977000111 nhé", { chat_id: "moov-12-autolead" }));
        const done = await c.next((f) => f.type === "done" && f.id === "req-t2b");
        const lead = c.frames.find((f) => f.type === "resource" && f.id === "req-t2b" && f.data?.type === "lead_captured");
        expect(lead).toBeTruthy();
        expect(c.frames.indexOf(lead!)).toBeLessThan(c.frames.indexOf(done));
        const sent = be.leads.find((l) => l.chatId === "moov-12-autolead");
        expect(sent?.parentPhone).toBe("0977000111");
        expect(String(sent?.summary).split("\n")).toHaveLength(3);
        expect(String(sent?.summary)).not.toContain("assistant:");
        c.ws.close();
    });

    it("email không có SĐT → create_lead email-only", async () => {
        const c = await connect();
        await c.next((f) => f.type === "ack");
        c.ws.send(gen("req-email", "Gửi bảng giá qua email: test@gmail.com", { chat_id: "moov-12-email-lead" }));
        await c.next((f) => f.type === "done" && f.id === "req-email");
        const sent = be.leads.find((l) => l.chatId === "moov-12-email-lead");
        expect(sent?.parentEmail).toBe("test@gmail.com");
        expect(sent?.parentPhone).toBeNull();
        const rows = (await (await adm(`${base}/api/conversation/partner/12/chats/moov-12-email-lead/messages`)).json()) as { content: string }[];
        expect(rows.map((r) => r.content).join()).not.toContain("test@gmail.com");
        c.ws.close();
    });

    it("lead đã có, khách xưng tên lượt sau → server gọi lại create_lead cùng SĐT (BE cập nhật tên)", async () => {
        const c = await connect();
        await c.next((f) => f.type === "ack");
        const before = be.leads.filter((l) => l.chatId === "moov-12-autolead").length;
        c.ws.send(gen("req-t2c", "tên mình là Đạt", { chat_id: "moov-12-autolead" }));
        const done = await c.next((f) => f.type === "done" && f.id === "req-t2c");
        const lead = c.frames.find((f) => f.type === "resource" && f.id === "req-t2c" && f.data?.type === "lead_captured");
        expect(lead).toBeTruthy();
        expect(lead!.data!.updated).toBe(true);
        expect(c.frames.indexOf(lead!)).toBeLessThan(c.frames.indexOf(done));
        const mine = be.leads.filter((l) => l.chatId === "moov-12-autolead");
        expect(mine.length).toBe(before + 1);
        const last = mine[mine.length - 1];
        expect(last.parentPhone).toBe("0977000111"); // phone_ref lấy từ lead_state đã lưu, không cần khách gõ lại
        expect(last.parentName).toBe("Đạt");
        // Lượt kế tiếp KHÔNG xưng tên nữa → không gọi lại (tên đã có trong lead_state).
        c.ws.send(gen("req-t2d", "cảm ơn nhé", { chat_id: "moov-12-autolead" }));
        await c.next((f) => f.type === "done" && f.id === "req-t2d");
        expect(be.leads.filter((l) => l.chatId === "moov-12-autolead").length).toBe(before + 1);
        c.ws.close();
    });

    it("sandbox: cần sandbox_token BE cấp; có token → create_lead KHÔNG gọi BE, chat không lộ ở list live", async () => {
        const before = be.leads.length;
        const c = await connect();
        await c.next((f) => f.type === "ack");
        // Không token / token của partner khác → stop{sandbox_unauthorized} (audit P0-3).
        c.ws.send(gen("req-t3a", "hi", { chat_id: "sbx-12-x", mode: "sandbox" }));
        expect((await c.next((f) => f.type === "stop" && f.id === "req-t3a")).data!.stop_reason).toBe("sandbox_unauthorized");
        const otherTok = ((await (await fetch(`${base}/api/sandbox/token`, {
            method: "POST", headers: { "Content-Type": "application/json", "X-AI-Service-Key": process.env.AI_SERVICE_KEY! }, body: JSON.stringify({ partnerId: 13 }),
        })).json()) as { token: string }).token;
        c.ws.send(gen("req-t3b", "hi", { chat_id: "sbx-12-x", mode: "sandbox", sandbox_token: otherTok }));
        expect((await c.next((f) => f.type === "stop" && f.id === "req-t3b")).data!.stop_reason).toBe("sandbox_unauthorized");
        // Mint token cần service-key.
        expect((await fetch(`${base}/api/sandbox/token`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ partnerId: 12 }) })).status).toBe(401);
        const tok = ((await (await fetch(`${base}/api/sandbox/token`, {
            method: "POST", headers: { "Content-Type": "application/json", "X-AI-Service-Key": process.env.AI_SERVICE_KEY! }, body: JSON.stringify({ partnerId: 12 }),
        })).json()) as { token: string }).token;
        c.ws.send(gen("req-t3", "SĐT 0911222333", { chat_id: "sbx-12-x", mode: "sandbox", sandbox_token: tok }));
        await c.next((f) => f.type === "done" && f.id === "req-t3");
        expect(be.leads.length).toBe(before);
        const live = (await (await adm(`${base}/api/conversation/partner/12/chats`)).json()) as { chat_id: string }[];
        expect(live.some((x) => x.chat_id === "sbx-12-x")).toBe(false);
        const sbx = await fetch(`${base}/api/conversation/partner/12/chats?sandbox=true`, { headers: { "X-AI-Service-Key": process.env.AI_SERVICE_KEY! } });
        expect(((await sbx.json()) as { chat_id: string }[]).some((x) => x.chat_id === "sbx-12-x")).toBe(true);
        c.ws.close();
    });

    it("đòi gặp nhân viên → request_handoff → BE notif + resource handoff", async () => {
        const c = await connect();
        await c.next((f) => f.type === "ack");
        c.ws.send(gen("req-t4", "Cho tôi gặp nhân viên tư vấn", { chat_id: "moov-12-ho" }));
        await c.next((f) => f.type === "done" && f.id === "req-t4");
        expect(c.frames.some((f) => f.id === "req-t4" && f.type === "resource" && f.data?.type === "handoff")).toBe(true);
        expect(be.handoffs.some((h) => h.chatId === "moov-12-ho")).toBe(true);
        c.ws.close();
    });

    it("handoff: BE lỗi → KHÔNG emit resource handoff (không hứa suông)", async () => {
        const c = await connect();
        await c.next((f) => f.type === "ack");
        c.ws.send(gen("req-t5", "Cho tôi gặp nhân viên tư vấn", { chat_id: "moov-12-hofail" }));
        await c.next((f) => f.type === "done" && f.id === "req-t5");
        expect(c.frames.some((f) => f.id === "req-t5" && f.type === "resource" && f.data?.type === "handoff")).toBe(false);
        expect(be.handoffs.some((h) => h.chatId === "moov-12-hofail")).toBe(false);
        c.ws.close();
    });

    it("handoffKeywords (settings) khớp → handoff deterministic trước LLM, không cần model gọi tool", async () => {
        const put = await fetch(`${base}/api/settings/12`, {
            method: "PUT",
            headers: { "Content-Type": "application/json", "X-AI-Service-Key": process.env.AI_SERVICE_KEY! },
            body: JSON.stringify({ handoffKeywords: ["khiếu nại", "gặp người thật"] }),
        });
        expect(put.status).toBe(200);
        const c = await connect();
        await c.next((f) => f.type === "ack");
        // "[notool]" → mock không gọi tool nào; chỉ keyword server-side mới tạo handoff.
        c.ws.send(gen("req-t6", "[notool] Tôi muốn KHIẾU NẠI về lớp học", { chat_id: "moov-12-kw" }));
        await c.next((f) => f.type === "done" && f.id === "req-t6");
        expect(c.frames.some((f) => f.id === "req-t6" && f.type === "resource" && f.data?.type === "handoff")).toBe(true);
        expect(be.handoffs.some((h) => h.chatId === "moov-12-kw" && String(h.reason).includes("khiếu nại"))).toBe(true);
        c.ws.close();
    });

    it("chat_id trùng nhưng khác customer → stop{chat_conflict}, chat cũ còn nguyên (không xoá)", async () => {
        const c = await connect();
        await c.next((f) => f.type === "ack");
        c.ws.send(gen("req-t7", "xin chào", { chat_id: "moov-12-owned", customer_id: 111 }));
        await c.next((f) => f.type === "done" && f.id === "req-t7");
        // Kẻ khác (customer 222) mượn đúng chat_id → bị từ chối.
        c.ws.send(gen("req-t8", "đọc trộm", { chat_id: "moov-12-owned", customer_id: 222 }));
        const stop = await c.next((f) => f.type === "stop" && f.id === "req-t8");
        expect(stop.data!.stop_reason).toBe("chat_conflict");
        // Khác partner (999 = không tồn tại ở fake BE → chặn ngay ở gate tenant, trước khi chạm chat) —
        // điểm chính: chat KHÔNG bị xoá (trước đây getOrCreateChat DELETE khi lệch partner).
        c.ws.send(gen("req-t9", "xoá đi", { chat_id: "moov-12-owned", customer_id: 111, partner_id: 999 }));
        await c.next((f) => (f.type === "stop" || f.type === "done") && f.id === "req-t9");
        const rows = (await (await fetch(`${base}/api/conversation/partner/12/user/111/chats/moov-12-owned/messages`)).json()) as { content: string }[];
        expect(rows.length).toBe(2);
        expect(rows[0]!.content).toBe("xin chào");
        // Kẻ khác đọc qua endpoint chính chủ với customer sai → [].
        const other = (await (await fetch(`${base}/api/conversation/partner/12/user/222/chats/moov-12-owned/messages`)).json()) as unknown[];
        expect(other).toEqual([]);
        c.ws.close();
    });
});

describe("REST history contract", () => {
    it("messages by (pid, cid, chatId) sau khi chat", async () => {
        const r = await fetch(`${base}/api/conversation/partner/12/user/123456789/chats/moov-12-abc/messages`);
        expect(r.status).toBe(200);
        const rows = (await r.json()) as { role: string; content: string }[];
        expect(rows.length).toBe(2);
        expect(rows[0]).toMatchObject({ role: "user", content: "Bé 5 tuổi học lớp nào?" });
        expect(rows[1]!.role).toBe("assistant");
    });
    it("[] (200) khi chat chưa có / sai customer — không 404 để console widget sạch", async () => {
        const wrongCustomer = await fetch(`${base}/api/conversation/partner/12/user/1/chats/moov-12-abc/messages`);
        expect(wrongCustomer.status).toBe(200);
        expect(await wrongCustomer.json()).toEqual([]);
        const newChat = await fetch(`${base}/api/conversation/partner/12/user/123456789/chats/nope/messages`);
        expect(newChat.status).toBe(200);
        expect(await newChat.json()).toEqual([]);
    });
    it("suggested: câu gợi ý admin đặt, trả ngay khi mở widget; partner sai → []", async () => {
        const r = await fetch(`${base}/api/conversation/partner/12/suggested?lang=vi`);
        expect(r.status).toBe(200);
        expect(((await r.json()) as { questions: string[] }).questions).toEqual(["Học phí bao nhiêu?", "Lịch học thế nào?"]);
        const bad = await fetch(`${base}/api/conversation/partner/999/suggested`);
        expect(bad.status).toBe(200);
        expect(((await bad.json()) as { questions: string[] }).questions).toEqual([]);
    });
    it("list chats theo partner", async () => {
        const rows = (await (await adm(`${base}/api/conversation/partner/12/chats`)).json()) as Record<string, unknown>[];
        expect(rows.length).toBeGreaterThanOrEqual(1);
        expect(rows[0]).toMatchObject({ partner_id: 12 });
        expect(rows[0]).toHaveProperty("chat_id");
        expect(rows[0]).toHaveProperty("customer_id");
        expect(rows[0]).toHaveProperty("last_message");
        expect(rows.some((r) => r.chat_id === "moov-999-x")).toBe(false);
    });
    it("messages theo partner + chatId; sai partner → 404", async () => {
        expect((await adm(`${base}/api/conversation/partner/12/chats/moov-12-abc/messages`)).status).toBe(200);
        expect((await adm(`${base}/api/conversation/partner/13/chats/moov-12-abc/messages`)).status).toBe(404);
    });
    it("DELETE user chats cần service key", async () => {
        const noKey = await fetch(`${base}/api/conversation/partner/12/user/123456789`, { method: "DELETE" });
        expect(noKey.status).toBe(401);
        const ok = await fetch(`${base}/api/conversation/partner/12/user/123456789`, {
            method: "DELETE",
            headers: { "X-AI-Service-Key": process.env.AI_SERVICE_KEY! },
        });
        expect(ok.status).toBe(200);
        expect(await (await fetch(`${base}/api/conversation/partner/12/user/123456789/chats/moov-12-abc/messages`)).json()).toEqual([]);
    });
    it("healthz", async () => {
        const r = await fetch(`${base}/healthz`);
        expect(r.status).toBe(200);
        expect(((await r.json()) as { llm: string }).llm).toBe("mock");
    });
});

describe("Parent mode (family-web, auth_token)", () => {
    it("tên bé không thuộc hồ sơ → reply deterministic, không lộ lịch của bé khác", async () => {
        const c = await connect();
        await c.next((f) => f.type === "ack");
        c.ws.send(gen("req-p0", "Lịch học của bé Na hôm nay?", { chat_id: "moov-12-parent-unknown", customer_id: 77, auth_token: "parent-token" }));
        const done = await c.next((f) => f.type === "done" && f.id === "req-p0");
        const final = String(done.data!.final_content);
        expect(final).toContain("không tìm thấy bé Na");
        expect(final).not.toContain("16:30");
        expect(final).not.toContain("Ball Movers");
        expect(final).not.toContain("Bin");
        c.ws.close();
    });

    it("auth_token hợp lệ → BE /api/app/ai-context/me; tên con mask <CHILD_1> trong DB, client thấy tên thật; PH gõ SĐT → lead mang tên hồ sơ", async () => {
        const before = be.leads.length;
        const c = await connect();
        await c.next((f) => f.type === "ack");
        c.ws.send(gen("req-p1", "lịch học hôm nay của Bin? SĐT tôi 0909111222", { chat_id: "moov-12-parent", customer_id: 77, auth_token: "parent-token" }));
        const done = await c.next((f) => f.type === "done" && f.id === "req-p1");
        expect(be.calls).toContain("app/ai-context/me");
        // Mock echo lại câu hỏi → chiều ra đã de-mask: khách thấy "Bin", không thấy <CHILD_1>.
        const final = String(done.data!.final_content);
        expect(final).toContain("Bin");
        expect(final).not.toContain("<CHILD_1>");
        // DB lưu bản mask: tên con + SĐT đều là ref.
        const rows = (await (await adm(`${base}/api/conversation/partner/12/chats/moov-12-parent/messages`)).json()) as { role: string; content: string }[];
        const user = rows.find((r) => r.role === "user")!;
        expect(user.content).toContain("<CHILD_1>");
        expect(user.content).not.toContain("Bin");
        expect(user.content).toMatch(/<PHONE_\d+>/); // <PHONE_1> = SĐT hồ sơ (parent-block), số gõ = <PHONE_2>
        // PH đăng nhập GÕ SĐT = xin gọi lại → lead (tên/SĐT hồ sơ đi kèm, không hỏi lại).
        expect(be.leads.length).toBe(before + 1);
        const lead = be.leads[be.leads.length - 1]!;
        expect(lead.parentPhone).toBe("0909111222");
        expect(lead.parentName).toBe("Nguyễn Thị Lan");
        expect(String(lead.summary)).not.toContain("<CHILD_1>"); // summary gửi BE đã de-mask
        c.ws.close();
    });

    it("parent mode, chỉ hỏi lịch (không SĐT, model không gọi tool) → KHÔNG tạo lead; chip = câu center đặt", async () => {
        const before = be.leads.length;
        const c = await connect();
        await c.next((f) => f.type === "ack");
        c.ws.send(gen("req-p3", "ngày mai Bin có học không?", { chat_id: "moov-12-parent3", customer_id: 77, auth_token: "parent-token" }));
        const done = await c.next((f) => f.type === "done" && f.id === "req-p3");
        expect(String(done.data!.final_content)).toContain("Bin");
        expect(be.leads.length).toBe(before);
        c.ws.close();
    });

    it("auth_token sai → BE 401 → chat như khách (không crash, không khối parent)", async () => {
        const c = await connect();
        await c.next((f) => f.type === "ack");
        c.ws.send(gen("req-p2", "lịch học hôm nay của Bin?", { chat_id: "moov-12-guest2", auth_token: "bad-token" }));
        const done = await c.next((f) => f.type === "done" && f.id === "req-p2");
        expect(String(done.data!.final_content)).toContain("Bin"); // không có map tên → giữ nguyên
        const rows = (await (await adm(`${base}/api/conversation/partner/12/chats/moov-12-guest2/messages`)).json()) as { role: string; content: string }[];
        expect(rows.find((r) => r.role === "user")!.content).toContain("Bin");
        c.ws.close();
    });
});
