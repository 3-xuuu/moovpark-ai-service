import type { FastifyInstance } from "fastify";
import { and, desc, eq, gte, lte, sql as dsql } from "drizzle-orm";
import { db } from "../db/client.js";
import { aiCreditEvents, chatFeedback, chats, messages, usageDaily } from "../db/schema.js";
import * as repo from "../repo/chats.js";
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
    /**
     * GET /api/credits/:rootId → phần TIÊU THỤ của ví credit tháng này.
     *
     * Cố ý KHÔNG trả `granted`/`remaining`: hạn mức được cấp nằm ở BE
     * (plan_limits + ai_addon_subscriptions), ai-service không biết và KHÔNG NÊN
     * biết. Trả một con số "remaining" tính từ dữ liệu mình không sở hữu là tạo ra
     * nguồn sự thật thứ hai — đúng thứ sẽ lệch với hoá đơn.
     *
     * `held` = phần đang giữ cho lượt đang chạy dở (reservation còn hạn). Phải cộng
     * vào khi hiển thị, nếu không khách thấy số dư cao hơn thực tế rồi bấm và bị chặn.
     */
    app.get<{ Params: { rootId: string }; Querystring: { monthStart?: string } }>("/api/credits/:rootId", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        const rootId = Number(req.params.rootId);
        if (!Number.isFinite(rootId)) return reply.code(400).send({ error: "rootId invalid" });

        // BE owns the tenant timezone. Do not derive the billing month from this
        // service's UTC clock near a local month boundary.
        const monthStart = req.query.monthStart;
        if (!monthStart || !/^\d{4}-\d{2}-\d{2}$/.test(monthStart)) {
            return reply.code(400).send({ error: "monthStart must be yyyy-MM-dd" });
        }
        const [spent, held, kbChunksUsed] = await Promise.all([
            repo.monthlyCredits(rootId, monthStart),
            repo.heldCredits(rootId, monthStart),
            repo.monthlyKbChunks(rootId, monthStart),
        ]);

        // Phân rã theo mục đích — để admin trả lời được "cái gì đang ăn hết credit".
        const byPurpose = await db
            .select({
                purpose: aiCreditEvents.purpose,
                credits: dsql<number>`COALESCE(SUM(${aiCreditEvents.credits} - ${aiCreditEvents.topupCredits}), 0)::int`,
                costUsd: dsql<number>`COALESCE(SUM(${aiCreditEvents.costUsd}), 0)::float8`,
            })
            .from(aiCreditEvents)
            .where(and(eq(aiCreditEvents.rootId, rootId), dsql`${aiCreditEvents.day} >= ${monthStart}::date`))
            .groupBy(aiCreditEvents.purpose);

        // Chi nhánh tiêu nhiều nhất — câu hỏi đầu tiên của mọi chuỗi nhiều cơ sở.
        const byPartner = await db
            .select({
                partnerId: aiCreditEvents.partnerId,
                credits: dsql<number>`COALESCE(SUM(${aiCreditEvents.credits} - ${aiCreditEvents.topupCredits}), 0)::int`,
            })
            .from(aiCreditEvents)
            .where(and(eq(aiCreditEvents.rootId, rootId), dsql`${aiCreditEvents.day} >= ${monthStart}::date`))
            .groupBy(aiCreditEvents.partnerId)
            .orderBy(dsql`2 DESC`)
            .limit(10);

        return { rootId, monthStart, spent, held, used: spent + held, kbChunksUsed, byPurpose, byPartner };
    });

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
                ungrounded: a.ungrounded + d.ungrounded,
            }),
            { turns: 0, tokensIn: 0, cachedTokens: 0, tokensOut: 0, costUsd: 0, unanswered: 0, leads: 0, ungrounded: 0 },
        );
        // CSAT: thumbs trong khoảng ngày, join chat theo partner (root hoặc zone — chats.partner_id là node widget).
        const fb = await db
            .select({ thumbs: chatFeedback.thumbs, n: dsql<number>`count(*)::int` })
            .from(chatFeedback)
            .innerJoin(chats, eq(chats.id, chatFeedback.chatId))
            .where(and(eq(chats.rootId, rootId), dsql`${chatFeedback.createdAt}::date BETWEEN ${from}::date AND ${to}::date`))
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
                    // rootId (không phải partnerId): chat ở chi nhánh có partner_id = node chi nhánh → trước đây bị bỏ sót (P2-6).
                    eq(chats.rootId, rootId),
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
                ungrounded: dsql<number>`sum(${usageDaily.ungrounded})::int`,
            })
            .from(usageDaily)
            .where(and(gte(usageDaily.day, from), lte(usageDaily.day, to)))
            .groupBy(usageDaily.rootId)
            .orderBy(dsql`sum(${usageDaily.costUsd}) desc`);
        return { from, to, roots: rows };
    });
}
