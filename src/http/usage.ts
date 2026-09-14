import type { FastifyInstance } from "fastify";
import { and, desc, eq, gte, lte, sql as dsql } from "drizzle-orm";
import { db } from "../db/client.js";
import { chatFeedback, chats, messages, usageDaily } from "../db/schema.js";
import { requireServiceKey } from "./auth.js";

/**
 * Usage / observability (plan §16.7) — BE gọi, gate service-key.
 *   GET /api/usage/:rootId?from=yyyy-MM-dd&to=yyyy-MM-dd → theo ngày + tổng + CSAT + top câu chưa trả lời
 *   GET /api/usage?from&to                                → tổng theo root (SYSTEM_ADMIN)
 * Đọc usage_daily (đã gộp), không quét messages — trừ unanswered lấy từ messages.meta (giới hạn 20).
 */

function range(q: { from?: string; to?: string }) {
    const today = new Date().toISOString().slice(0, 10);
    const d30 = new Date(Date.now() - 29 * 86400_000).toISOString().slice(0, 10);
    const ok = (s?: string) => (s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null);
    return { from: ok(q.from) ?? d30, to: ok(q.to) ?? today };
}

export function registerUsageRoutes(app: FastifyInstance) {
    app.get<{ Params: { rootId: string }; Querystring: { from?: string; to?: string } }>("/api/usage/:rootId", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        const rootId = Number(req.params.rootId);
        const { from, to } = range(req.query);
        const days = await db
            .select()
            .from(usageDaily)
            .where(and(eq(usageDaily.rootId, rootId), gte(usageDaily.day, from), lte(usageDaily.day, to)))
            .orderBy(usageDaily.day);
        const total = days.reduce(
            (a, d) => ({
                turns: a.turns + d.turns,
                tokensIn: a.tokensIn + d.tokensIn,
                cachedTokens: a.cachedTokens + d.cachedTokens,
                tokensOut: a.tokensOut + d.tokensOut,
                costUsd: a.costUsd + Number(d.costUsd),
                unanswered: a.unanswered + d.unanswered,
                leads: a.leads + d.leads,
            }),
            { turns: 0, tokensIn: 0, cachedTokens: 0, tokensOut: 0, costUsd: 0, unanswered: 0, leads: 0 },
        );
        // CSAT: thumbs trong khoảng ngày, join chat theo partner (root hoặc zone — chats.partner_id là node widget).
        const fb = await db
            .select({ thumbs: chatFeedback.thumbs, n: dsql<number>`count(*)::int` })
            .from(chatFeedback)
            .innerJoin(chats, eq(chats.id, chatFeedback.chatId))
            .where(and(eq(chats.partnerId, rootId), dsql`${chatFeedback.createdAt}::date BETWEEN ${from}::date AND ${to}::date`))
            .groupBy(chatFeedback.thumbs);
        const up = fb.find((x) => x.thumbs === "up")?.n ?? 0;
        const down = fb.find((x) => x.thumbs === "down")?.n ?? 0;
        // Câu chưa trả lời được: message user ngay trước assistant có meta.answered=false.
        const unanswered = await db
            .select({ content: messages.content, at: messages.createdAt })
            .from(messages)
            .innerJoin(chats, eq(chats.id, messages.chatId))
            .where(
                and(
                    eq(chats.partnerId, rootId),
                    eq(messages.role, "user"),
                    // Bỏ lời chào/1-2 từ ("hi", "ok") — không phải câu hỏi cần bổ sung FAQ.
                    dsql`length(${messages.content}) >= 12`,
                    dsql`${messages.createdAt}::date BETWEEN ${from}::date AND ${to}::date`,
                    dsql`EXISTS (SELECT 1 FROM messages a WHERE a.chat_id = ${messages.chatId} AND a.role = 'assistant'
                          AND a.id > ${messages.id} AND (a.meta->>'answered') = 'false'
                          AND NOT EXISTS (SELECT 1 FROM messages b WHERE b.chat_id = a.chat_id AND b.id > ${messages.id} AND b.id < a.id))`,
                ),
            )
            .orderBy(desc(messages.createdAt))
            .limit(20);
        return {
            rootId,
            from,
            to,
            total: { ...total, costUsd: Math.round(total.costUsd * 1e4) / 1e4, cacheHitRate: total.tokensIn ? Math.round((total.cachedTokens / total.tokensIn) * 1000) / 10 : 0 },
            days: days.map((d) => ({ ...d, costUsd: Number(d.costUsd) })),
            csat: { up, down, score: up + down ? Math.round((up / (up + down)) * 1000) / 10 : null },
            unanswered: unanswered.map((u) => ({ question: u.content, at: u.at })),
        };
    });

    app.get<{ Querystring: { from?: string; to?: string } }>("/api/usage", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        const { from, to } = range(req.query);
        const rows = await db
            .select({
                rootId: usageDaily.rootId,
                turns: dsql<number>`sum(${usageDaily.turns})::int`,
                tokensIn: dsql<number>`sum(${usageDaily.tokensIn})::int`,
                cachedTokens: dsql<number>`sum(${usageDaily.cachedTokens})::int`,
                tokensOut: dsql<number>`sum(${usageDaily.tokensOut})::int`,
                costUsd: dsql<number>`round(sum(${usageDaily.costUsd})::numeric, 4)::float`,
                unanswered: dsql<number>`sum(${usageDaily.unanswered})::int`,
                leads: dsql<number>`sum(${usageDaily.leads})::int`,
            })
            .from(usageDaily)
            .where(and(gte(usageDaily.day, from), lte(usageDaily.day, to)))
            .groupBy(usageDaily.rootId)
            .orderBy(dsql`sum(${usageDaily.costUsd}) desc`);
        return { from, to, roots: rows };
    });
}
