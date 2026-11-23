import { config } from "../config.js";
import type { Usage } from "./cost.js";

/**
 * credits — quy đổi 1 hành động ra số credit (AI_ADDON_PRICING_PLAN §2).
 *
 * WHY có file này tách khỏi cost.ts?
 *   → `costUsd()` là GIÁ VỐN (đổi theo provider/bảng giá env). `credits` là GIÁ BÁN
 *     (cam kết với khách, phải đứng yên khi đổi provider). Trộn 2 thứ vào 1 hàm là
 *     mỗi lần đổi model lại phải đàm phán lại hợp đồng.
 *
 * WHY categorical (bảng tra) chứ không suy thẳng từ costUsd?
 *   → Phải BÁO TRƯỚC giá cho khách: nút "AI gợi ý" ở teacher-web hiện "4 credit" TRƯỚC
 *     khi bấm, và reserve phải chốt trần TRƯỚC khi gọi LLM (§3.3). Suy từ cost thì chỉ
 *     biết sau khi đã tiêu. Cost thật vẫn được ghi song song vào `ai_credit_events` để
 *     đối chiếu bảng tra với thực tế (xem `creditDrift`).
 *
 * Neo: 1 credit = 1 lượt chat tiêu chuẩn (cache hit, không RAG, 1 vòng tool).
 */

/** Loại hành động tiêu credit. Khớp cột `purpose` của `ai_credit_events`. */
export type CreditPurpose = "chat" | "report_draft" | "growth_profile" | "churn_explanation" | "satisfaction_classification" | "satisfaction_summary" | "teacher_coaching" | "voice_notes" | "skill_mapping" | "migration_mapping" | "executive_summary" | "sales_message_draft" | "activity_generate" | "kb_index";

export interface ChatShape {
    /** Prompt có hit cache không. Live 2026-09-17: miss ước tính đắt ~3,8× lượt chuẩn cache 95,3%. */
    cacheHit: boolean;
    /** Có gọi `search_docs` và nhận về chunk không — thêm ~2K token vào prompt. */
    rag: boolean;
    /** Số vòng tool đã chạy (1 = không dùng tool). Mỗi vòng thêm là 1 call LLM nữa. */
    toolRounds: number;
}

/**
 * Cộng dồn có trần, KHÔNG phải lấy max.
 *
 * WHY cộng dồn: cold miss riêng đã gần 4× lượt nền theo eval live; RAG/tool cộng thêm nhưng
 * WHY có trần: lượt xấu nhất vượt 4, nhưng reserve đã chốt
 *   trần `chatReserveMax` trước khi chạy — tính quá trần thì commit sẽ không khớp
 *   reserve và sinh số âm.
 *
 * Bảng công bố ở §2 là các trường hợp riêng của công thức này:
 *   cache hit, không RAG, 1 vòng → 1 · lạnh → 4 · RAG → 2 · ≥3 vòng tool → 3
 */
export function creditsForChat(s: ChatShape): number {
    const c = config.credits;
    let n = c.chatBase;
    if (!s.cacheHit) n += 3;
    if (s.rag) n += 1;
    if (s.toolRounds >= c.toolLoopThreshold) n += 2;
    else if (s.toolRounds >= 2) n += 1;
    return Math.min(n, c.chatReserveMax);
}

/** Nháp báo cáo đánh giá — 1 call LLM dài (thinking ON + JSON mode). */
export function creditsForReportDraft(): number {
    return config.credits.reportDraft;
}

/** Hồ sơ phát triển dài hạn — input/output lớn, thinking ON, retry có validator. */
export function creditsForGrowthProfile(): number {
    return config.credits.growthProfile;
}

/** Diễn giải churn ngắn; score/evidence đã được backend tính sẵn. */
export function creditsForChurnExplanation(): number {
    return config.credits.churnExplanation;
}

/** Phân loại một lô tối đa 20 phản hồi. */
export function creditsForSatisfactionClassification(): number {
    return config.credits.satisfactionClassification;
}

export function creditsForSatisfactionSummary(): number { return config.credits.satisfactionSummary; }

export function creditsForTeacherCoaching(): number { return config.credits.teacherCoaching; }
export function creditsForVoiceNotes(): number { return config.credits.voiceNotes; }
export function creditsForSkillMapping(): number { return config.credits.skillMapping; }
export function creditsForMigrationMapping(): number { return config.credits.migrationMapping; }
export function creditsForExecutiveSummary(): number { return config.credits.executiveSummary; }
export function creditsForSalesMessageDraft(): number { return config.credits.salesMessageDraft; }
export function creditsForActivityGenerate(): number { return config.credits.activityGenerate; }

