import type { FastifyInstance } from "fastify";
import { and, desc, eq, gte, lte, lt } from "drizzle-orm";
import { db } from "../db/client.js";
import { aiCreditEvents } from "../db/schema.js";
import { requireServiceKey } from "./auth.js";

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Cursor-paginated tenant ledger. Cost/shape stay internal and are never exposed here. */
export function registerCreditLedgerRoutes(app: FastifyInstance) {
    app.get<{
        Params: { rootId: string };
        Querystring: { from?: string; to?: string; cursor?: string; limit?: string };
    }>("/api/credits/:rootId/ledger", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        const rootId = Number(req.params.rootId);
        if (!Number.isInteger(rootId) || rootId <= 0) return reply.code(400).send({ error: "rootId invalid" });

        const from = req.query.from;
        const to = req.query.to;
        if ((from && !ISO_DAY.test(from)) || (to && !ISO_DAY.test(to))) {
            return reply.code(400).send({ error: "from/to must be yyyy-MM-dd" });
        }
        const cursor = req.query.cursor ? Number(req.query.cursor) : null;
        if (cursor !== null && (!Number.isInteger(cursor) || cursor <= 0)) {
            return reply.code(400).send({ error: "cursor invalid" });
        }
        const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 30));
        const filters = [eq(aiCreditEvents.rootId, rootId)];
        if (from) filters.push(gte(aiCreditEvents.day, from));
        if (to) filters.push(lte(aiCreditEvents.day, to));
        if (cursor !== null) filters.push(lt(aiCreditEvents.id, cursor));

        const rows = await db
            .select({
                id: aiCreditEvents.id,
                partnerId: aiCreditEvents.partnerId,
                chatId: aiCreditEvents.chatId,
                purpose: aiCreditEvents.purpose,
                credits: aiCreditEvents.credits,
                day: aiCreditEvents.day,
                createdAt: aiCreditEvents.createdAt,
            })
            .from(aiCreditEvents)
            .where(and(...filters))
            .orderBy(desc(aiCreditEvents.id))
            .limit(limit + 1);

        const hasMore = rows.length > limit;
        const items = hasMore ? rows.slice(0, limit) : rows;
        return { items, nextCursor: hasMore ? String(items[items.length - 1]!.id) : null };
    });
}
