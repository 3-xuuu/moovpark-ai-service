import { randomUUID } from "node:crypto";
import { beClient, type Profile } from "../context/be-client.js";
import { chatReserveCeiling, resolveAiLimit, type CreditPurpose } from "../llm/credits.js";
import { logger } from "../logger.js";
import * as repo from "../repo/chats.js";

/**
 * billing/gate — kiểm tra ví credit của 1 root trước khi chạy một hành động tốn tiền.
 *
 * WHY tách khỏi consultant.ts?
 *   → Có HAI đường tiêu credit (chat và nháp báo cáo) và sắp có đường thứ ba (index
 *     KB). Copy luật gate sang từng chỗ là đảm bảo chúng sẽ trôi khỏi nhau: sửa trần
 *     ở một chỗ, quên chỗ kia, và cái quên sẽ chạy MIỄN PHÍ mà không ai thấy — vì
 *     triệu chứng duy nhất là hoá đơn thiếu tiền.
 *
 * `reserveSpend` → `settleSpend` là đường CHÍNH (§3.3): giữ trước theo trần, chạy,
 * rồi chốt số thật. `checkAiCredits` chỉ còn dùng cho các đường chưa biết giá trước
 * khi chạy (index KB — số chunk chỉ biết sau khi extract).
 */

export interface GateResult {
    allowed: boolean;
    /** -1 = không giới hạn · 0 = tắt · >0 = trần. */
    limit: number;
    used: number;
    unit: "credits" | "turns";
}

/** Mốc đầu tháng theo ngày của tenant — phải khớp `day` ghi vào sổ, nếu không tổng lệch. */
export function monthStartOf(today: string): string {
    return `${today.slice(0, 7)}-01`;
}

/** BE owns billing semantics; fallback preserves compatibility during rolling deploys. */
export function creditPeriodStartOf(today: string, profile?: Pick<Profile, "aiCreditPeriodStart">): string {
    const start = profile?.aiCreditPeriodStart;
    return start && /^\d{4}-\d{2}-\d{2}$/.test(start) ? start : monthStartOf(today);
}

/**
 * @param profile Truyền vào nếu caller đã có (chat đã fetch tenant block rồi) để khỏi
 *   gọi BE lần hai. Không có thì tự lấy — `beClient.profile` có cache nên vẫn rẻ.
 */
export async function checkAiCredits(
    rootId: number,
    today: string,
    profile?: Pick<Profile, "aiMonthlyCredits" | "aiMonthlyTurns" | "aiCreditPeriodStart">,
): Promise<GateResult> {
    const p = profile ?? (await beClient.profile(rootId));
    const { unit, limit } = resolveAiLimit(p);
    if (limit < 0) return { allowed: true, limit, used: 0, unit };

    const monthStart = creditPeriodStartOf(today, p);
    const used = unit === "credits"
        ? await repo.monthlyCredits(rootId, monthStart)
        : await repo.monthlyTurns(rootId, monthStart);
    return { allowed: used < limit, limit, used, unit };
}

/**
 * Ghi 1 dòng sổ, nuốt lỗi.
 *
 * WHY nuốt: sổ hỏng thì mất số liệu — chấp nhận được. Để nó làm đổ một bản nháp báo
 * cáo mà giáo viên vừa chờ 20 giây thì không. Đánh đổi này CHỈ đúng vì đang là
 * đếm-sau; khi chuyển sang reserve → commit thì đường ghi đó phải throw, vì lúc ấy
 * commit hỏng nghĩa là credit đã giữ mà không bao giờ được hoàn.
 */
export async function recordSpend(p: {
    rootId: number;
    partnerId: number;
    chatId?: string | null;
    purpose: CreditPurpose;
    credits: number;
    costUsd: number;
    day: string;
    shape?: Record<string, unknown> | null;
}): Promise<void> {
    try {
        await repo.recordCreditEvent(p);
    } catch (e) {
        logger.error({ err: e, rootId: p.rootId, purpose: p.purpose }, "credit event not recorded");
    }
}


/** Handle của một lần giữ chỗ. `null` = không giữ gì (unlimited/không tính tiền). */
export type SpendHandle = {
    reservationId: number;
    topupReference?: string;
    topupReserved?: number;
    subscriptionReserved?: number;
} | null;

