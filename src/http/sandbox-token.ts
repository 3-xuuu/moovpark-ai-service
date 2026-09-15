import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { config } from "../config.js";
import { requireServiceKey } from "./auth.js";

/**
 * Sandbox token (audit 2026-09-15 P0-3): mode "sandbox" (không quota, không usage, không lead) trước
 * đây client tự khai → ai cũng chat miễn phí, không giới hạn. Giờ chỉ BE (service-key) mint được token
 * cho OWNER của tenant; widget admin gửi `sandbox_token` kèm chat.generate; ai-service verify HMAC.
 *
 *   token = base64url("<pid>.<exp>") + "." + base64url(HMAC-SHA256(key, "<pid>.<exp>"))
 *   key   = AI_SERVICE_KEY (prod bắt buộc, config.ts) — dev không key → secret cố định (chỉ dev).
 */

const TTL_SEC = 60 * 60; // 1 giờ — tab Chat thử gọi lại khi hết hạn

function secret(): string {
    return config.be.serviceKey || "moovpark-ai-dev-sandbox-secret";
}
const b64 = (s: string | Buffer) => Buffer.from(s).toString("base64url");
const sign = (payload: string) => b64(createHmac("sha256", secret()).update(payload).digest());

export function mintSandboxToken(partnerId: number, nowSec = Math.floor(Date.now() / 1000)): { token: string; expiresAt: number } {
    const exp = nowSec + TTL_SEC;
    const payload = `${partnerId}.${exp}`;
    return { token: `${b64(payload)}.${sign(payload)}`, expiresAt: exp };
}

/** true nếu token hợp lệ cho đúng partner và chưa hết hạn. */
export function verifySandboxToken(token: string | undefined, partnerId: number, nowSec = Math.floor(Date.now() / 1000)): boolean {
    if (!token) return false;
    const [p, sig] = token.split(".");
    if (!p || !sig) return false;
    let payload: string;
    try {
        payload = Buffer.from(p, "base64url").toString("utf8");
    } catch {
        return false;
    }
    const [pidStr, expStr] = payload.split(".");
    if (Number(pidStr) !== partnerId) return false;
    const exp = Number(expStr);
    if (!Number.isFinite(exp) || exp < nowSec) return false;
    const expect = Buffer.from(sign(payload));
    const got = Buffer.from(sig);
    return expect.length === got.length && timingSafeEqual(expect, got);
}

export function registerSandboxTokenRoutes(app: FastifyInstance) {
    // BE gọi (AiAdminController, owner-only) → token cho tab Chat thử.
    app.post<{ Body: { partnerId?: number } }>("/api/sandbox/token", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        const pid = Number(req.body?.partnerId);
        if (!pid) return reply.code(400).send({ error: "partnerId required" });
        return mintSandboxToken(pid);
    });
}
