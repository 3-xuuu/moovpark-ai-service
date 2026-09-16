import { and, asc, desc, eq, or, sql as dsql } from "drizzle-orm";
import { db } from "../db/client.js";
import { aiCreditEvents, chats, messages, piiVault, tenantSettings, usageDaily } from "../db/schema.js";
import type { CreditPurpose } from "../llm/credits.js";
import type { Usage } from "../llm/cost.js";
import { decryptPii, encryptPii, type PiiMap } from "../chat/pii.js";

/** Mọi query scope partner_id (CLAUDE.md bất biến). */

export type ChatRow = typeof chats.$inferSelect;

/** chat_id đã thuộc (partner, customer, mode) khác — không đọc, không xoá. */
export class ChatConflict extends Error {
    constructor(chatId: string) {
        super(`chat ${chatId} belongs to another owner`);
    }
}

export async function getChat(chatId: string): Promise<ChatRow | null> {
    const r = await db.select().from(chats).where(eq(chats.id, chatId)).limit(1);
    return r[0] ?? null;
}

export async function getOrCreateChat(p: {
    chatId: string;
    partnerId: number;
    rootId: number;
    customerId: number;
    lang: string | null;
    mode: "live" | "sandbox";
}): Promise<ChatRow> {
    const existing = await getChat(p.chatId);
    if (existing) {
        // chat_id do client đặt → phải khớp ĐỦ (partner, customer, mode) mới là chủ chat. Trước đây
        // khác partner thì DELETE chat cũ, khác customer vẫn trả chat cũ → ai đoán/lấy được chat_id là
        // xoá hoặc đọc chéo lịch sử + vault (audit 2026-09-15 P0-2). Giờ: không bao giờ xoá; lệch → 409,
        // WS trả stop{chat_conflict} để widget tự cấp id mới.
        if (existing.partnerId === p.partnerId && existing.customerId === p.customerId && existing.mode === p.mode) return existing;
        throw new ChatConflict(p.chatId);
    }
    // 2 lượt generate gần như đồng thời trên chat mới → race insert; onConflictDoNothing + đọc lại.
    const r = await db
        .insert(chats)
        .values({ id: p.chatId, partnerId: p.partnerId, rootId: p.rootId, customerId: p.customerId, lang: p.lang, mode: p.mode, leadState: {} })
        .onConflictDoNothing()
        .returning();
    return r[0] ?? (await getChat(p.chatId))!;
}

export async function loadHistory(chatId: string, limit: number): Promise<{ role: "user" | "assistant"; content: string }[]> {
    const rows = await db
        .select({ role: messages.role, content: messages.content })
        .from(messages)
        .where(and(eq(messages.chatId, chatId), dsql`${messages.role} IN ('user','assistant')`))
        .orderBy(desc(messages.id))
        .limit(limit);
    return rows.reverse().map((r) => ({ role: r.role as "user" | "assistant", content: r.content }));
}

export async function saveTurn(p: {
    chatId: string;
    userContent: string;
    assistantContent: string;
    meta: unknown;
    toolCalls?: unknown;
    promptVersion: string;
    usage: Usage;
    costUsd: number;
    latencyMs: number;
    ttftMs: number | null;
    leadState: Record<string, unknown>;
    lastMessage: string;
}): Promise<void> {
    await db.transaction(async (tx) => {
        await tx.insert(messages).values({ chatId: p.chatId, role: "user", content: p.userContent });
        await tx.insert(messages).values({
            chatId: p.chatId,
            role: "assistant",
            content: p.assistantContent,
            meta: p.meta ?? null,
            toolCalls: p.toolCalls ?? null,
            promptVersion: p.promptVersion,
            tokensIn: p.usage.promptTokens,
            cachedTokens: p.usage.cachedTokens,
            tokensOut: p.usage.completionTokens,
            costUsd: String(p.costUsd),
            latencyMs: p.latencyMs,
            ttftMs: p.ttftMs,
        });
        await tx
            .update(chats)
            .set({ leadState: p.leadState, lastMessage: p.lastMessage.slice(0, 500), updatedAt: new Date() })
            .where(eq(chats.id, p.chatId));
    });
}

export async function bumpUsage(p: { rootId: number; day: string; usage: Usage; costUsd: number; unanswered: boolean }): Promise<void> {
    await db
        .insert(usageDaily)
        .values({
            rootId: p.rootId,
            day: p.day,
            turns: 1,
            tokensIn: p.usage.promptTokens,
            cachedTokens: p.usage.cachedTokens,
            tokensOut: p.usage.completionTokens,
            costUsd: String(p.costUsd),
            unanswered: p.unanswered ? 1 : 0,
        })
        .onConflictDoUpdate({
            target: [usageDaily.rootId, usageDaily.day],
            set: {
                turns: dsql`${usageDaily.turns} + 1`,
                tokensIn: dsql`${usageDaily.tokensIn} + ${p.usage.promptTokens}`,
                cachedTokens: dsql`${usageDaily.cachedTokens} + ${p.usage.cachedTokens}`,
                tokensOut: dsql`${usageDaily.tokensOut} + ${p.usage.completionTokens}`,
                costUsd: dsql`${usageDaily.costUsd} + ${String(p.costUsd)}`,
                unanswered: dsql`${usageDaily.unanswered} + ${p.unanswered ? 1 : 0}`,
            },
        });
}

/**
 * Ghi 1 dòng sổ credit (AI_ADDON_PRICING_PLAN §3.2). Append-only — KHÔNG update,
 * KHÔNG xoá: refund phải là dòng credit âm để giữ được dấu vết tranh chấp.
 *
 * Cố ý KHÔNG throw ra ngoài: giai đoạn này chỉ ghi nhận, chưa chặn ai. Sổ hỏng thì
 * mất số liệu — chấp nhận được; còn để nó làm đổ lượt chat của phụ huynh thì không.
 * Khi bật enforcement (reserve/commit) thì đường ghi đó PHẢI throw, không dùng hàm này.
 */