export interface ReserveOutcome {
    allowed: boolean;
    handle: SpendHandle;
    limit: number;
    used: number;
    unit: "credits" | "turns";
}

/**
 * Chat được phép vượt tối đa 10% hạn mức, nhưng không quá 500 credit, để bot không
 * tắt đột ngột ngay khi ví vừa chạm đáy. Hạn mức trả về UI vẫn là limit gốc.
 */
export function limitWithChatGrace(limit: number, purpose: "chat" | "report_draft" | "growth_profile" | "churn_explanation" | "satisfaction_classification" | "satisfaction_summary"): number {
    if (limit <= 0 || purpose !== "chat") return limit;
    return limit + Math.min(500, Math.ceil(limit * 0.1));
}

/**
 * Giữ trước theo TRẦN của hành động, trước khi gọi LLM.
 *
 * WHY giữ theo trần rồi hoàn, chứ không tính đúng rồi trừ?
 *   Giá một lượt chat phụ thuộc vào việc nó có cache hit / có RAG / mấy vòng tool —
 *   toàn thứ chỉ biết sau khi chạy xong. Giữ theo trần là cách duy nhất để KHÔNG
 *   BAO GIỜ phục vụ quá phần khách đã mua; phần thừa hoàn lại ngay lúc chốt.
 *
 * Đơn vị `turns` (BE cũ chưa trả credit) KHÔNG giữ chỗ: sổ reservation tính bằng
 * credit, trộn hai đơn vị vào một phép cộng sẽ ra số vô nghĩa. Đường đó giữ nguyên
 * đếm-sau như trước — an toàn vì nó chỉ tồn tại trong cửa sổ deploy lệch.
 */
export async function reserveSpend(p: {
    rootId: number;
    partnerId: number;
    purpose: "chat" | "report_draft" | "growth_profile" | "churn_explanation" | "satisfaction_classification" | "satisfaction_summary";
    today: string;
    profile?: Pick<Profile, "aiMonthlyCredits" | "aiMonthlyTurns" | "aiCreditPeriodStart">;
    /** Trần cần giữ. Mặc định = trần 1 lượt chat. */
    ceiling?: number;
    ttlMs?: number;
}): Promise<ReserveOutcome> {
    const prof = p.profile ?? (await beClient.profile(p.rootId));
    const { unit, limit } = resolveAiLimit(prof);

    if (unit === "turns") {
        const g = await checkAiCredits(p.rootId, p.today, prof);
        return { allowed: g.allowed, handle: null, limit, used: g.used, unit };
    }
    // 0 = AI TẮT với tenant này (BE: admin tắt, hoặc thiếu cấu hình gói → fail-closed), KHÔNG phải
    // "hết credit gói". BE trả aiEnabled=false nên chat đã dừng trước gate; nhưng nháp báo cáo không
    // xem aiEnabled và trước đây rơi xuống nhánh top-up → chat tắt mà báo cáo vẫn trừ top-up
    // (review 2026-09-25). Mọi gói đang bán đều có credit > 0, nên top-up chỉ là phần nạp thêm.
    if (limit === 0) return { allowed: false, handle: null, limit, used: 0, unit };
    if (limit < 0) return { allowed: true, handle: null, limit, used: 0, unit };

    const ceiling = p.ceiling ?? chatReserveCeiling();
    const base = {
        rootId: p.rootId,
        partnerId: p.partnerId,
        purpose: p.purpose,
        credits: ceiling,
        day: p.today,
        monthStart: creditPeriodStartOf(p.today, prof),
        // Paid top-up must be consumed before the free chat grace allowance.
        // Start with the contractual monthly limit, then fall back to grace only
        // when no top-up can cover the deficit.
        limit,
        // TTL 5 phút: dài hơn mọi lượt thật (LLM timeout 20s + retry), ngắn hơn mức
        // để một lượt chết làm nghẽn ví tới hết tháng.
        ttlMs: p.ttlMs ?? 5 * 60_000,
    };
    const r = await repo.reserveCredits(base);
    if (r.ok) return { allowed: true, handle: { reservationId: r.reservationId }, limit, used: 0, unit };

    // Kẹp ở `ceiling`: đã vượt trần thì phần thiếu của LƯỢT NÀY tối đa là cả lượt. Không kẹp thì
    // used 1.100/1.000 → deficit 104 cho 1 lượt 4 credit → vi phạm CHECK topup_credits <= credits
    // (0008) và giữ treo 104 credit top-up bên BE (review 2026-09-25 P0-7).
    const deficit = Math.min(ceiling, Math.max(0, r.used + ceiling - limit));
    if (deficit === 0) return { allowed: false, handle: null, limit, used: r.used, unit };

    const reserveAgainstGrace = async (): Promise<ReserveOutcome> => {
        const graceLimit = limitWithChatGrace(limit, p.purpose);
        if (graceLimit === limit) return { allowed: false, handle: null, limit, used: r.used, unit };
        const grace = await repo.reserveCredits({ ...base, limit: graceLimit });
        return grace.ok
            ? { allowed: true, handle: { reservationId: grace.reservationId }, limit, used: 0, unit }
            : { allowed: false, handle: null, limit, used: grace.used, unit };
    };

    const reference = `ai-${p.rootId}-${randomUUID()}`;
    let topupHeld = false;
    try {
        const topup = await beClient.reserveTopUp(p.rootId, reference, deficit, Math.ceil(base.ttlMs / 1000));
        if (topup.allowed) {
            topupHeld = true;
            const retried = await repo.reserveCredits({ ...base, topupCredits: deficit });
            if (retried.ok) {
                return { allowed: true, handle: { reservationId: retried.reservationId,
                    topupReference: reference, topupReserved: deficit,
                    subscriptionReserved: ceiling - deficit }, limit, used: 0, unit };
            }
        }
    } catch (e) {
        logger.warn({ err: e, rootId: p.rootId }, "top-up credit reserve failed");
    }
    // Top-up không phủ được lượt này → nhả phần đã giữ bên BE ở MỌI nhánh (kể cả khi reserveCredits
    // throw — trước đây nhánh catch bỏ quên, top-up bị giữ tới hết TTL phía BE).
    if (topupHeld) {
        try {
            await beClient.releaseTopUp(reference);
        } catch (e) {
            logger.warn({ err: e, reference }, "top-up release failed — BE tự hết hạn theo TTL");
        }
    }
    return reserveAgainstGrace();
}

