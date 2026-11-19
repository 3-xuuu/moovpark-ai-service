import { and, asc, count, desc, eq, isNull, or, sql as dsql } from "drizzle-orm";
import { db } from "../db/client.js";
import { aiCreditEvents, aiCreditReservations, chats, messages, piiVault, tenantSettings, usageDaily } from "../db/schema.js";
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

export async function bumpUsage(p: { rootId: number; day: string; usage: Usage; costUsd: number; unanswered: boolean; ungrounded?: boolean }): Promise<void> {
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
            ungrounded: p.ungrounded ? 1 : 0,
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
                ungrounded: dsql`${usageDaily.ungrounded} + ${p.ungrounded ? 1 : 0}`,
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

/**
 * Namespace khoá advisory — tách credit khỏi mọi thứ khác có thể cũng khoá theo
 * rootId sau này. Trùng namespace = hai tính năng khác nhau chặn lẫn nhau.
 */
export const CREDIT_LOCK_NS = 4711;

export type ReserveResult =
    | { ok: true; reservationId: number }
    | { ok: false; used: number };

/**
 * Giữ trước `credits` cho 1 hành động sắp chạy — ATOMIC theo root.
 *
 * WHY `pg_advisory_xact_lock` chứ không chỉ một câu INSERT có điều kiện?
 *   READ COMMITTED cho hai transaction song song cùng ĐỌC được số dư cũ trước khi
 *   bên nào commit, nên "INSERT ... WHERE tổng + n <= trần" vẫn lọt cả hai. Khoá
 *   advisory theo rootId ép chúng xếp hàng đúng trong khoảng quyết định, và tự nhả
 *   khi transaction kết thúc — không có đường quên unlock.
 *
 * WHY khoá theo ROOT chứ không khoá bảng: hai tenant khác nhau không việc gì phải
 *   chờ nhau. Khoá bảng sẽ biến mọi lượt chat của toàn hệ thống thành hàng đợi một
 *   làn.
 *
 * `limit` < 0 = không giới hạn → vẫn ghi reservation để commit có đường về, nhưng
 * không so trần.
 */
export async function reserveCredits(p: {
    rootId: number;
    partnerId: number;
    purpose: string;
    credits: number;
    day: string;
    monthStart: string;
    limit: number;
    ttlMs: number;
    topupCredits?: number;
}): Promise<ReserveResult> {
    return db.transaction(async (tx) => {
        await tx.execute(dsql`SELECT pg_advisory_xact_lock(${CREDIT_LOCK_NS}, ${p.rootId})`);

        // Đã tiêu + đang giữ. Reservation hết hạn bị loại NGAY ở đây, không chờ job dọn.
        const spent = await tx
            .select({ n: dsql<number>`COALESCE(SUM(${aiCreditEvents.credits} - ${aiCreditEvents.topupCredits}), 0)::int` })
            .from(aiCreditEvents)
            .where(and(eq(aiCreditEvents.rootId, p.rootId), dsql`${aiCreditEvents.day} >= ${p.monthStart}::date`));
        const held = await tx
            .select({ n: dsql<number>`COALESCE(SUM(${aiCreditReservations.credits} - ${aiCreditReservations.topupCredits}), 0)::int` })
            .from(aiCreditReservations)
            .where(
                and(
                    eq(aiCreditReservations.rootId, p.rootId),
                    dsql`${aiCreditReservations.day} >= ${p.monthStart}::date`,
                    dsql`${aiCreditReservations.expiresAt} > now()`,
                ),
            );
        const used = (spent[0]?.n ?? 0) + (held[0]?.n ?? 0);
        const subscriptionCredits = p.credits - (p.topupCredits ?? 0);
        // Lượt trả TOÀN BỘ bằng top-up không tiêu gì của gói → không so trần gói. Trước đây vẫn so,
        // nên tenant đã vượt trần (grace 10% / index KB không qua gate) mua top-up vẫn bị chặn
        // (review 2026-09-25 P0-7).
        if (p.limit >= 0 && subscriptionCredits > 0 && used + subscriptionCredits > p.limit) return { ok: false, used };

        const r = await tx
            .insert(aiCreditReservations)
            .values({
                rootId: p.rootId,
                partnerId: p.partnerId,
                purpose: p.purpose,
                credits: p.credits,
                topupCredits: p.topupCredits ?? 0,
                day: p.day,
                expiresAt: new Date(Date.now() + p.ttlMs),
            })
            .returning({ id: aiCreditReservations.id });
        return { ok: true, reservationId: r[0]!.id };
    });
}

/**
 * Chốt: xoá phần đang giữ, ghi số THẬT vào sổ — trong CÙNG 1 transaction.
 *
 * Tách 2 transaction sẽ có cửa sổ mà reservation đã nhả nhưng sổ chưa ghi: một lượt
 * khác chen vào đúng lúc đó sẽ thấy số dư cao hơn thực tế.
 */
export async function commitReservation(
    reservationId: number,
    event: {
        rootId: number;
        partnerId: number;
        chatId?: string | null;
        purpose: CreditPurpose;
        credits: number;
        costUsd: number;
        day: string;
        shape?: Record<string, unknown> | null;
        /** Giữ charge + refund thành 2 dòng audit, nhưng tổng credit ròng bằng 0. */
        refundReason?: "answered_false";
        topupCredits?: number;
    },
): Promise<void> {
    await db.transaction(async (tx) => {
        await tx.delete(aiCreditReservations).where(eq(aiCreditReservations.id, reservationId));
        if (event.credits !== 0) {
            await tx.insert(aiCreditEvents).values({
                rootId: event.rootId,
                partnerId: event.partnerId,
                chatId: event.chatId ?? null,
                purpose: event.purpose,
                credits: event.credits,
                topupCredits: event.topupCredits ?? 0,
                costUsd: String(event.costUsd),
                day: event.day,
                shape: event.shape ?? null,
            });
            if (event.refundReason) {
                await tx.insert(aiCreditEvents).values({
                    rootId: event.rootId,
                    partnerId: event.partnerId,
                    chatId: event.chatId ?? null,
                    purpose: event.purpose,
                    credits: -event.credits,
                    topupCredits: -(event.topupCredits ?? 0),
                    costUsd: "0",
                    day: event.day,
                    shape: { refundReason: event.refundReason },
                });
            }
        }
    });
}

/** Nhả phần đang giữ khi hành động hỏng — không ghi sổ, khách không bị tính tiền. */
export async function releaseReservation(reservationId: number): Promise<void> {
    await db.delete(aiCreditReservations).where(eq(aiCreditReservations.id, reservationId));
}

/**
 * Số chunk KB đã THỰC SỰ embed trong tháng của 1 root — nguồn cho trần §2.1.
 *
 * WHY đọc từ `shape->>'embedded'` chứ không từ `credits`: credits đã làm tròn lên
 * theo bậc 50 nên suy ngược ra chunk sẽ sai tới 49 đơn vị mỗi dòng.
 *
 * WHY đếm chunk ĐÃ EMBED chứ không phải tổng chunk: phần cache hit không tạo ra
 * công việc embedding nào, nên tính nó vào trần là phạt khách vì re-upload tài liệu
 * gần như không đổi — đúng hành vi ta muốn khuyến khích.
 *
 * RÀNG BUỘC: `shape.embedded` ở đây là dữ liệu NGHIỆP VỤ, không phải chẩn đoán.
 * Đổi tên/bỏ field đó trong kb/index.ts là làm trần ngừng hoạt động một cách im lặng.
 */
export async function monthlyKbChunks(rootId: number, monthStart: string): Promise<number> {
    const r = await db
        .select({ n: dsql<number>`COALESCE(SUM((${aiCreditEvents.shape} ->> 'embedded')::int), 0)::int` })
        .from(aiCreditEvents)
        .where(
            and(
                eq(aiCreditEvents.rootId, rootId),
                eq(aiCreditEvents.purpose, "kb_index"),
                dsql`${aiCreditEvents.day} >= ${monthStart}::date`,
            ),
        );
    return r[0]?.n ?? 0;
}

/** Credit đang GIỮ của 1 root trong tháng (chỉ reservation còn hạn). */
export async function heldCredits(rootId: number, monthStart: string): Promise<number> {
    const r = await db
        .select({ n: dsql<number>`COALESCE(SUM(${aiCreditReservations.credits} - ${aiCreditReservations.topupCredits}), 0)::int` })
        .from(aiCreditReservations)
        .where(
            and(
                eq(aiCreditReservations.rootId, rootId),
                dsql`${aiCreditReservations.day} >= ${monthStart}::date`,
                dsql`${aiCreditReservations.expiresAt} > now()`,
            ),
        );
    return r[0]?.n ?? 0;
}

/** Dọn reservation quá hạn. Chỉ để bảng khỏi phình — tính số dư đã tự loại chúng. */
export async function purgeExpiredReservations(): Promise<number> {
    const r = await db.delete(aiCreditReservations).where(dsql`${aiCreditReservations.expiresAt} <= now()`).returning({ id: aiCreditReservations.id });
    return r.length;
}

/** Tổng credit đã tiêu trong tháng theo root — nguồn cho balance + gate. */
export async function monthlyCredits(rootId: number, monthStart: string): Promise<number> {
    const r = await db
        .select({ n: dsql<number>`COALESCE(SUM(${aiCreditEvents.credits} - ${aiCreditEvents.topupCredits}), 0)::int` })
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
function chatScope(partnerId: number, mode: "live" | "sandbox") {
    return and(or(eq(chats.rootId, partnerId), eq(chats.partnerId, partnerId)),
        eq(chats.mode, mode), isNull(chats.deletedAt));
}

export async function listChats(partnerId: number, mode: "live" | "sandbox", limit = 200) {
    return db
        .select({
            chat_id: chats.id,
            partner_id: chats.partnerId,
            customer_id: chats.customerId,
            title: chats.title,
            last_message: chats.lastMessage,
            updated_at: chats.updatedAt,
            lead_id: chats.leadId,
        })
        .from(chats)
        .where(chatScope(partnerId, mode))
        .orderBy(desc(chats.updatedAt))
        .limit(limit);
}

/** TC-G-08: stable page/limit page of live or sandbox conversations, newest first. */
export async function listChatsPage(partnerId: number, mode: "live" | "sandbox", limit: number, offset: number) {
    const rows = await db
        .select({
            chat_id: chats.id,
            partner_id: chats.partnerId,
            customer_id: chats.customerId,
            title: chats.title,
            last_message: chats.lastMessage,
            updated_at: chats.updatedAt,
            lead_id: chats.leadId,
        })
        .from(chats)
        .where(chatScope(partnerId, mode))
        .orderBy(desc(chats.updatedAt))
        .limit(limit)
        .offset(offset);
    const [total] = await db.select({ n: count() }).from(chats).where(chatScope(partnerId, mode));
    return { items: rows, total: Number(total?.n ?? 0) };
}

export async function renameChat(partnerId: number, chatId: string, title: string): Promise<boolean> {
    const r = await db.update(chats).set({ title, updatedAt: new Date() })
        .where(and(eq(chats.id, chatId),
            or(eq(chats.rootId, partnerId), eq(chats.partnerId, partnerId)),
            isNull(chats.deletedAt)))
        .returning({ id: chats.id });
    return r.length > 0;
}

/** TC-G-08: hide live chats older than the configured retention window (soft delete). */
export async function purgeExpiredChats(days: number): Promise<number> {
    if (days <= 0) return 0;
    const r = await db.update(chats).set({ deletedAt: new Date() })
        .where(and(isNull(chats.deletedAt),
            dsql`${chats.createdAt} < CURRENT_TIMESTAMP - make_interval(days => ${days})`))
        .returning({ id: chats.id });
    return r.length;
}

/** Soft delete keeps the transcript available to data-protection audits until retention purges it. */
export async function softDeleteChat(partnerId: number, chatId: string): Promise<boolean> {
    const r = await db.update(chats).set({ deletedAt: new Date() })
        .where(and(eq(chats.id, chatId),
            or(eq(chats.rootId, partnerId), eq(chats.partnerId, partnerId)),
            isNull(chats.deletedAt)))
        .returning({ id: chats.id });
    return r.length > 0;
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

/**
 * Chat này đã đặt học thử THÀNH CÔNG chưa: một lượt trước tool book_trial trả `<data type="trial_booking">`. Lỗi trả
 * `<data type="error">` nên không khớp. Mỗi lead một lượt học thử, nên sau khi đặt xong server thôi nhắc đặt tiếp.
 */
export async function hasBookedTrial(chatId: string): Promise<boolean> {
    const r = await db
        .select({ id: messages.id })
        .from(messages)
        .where(
            and(
                eq(messages.chatId, chatId),
                eq(messages.role, "assistant"),
                dsql`jsonb_path_exists(${messages.toolCalls}, ${'$[*] ? (@.name like_regex "^book_trial" && @.result like_regex "trial_booking")'}::jsonpath)`,
            ),
        )
        .limit(1);
    return r.length > 0;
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