export async function recordCreditEvent(p: {
    rootId: number;
    partnerId: number;
    chatId?: string | null;
    purpose: CreditPurpose;
    credits: number;
    costUsd: number;
    day: string;
    shape?: Record<string, unknown> | null;
}): Promise<void> {
    await db.insert(aiCreditEvents).values({
        rootId: p.rootId,
        partnerId: p.partnerId,
        chatId: p.chatId ?? null,
        purpose: p.purpose,
        credits: p.credits,
        costUsd: String(p.costUsd),
        day: p.day,
        shape: p.shape ?? null,
    });
}

/** Tổng credit đã tiêu trong tháng theo root — nguồn cho balance + gate. */
export async function monthlyCredits(rootId: number, monthStart: string): Promise<number> {
    const r = await db
        .select({ n: dsql<number>`COALESCE(SUM(${aiCreditEvents.credits}), 0)::int` })
        .from(aiCreditEvents)
        .where(and(eq(aiCreditEvents.rootId, rootId), dsql`${aiCreditEvents.day} >= ${monthStart}::date`));
    return r[0]?.n ?? 0;
}

/** Tổng lượt tháng hiện tại theo root (quota, plan §12). */
export async function monthlyTurns(rootId: number, monthStart: string): Promise<number> {
    const r = await db
        .select({ n: dsql<number>`COALESCE(SUM(${usageDaily.turns}), 0)::int` })
        .from(usageDaily)
        .where(and(eq(usageDaily.rootId, rootId), dsql`${usageDaily.day} >= ${monthStart}::date`));
    return r[0]?.n ?? 0;
}

// ── REST history (contract §4.2) ─────────────────────────────────────────────

export async function messagesForCustomerChat(partnerId: number, customerId: number, chatId: string) {
    const c = await getChat(chatId);
    if (!c || c.partnerId !== partnerId || c.customerId !== customerId) return null;
    return publicMessages(chatId);
}

/** Admin: partnerId truyền vào là ROOT (BE ép) hoặc chính node — cả hai đều được xem. */
export async function messagesForPartnerChat(partnerId: number, chatId: string) {
    const c = await getChat(chatId);
    if (!c || (c.partnerId !== partnerId && c.rootId !== partnerId)) return null;
    return publicMessages(chatId);
}

async function publicMessages(chatId: string) {
    const rows = await db
        .select({ role: messages.role, content: messages.content })
        .from(messages)
        .where(and(eq(messages.chatId, chatId), dsql`${messages.role} IN ('user','assistant')`))
        .orderBy(asc(messages.id));
    return rows;
}

/** Admin list theo ROOT (gồm chat của mọi zone) — hoặc đúng node nếu caller là zone. */
export async function listChats(partnerId: number, mode: "live" | "sandbox", limit = 200) {
    return db
        .select({
            chat_id: chats.id,
            partner_id: chats.partnerId,
            customer_id: chats.customerId,
            last_message: chats.lastMessage,
            updated_at: chats.updatedAt,
            lead_id: chats.leadId,
        })
        .from(chats)
        .where(and(or(eq(chats.rootId, partnerId), eq(chats.partnerId, partnerId)), eq(chats.mode, mode)))
        .orderBy(desc(chats.updatedAt))
        .limit(limit);
}

/** B7 — quyền xoá (NĐ13/PDPA): xoá mọi chat của customer trong partner. */
export async function deleteCustomerChats(partnerId: number, customerId: number): Promise<number> {
    const r = await db
        .delete(chats)
        .where(and(or(eq(chats.partnerId, partnerId), eq(chats.rootId, partnerId)), eq(chats.customerId, customerId)))
        .returning({ id: chats.id });
    return r.length;
}

// ── Tenant settings ──────────────────────────────────────────────────────────

export async function getTenantSettings(partnerId: number) {
    const r = await db.select().from(tenantSettings).where(eq(tenantSettings.partnerId, partnerId)).limit(1);
    return r[0] ?? null;
}

// ── PII vault ────────────────────────────────────────────────────────────────

export async function loadPiiMap(chatId: string): Promise<PiiMap> {
    const rows = await db.select().from(piiVault).where(eq(piiVault.chatId, chatId));
    const m: PiiMap = new Map();
    for (const r of rows) {
        try {
            m.set(r.ref, decryptPii(r.cipher));
        } catch {
            /* key đổi → bỏ ref này */
        }
    }
    return m;
}

export async function savePiiRefs(chatId: string, added: PiiMap): Promise<void> {
    if (added.size === 0) return;
    await db
        .insert(piiVault)
        .values([...added].map(([ref, v]) => ({ chatId, ref, cipher: encryptPii(v) })))
        .onConflictDoNothing();
}

// ── Side-effect từ tool ──────────────────────────────────────────────────────

export async function markLead(chatId: string, leadId: number): Promise<void> {
    await db.update(chats).set({ leadId, updatedAt: new Date() }).where(eq(chats.id, chatId));
}

export async function markHandoff(chatId: string): Promise<void> {
    await db.update(chats).set({ handoffAt: new Date(), updatedAt: new Date() }).where(eq(chats.id, chatId));
}

export async function bumpLeads(rootId: number, day: string): Promise<void> {
    await db
        .insert(usageDaily)
        .values({ rootId, day, leads: 1 })
        .onConflictDoUpdate({ target: [usageDaily.rootId, usageDaily.day], set: { leads: dsql`${usageDaily.leads} + 1` } });
}