/**
 * Chốt số thật: nhả phần giữ + ghi sổ, trong cùng 1 transaction.
 *
 * `handle` null (unlimited / BE cũ) → chỉ ghi sổ. Vẫn ghi để usage/telemetry đầy đủ
 * ngay cả khi tenant không bị trần.
 */
export async function settleSpend(
    handle: SpendHandle,
    event: {
        rootId: number;
        partnerId: number;
        chatId?: string | null;
        purpose: CreditPurpose;
        credits: number;
        costUsd: number;
        day: string;
        shape?: Record<string, unknown> | null;
        refundReason?: "answered_false";
        topupCredits?: number;
    },
): Promise<void> {
    try {
        if (handle) {
            let topupUsed = 0;
            if (handle.topupReference) {
                topupUsed = event.refundReason ? 0 : Math.min(handle.topupReserved ?? 0,
                    Math.max(0, event.credits - (handle.subscriptionReserved ?? event.credits)));
                await beClient.settleTopUp(handle.topupReference, topupUsed);
            }
            await repo.commitReservation(handle.reservationId, { ...event, topupCredits: topupUsed });
        }
        else await repo.recordCreditEvent(event);
    } catch (e) {
        logger.error({ err: e, rootId: event.rootId, purpose: event.purpose }, "credit settle failed");
        // Reservation còn treo sẽ tự hết hạn (expires_at) — ví không kẹt vĩnh viễn.
    }
}

/** Hành động hỏng → nhả chỗ, khách không bị tính tiền cho thứ không chạy được. */
export async function abandonSpend(handle: SpendHandle): Promise<void> {
    if (!handle) return;
    try {
        if (handle.topupReference) await beClient.releaseTopUp(handle.topupReference);
        await repo.releaseReservation(handle.reservationId);
    } catch (e) {
        logger.warn({ err: e }, "release reservation failed — sẽ tự hết hạn");
    }
}
