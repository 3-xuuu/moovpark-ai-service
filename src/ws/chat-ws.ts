import type { FastifyInstance } from "fastify";
import type { WebSocket } from "ws";
import { config } from "../config.js";
import { verifySandboxToken } from "../http/sandbox-token.js";
import { logger } from "../logger.js";
import { runTurn, type Frame } from "../chat/consultant.js";

/**
 * WS `/api/chat/ws` — contract plan §4.1 (BẤT BIẾN, 2 app FE parse shape này).
 *
 *   server → { type:"ack" } ngay sau connect
 *   client → { id, type:"request", event:"chat.generate", data:{ partner_id, customer_id, chat_id, language, message, mode?, sandbox_token?, auth_token? } }
 *   mode "sandbox" bắt buộc kèm sandbox_token (BE cấp cho owner qua /api/ai/sandbox-token) — thiếu/sai → stop{sandbox_unauthorized}.
 *   client → { id, type:"request", event:"chat.stop",     data:{ chat_id } }
 *   server → { id, type:"chunk"|"resource"|"done"|"stop", data }
 *
 * 1 lượt generate/kết nối tại 1 thời điểm (lượt mới → abort lượt cũ). Rate limit §12.
 * Keepalive: ping 30s, 2 lần không pong → đóng.
 */

interface ClientFrame {
    id?: string;
    type?: string;
    event?: string;
    data?: Record<string, unknown>;
}

const connPerIp = new Map<string, number>();

// Sliding window đơn giản: chat_id → timestamps trong 60s.
const chatWindow = new Map<string, number[]>();
function overChatLimit(chatId: string): boolean {
    return overLimit(chatWindow, chatId, 60_000, config.ws.msgPerMinutePerChat);
}
/**
 * Rate limit thêm theo IP (phút) và tenant (giờ) — audit 2026-09-15 P0-3: giới hạn theo chat_id
 * do client đặt nên đổi id là dùng tiếp. In-memory đủ vì 1 instance (plan §2); đổi Redis khi scale.
 */
const ipWindow = new Map<string, number[]>();
const tenantWindow = new Map<string, number[]>();
const visitorWindow = new Map<string, number[]>();
function overIpLimit(ip: string): boolean {
    return overLimit(ipWindow, ip, 60_000, config.ws.msgPerMinutePerIp);
}
function overTenantLimit(partnerId: number): boolean {
    return overLimit(tenantWindow, String(partnerId), 3_600_000, config.ws.msgPerHourPerTenant);
}
/** Public visitor cap: combining customer + IP avoids punishing a whole NAT. */
export function overVisitorLimit(ip: string, customerId: number): boolean {
    return overLimit(visitorWindow, `${customerId}:${ip}`, config.ws.visitorSessionMs, config.ws.msgPerVisitorSession);
}
/**
 * customer_id do client đặt → đổi id mỗi tin là lách hẳn overVisitorLimit (probe 2026-09-25: 200 tin
 * xoay customer_id, 0 tin bị chặn). Trần thêm theo (IP, tenant)/24h: 1 IP không đốt được credit của 1
 * trung tâm quá mức này; khoá theo tenant để CGNAT/NAT không chặn chéo giữa các trung tâm.
 */
const ipTenantWindow = new Map<string, number[]>();
export function overIpTenantDailyLimit(ip: string, partnerId: number): boolean {
    return overLimit(ipTenantWindow, `${partnerId}:${ip}`, 86_400_000, config.ws.msgPerDayPerIpTenant);
}
/** chat_id do client cấp (widget: base36 ngắn). Giới hạn ký tự/độ dài — nó còn làm khoá DB và khoá rate limit. */
const CHAT_ID_RE = /^[A-Za-z0-9._:-]{1,100}$/;
const validId = (n: number) => Number.isSafeInteger(n) && n > 0;
function overLimit(win: Map<string, number[]>, key: string, spanMs: number, max: number): boolean {
    const now = Date.now();
    const arr = (win.get(key) ?? []).filter((t) => now - t < spanMs);
    arr.push(now);
    win.set(key, arr);
    return arr.length > max;
}
setInterval(() => {
    const now = Date.now();
    for (const [k, arr] of chatWindow) if (!arr.some((t) => now - t < 60_000)) chatWindow.delete(k);
    for (const [k, arr] of ipWindow) if (!arr.some((t) => now - t < 60_000)) ipWindow.delete(k);
    for (const [k, arr] of tenantWindow) if (!arr.some((t) => now - t < 3_600_000)) tenantWindow.delete(k);
    for (const [k, arr] of visitorWindow) if (!arr.some((t) => now - t < config.ws.visitorSessionMs)) visitorWindow.delete(k);
    for (const [k, arr] of ipTenantWindow) if (!arr.some((t) => now - t < 86_400_000)) ipTenantWindow.delete(k);
}, 120_000).unref();

