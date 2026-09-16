import { beClient, type Profile } from "../context/be-client.js";
import { resolveAiLimit } from "../llm/credits.js";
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
 * GIỚI HẠN ĐÃ BIẾT — đếm SAU lượt: hàm này đọc số đã tiêu rồi mới cho chạy, nên vài
 *   hành động song song có thể cùng vượt qua và tổng vượt trần vài credit. Giữ nguyên
 *   hành vi của trần lượt cũ (không phải regression), nhưng PHẢI đổi sang
 *   reserve → commit atomic trước khi thu tiền thật (AI_ADDON_PRICING_PLAN §3.3).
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

/**
 * @param profile Truyền vào nếu caller đã có (chat đã fetch tenant block rồi) để khỏi
 *   gọi BE lần hai. Không có thì tự lấy — `beClient.profile` có cache nên vẫn rẻ.
 */
export async function checkAiCredits(
    rootId: number,
    today: string,
    profile?: Pick<Profile, "aiMonthlyCredits" | "aiMonthlyTurns">,
): Promise<GateResult> {
    const p = profile ?? (await beClient.profile(rootId));
    const { unit, limit } = resolveAiLimit(p);
    if (limit < 0) return { allowed: true, limit, used: 0, unit };

    const monthStart = monthStartOf(today);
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
    purpose: "chat" | "report_draft" | "kb_index";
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