/**
 * Index KB — tính theo CHUNK, không theo MB.
 *
 * WHY chunk: chunk mới là thứ sinh chi phí embedding. Tính theo MB thì 1 PDF 5MB toàn
 * ảnh và 1 file text 5MB đặc chữ bị tính như nhau dù chênh hàng chục lần chunk.
 *
 * Cố ý bán DƯỚI giá vốn (~2,5×): KB tốt làm tăng cache hit, giảm `unanswered`, giảm
 * handoff — tính đắt việc upload tài liệu là đánh thuế đúng hành vi mình muốn khuyến
 * khích. Khoản bù lỗ tuyệt đối ~$0,004/MB.
 */
export function creditsForKbIndex(chunkCount: number): number {
    if (chunkCount <= 0) return 0;
    return Math.max(1, Math.ceil(chunkCount / config.credits.kbChunksPerCredit));
}

/** Trần reserve cho 1 lượt chat — chốt TRƯỚC khi gọi LLM, hoàn phần thừa lúc commit. */
export function chatReserveCeiling(): number {
    return config.credits.chatReserveMax;
}

/**
 * Giá vốn (USD) của 1 credit ở bảng giá env hiện hành = giá 1 lượt chat tiêu chuẩn.
 * Chỉ dùng cho telemetry/đối chiếu, KHÔNG dùng để tính tiền khách.
 */
export function referenceCostUsd(): number {
    // Live Qwen golden 2026-09-17 (28 lượt): avg 3.843 prompt, 3.663 cached
    // (95,3%), 143 output, $0.000035/lượt. Đây là neo telemetry, KHÔNG tự đổi giá bán.
    const prompt = 3843;
    const cached = 3663;
    const out = 143;
    const usd =
        ((prompt - cached) * config.price.inPerM + cached * config.price.cachedPerM + out * config.price.outPerM) /
        1_000_000;
    return usd;
}

/**
 * Độ lệch giữa credit đã tính và giá vốn thật của lượt đó (số lần).
 * >1 = đang thu nhiều hơn chi phí tương đối; <1 = đang bù lỗ.
 * Dùng để phát hiện bảng tra lệch thực tế sau khi đổi model — không chặn gì.
 */
export function creditDrift(credits: number, actualCostUsd: number): number {
    const ref = referenceCostUsd();
    if (ref <= 0 || credits <= 0) return 0;
    return actualCostUsd / (credits * ref);
}

/** Chi phí embedding (USD) — KB index. Tách khỏi costUsd() vì không có prompt/completion. */
export function embeddingCostUsd(tokens: number): number {
    const usd = (tokens * config.price.embPerM) / 1_000_000;
    return Math.round(usd * 1e6) / 1e6;
}

/** Suy `ChatShape` từ usage + log tool của 1 lượt. Giữ ở đây để consultant.ts không phải biết luật. */
export function shapeOf(usage: Usage, toolRounds: number, rag: boolean): ChatShape {
    // promptTokens = 0 nghĩa là KHÔNG biết usage — không phải cache miss. SDK openai (DashScope/Qwen)
    // bị abort giữa stream thì không bao giờ nhận chunk usage; trước 2026-09-25 mọi lượt khách bấm
    // Stop / gửi tin mới giữa chừng vì vậy bị tính TRẦN 4 credit — đúng những lượt khách nhận ít
    // nội dung nhất (review P0-1).
    const usageKnown = usage.promptTokens > 0;
    return { cacheHit: !usageKnown || usage.cachedTokens > 0, rag, toolRounds: Math.max(1, toolRounds) };
}

/**
 * Trần AI của 1 root + đơn vị đo, suy từ profile BE trả về.
 *
 * WHY phải có 2 nhánh thay vì đọc thẳng `aiMonthlyCredits`?
 *   → ai-service và BE deploy độc lập, và ai-service thường lên trước. Trong cửa sổ
 *     đó BE cũ chưa có field credit. Nếu mặc định 0 thì Moov AI TẮT với toàn bộ
 *     tenant ngay lúc deploy; nếu mặc định -1 thì cửa sổ đó thành lỗ hổng miễn phí.
 *     Fallback về trần LƯỢT giữ đúng hành vi cũ cho tới khi BE bắt kịp — không tắt
 *     dịch vụ, cũng không mở toang.
 *
 * Quy ước cả 2 đơn vị: -1 = không giới hạn · 0 = tắt · >0 = trần cụ thể.
 */
export function resolveAiLimit(profile: {
    aiMonthlyCredits?: number;
    aiMonthlyTurns?: number;
}): { unit: "credits" | "turns"; limit: number } {
    if (typeof profile.aiMonthlyCredits === "number") {
        return { unit: "credits", limit: profile.aiMonthlyCredits };
    }
    return { unit: "turns", limit: profile.aiMonthlyTurns ?? -1 };
}