export function registerChatWs(app: FastifyInstance) {
    app.get("/api/chat/ws", { websocket: true }, (socket: WebSocket, req) => {
        const ip = req.ip;
        const n = (connPerIp.get(ip) ?? 0) + 1;
        if (n > config.ws.maxConnPerIp) {
            socket.close(1008, "too many connections");
            return;
        }
        connPerIp.set(ip, n);

        let active: { id: string; abort: AbortController } | null = null;
        let missedPong = 0;

        const send = (obj: unknown) => {
            if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(obj));
        };

        const ping = setInterval(() => {
            if (missedPong >= 2) {
                socket.terminate();
                return;
            }
            missedPong++;
            socket.ping();
        }, config.ws.pingIntervalMs);
        socket.on("pong", () => (missedPong = 0));

        send({ type: "ack" });

        socket.on("message", (raw) => {
            let f: ClientFrame;
            try {
                f = JSON.parse(raw.toString()) as ClientFrame;
            } catch {
                return;
            }
            if (f.type !== "request" || !f.id) return;
            const d = f.data ?? {};

            if (f.event === "chat.stop") {
                if (active) {
                    const { id, abort } = active;
                    active = null;
                    abort.abort();
                    send({ id, type: "stop", data: { stopped: true, stop_reason: "user" } });
                }
                return;
            }
            if (f.event !== "chat.generate") return;

            const partnerId = Number(d.partner_id);
            const customerId = Number(d.customer_id);
            const chatId = typeof d.chat_id === "string" ? d.chat_id : "";
            const message = typeof d.message === "string" ? d.message.trim() : "";
            // Số nguyên dương an toàn: customer_id = 1.5 / 1e20 từng qua được `!customerId`, giữ 4 credit
            // rồi mới vỡ khi insert cột bigint → treo credit 5 phút mỗi lần (review 2026-09-25 P1-4).
            if (!validId(partnerId) || !validId(customerId) || !CHAT_ID_RE.test(chatId) || !message) {
                send({ id: f.id, type: "done", data: { final_content: "" } });
                return;
            }
            // Tin quá dài ≠ gửi quá nhanh: trước đây cùng trả "rate_limited" → widget báo "đợi một chút"
            // và khách gửi lại y nguyên (review AI 2026-09-25 P2-11). Không đếm vào rate limit.
            if (message.length > config.chat.maxMessageChars) {
                send({ id: f.id, type: "stop", data: { stopped: true, stop_reason: "message_too_long", max_chars: config.chat.maxMessageChars } });
                return;
            }
            if (overChatLimit(chatId) || overIpLimit(ip) || overTenantLimit(partnerId)) {
                send({ id: f.id, type: "stop", data: { stopped: true, stop_reason: "rate_limited" } });
                return;
            }
            // Sandbox (không quota/usage/lead) chỉ khi có token BE cấp cho owner (sandbox-token.ts).
            const wantSandbox = d.mode === "sandbox";
            if (wantSandbox && !verifySandboxToken(typeof d.sandbox_token === "string" ? d.sandbox_token : undefined, partnerId)) {
                logger.warn({ chatId, partnerId, ip }, "sandbox without valid token");
                send({ id: f.id, type: "stop", data: { stopped: true, stop_reason: "sandbox_unauthorized" } });
                return;
            }
            // Public traffic is throttled before runTurn can reserve credits.
            // Authenticated owner sandbox is intentionally exempt.
            if (!wantSandbox && (overVisitorLimit(ip, customerId) || overIpTenantDailyLimit(ip, partnerId))) {
                send({ id: f.id, type: "stop", data: { stopped: true, stop_reason: "rate_limited" } });
                return;
            }

            // Lượt mới đè lượt cũ.
            if (active) {
                const prev = active;
                active = null;
                prev.abort.abort();
                send({ id: prev.id, type: "stop", data: { stopped: true, stop_reason: "superseded" } });
            }
            const abort = new AbortController();
            const me = { id: f.id, abort };
            active = me;
            const emit = (fr: Frame) => {
                if (active !== me) return; // lượt đã bị stop/đè → nuốt frame trễ
                send({ id: me.id, ...fr });
            };

            runTurn(
                {
                    partnerId,
                    customerId,
                    chatId,
                    language: typeof d.language === "string" ? d.language : "auto",
                    message,
                    mode: wantSandbox ? "sandbox" : "live",
                    // family-web: JWT phụ huynh → BE /api/app/ai-context/me (BE xác thực, không tin customer_id).
                    authToken: typeof d.auth_token === "string" && d.auth_token.trim() ? d.auth_token.trim().slice(0, 4096) : undefined,
                },
                abort.signal,
                emit,
            )
                .catch((e) => {
                    logger.error({ err: e, chatId }, "turn crashed");
                    emit({ type: "done", data: { final_content: "" } });
                })
                .finally(() => {
                    if (active === me) active = null;
                });
        });

        socket.on("close", () => {
            clearInterval(ping);
            active?.abort.abort();
            active = null;
            const c = (connPerIp.get(ip) ?? 1) - 1;
            if (c <= 0) connPerIp.delete(ip);
            else connPerIp.set(ip, c);
        });
        socket.on("error", (e) => logger.warn({ err: e }, "ws error"));
    });
}
