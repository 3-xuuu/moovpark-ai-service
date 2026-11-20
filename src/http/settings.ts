import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { chatFeedback, tenantSettings } from "../db/schema.js";
import { requireServiceKey } from "./auth.js";
import { getChat } from "../repo/chats.js";

/**
 * Tenant settings + CSAT (BE gọi, gate service-key — plan §8 B6, §4.2).
 *   GET  /api/settings/:pid
 *   PUT  /api/settings/:pid   { tone?, extraInstructions?, scarcityEnabled?, trialEnabled?, handoffKeywords? }
 *   POST /api/conversation/partner/:pid/chats/:chatId/feedback { thumbs: up|down, messageId?, comment? }
 */

const DEFAULTS = { tone: null, extraInstructions: null, scarcityEnabled: true, trialEnabled: true, handoffKeywords: [] as string[] };

export function registerSettingsRoutes(app: FastifyInstance) {
    app.get<{ Params: { pid: string } }>("/api/settings/:pid", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        const pid = Number(req.params.pid);
        const r = await db.select().from(tenantSettings).where(eq(tenantSettings.partnerId, pid)).limit(1);
        return r[0] ?? { partnerId: pid, ...DEFAULTS, updatedAt: null };
    });

    app.put<{ Params: { pid: string }; Body: Record<string, unknown> }>("/api/settings/:pid", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        const pid = Number(req.params.pid);
        const b = req.body ?? {};
        // TC-J-086: reject wrong types instead of silently coercing them to null/true.
        if (b.tone != null && typeof b.tone !== "string") return reply.code(400).send({ error: "tone must be a string or null" });
        if (b.extraInstructions != null && typeof b.extraInstructions !== "string") {
            return reply.code(400).send({ error: "extraInstructions must be a string or null" });
        }
        if (typeof b.tone === "string" && b.tone.length > 200) {
            return reply.code(400).send({ error: "tone must be at most 200 characters" });
        }
        if (typeof b.extraInstructions === "string" && b.extraInstructions.length > 2000) {
            return reply.code(400).send({ error: "extraInstructions must be at most 2000 characters" });
        }
        if (b.scarcityEnabled != null && typeof b.scarcityEnabled !== "boolean") {
            return reply.code(400).send({ error: "scarcityEnabled must be a boolean" });
        }
        if (b.trialEnabled != null && typeof b.trialEnabled !== "boolean") {
            return reply.code(400).send({ error: "trialEnabled must be a boolean" });
        }
        if (b.handoffKeywords != null && (!Array.isArray(b.handoffKeywords) || b.handoffKeywords.some((x) => typeof x !== "string"))) {
            return reply.code(400).send({ error: "handoffKeywords must be an array of strings" });
        }
        const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) || null : null);
        const values = {
            partnerId: pid,
            tone: str(b.tone, 200),
            extraInstructions: str(b.extraInstructions, 2000),
            scarcityEnabled: b.scarcityEnabled !== false,
            trialEnabled: b.trialEnabled !== false,
            handoffKeywords: Array.isArray(b.handoffKeywords)
                ? b.handoffKeywords.filter((x): x is string => typeof x === "string").map((x) => x.trim()).filter(Boolean).slice(0, 20)
                : [],
            updatedAt: new Date(),
        };
        const r = await db
            .insert(tenantSettings)
            .values(values)
            .onConflictDoUpdate({ target: tenantSettings.partnerId, set: values })
            .returning();
        return r[0];
    });

    app.post<{ Params: { pid: string; chatId: string }; Body: { thumbs?: string; messageId?: number; comment?: string } }>(
        "/api/conversation/partner/:pid/chats/:chatId/feedback",
        async (req, reply) => {
            // Widget public gọi qua proxy Next (không key) — chỉ cần chat thuộc partner.
            const thumbs = req.body?.thumbs;
            if (thumbs !== "up" && thumbs !== "down") return reply.code(400).send({ error: "thumbs must be up|down" });
            const chat = await getChat(req.params.chatId);
            if (!chat || chat.partnerId !== Number(req.params.pid)) return reply.code(404).send({ error: "chat not found" });
            await db.insert(chatFeedback).values({
                chatId: chat.id,
                messageId: Number.isInteger(req.body?.messageId) ? req.body!.messageId! : null,
                thumbs,
                comment: typeof req.body?.comment === "string" ? req.body.comment.slice(0, 1000) : null,
            });
            return { ok: true };
        },
    );
}
