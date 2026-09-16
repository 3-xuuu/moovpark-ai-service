import { describe, expect, it } from "vitest";
import {
    chatReserveCeiling,
    creditDrift,
    creditsForChat,
    creditsForKbIndex,
    creditsForReportDraft,
    embeddingCostUsd,
    referenceCostUsd,
    resolveAiLimit,
    shapeOf,
} from "../src/llm/credits.js";
import { costUsd } from "../src/llm/cost.js";

/**
 * Rate card là CAM KẾT VỚI KHÁCH, không phải tham số tuning — nên test ở đây khoá cứng
 * từng dòng của bảng công bố (AI_ADDON_PRICING_PLAN §2). Đổi số mà test không đỏ nghĩa
 * là bảng giá đã trôi khỏi tài liệu bán hàng mà không ai biết.
 */
describe("creditsForChat — khoá từng dòng bảng §2", () => {
    const shape = (cacheHit: boolean, rag: boolean, toolRounds: number) => ({ cacheHit, rag, toolRounds });

    it("cache hit, không RAG, 1 vòng = 1 credit (đơn vị neo)", () => {
        expect(creditsForChat(shape(true, false, 1))).toBe(1);
    });

    it("prompt lạnh (cache miss) = 2 credit", () => {
        expect(creditsForChat(shape(false, false, 1))).toBe(2);
    });

    it("có RAG = 2 credit", () => {
        expect(creditsForChat(shape(true, true, 1))).toBe(2);
    });

    it("tool loop >= 3 vòng = 3 credit", () => {
        expect(creditsForChat(shape(true, false, 3))).toBe(3);
    });

    it("2 vòng tool = 2 credit (bậc giữa, không nhảy thẳng lên 3)", () => {
        expect(creditsForChat(shape(true, false, 2))).toBe(2);
    });
});

describe("creditsForChat — cộng dồn, không lấy max", () => {
    it("lạnh + RAG = 3, không phải 2", () => {
        // Lấy max sẽ ra 2 và tính thiếu: lượt vừa lạnh vừa có RAG tốn ~2,6x lượt nền.
        expect(creditsForChat({ cacheHit: false, rag: true, toolRounds: 1 })).toBe(3);
    });

    it("lượt xấu nhất bị kẹp ở trần reserve, không vượt", () => {
        // 1 + lạnh(1) + rag(1) + toolloop(2) = 5 → kẹp về 4.
        const worst = creditsForChat({ cacheHit: false, rag: true, toolRounds: 4 });
        expect(worst).toBe(chatReserveCeiling());
        expect(worst).toBe(4);
    });

    it("không bao giờ vượt trần reserve dù đầu vào vô lý", () => {
        // Nếu vượt, commit sẽ lớn hơn reserve đã giữ → số dư âm.
        expect(creditsForChat({ cacheHit: false, rag: true, toolRounds: 999 })).toBeLessThanOrEqual(
            chatReserveCeiling(),
        );
    });
});

describe("shapeOf", () => {
    it("cachedTokens > 0 là cache hit", () => {
        expect(shapeOf({ promptTokens: 4000, cachedTokens: 2800, completionTokens: 300 }, 1, false).cacheHit).toBe(true);
    });

    it("cachedTokens = 0 là prompt lạnh", () => {
        expect(shapeOf({ promptTokens: 4000, cachedTokens: 0, completionTokens: 300 }, 1, false).cacheHit).toBe(false);
    });

    it("toolRounds nhỏ hơn 1 được nâng về 1 (không có lượt 0 vòng)", () => {
        expect(shapeOf({ promptTokens: 1, cachedTokens: 0, completionTokens: 1 }, 0, false).toolRounds).toBe(1);
    });
});

describe("creditsForKbIndex — tính theo chunk", () => {
    it("tài liệu nhỏ vẫn tối thiểu 1 credit", () => {
        expect(creditsForKbIndex(1)).toBe(1);
        expect(creditsForKbIndex(12)).toBe(1); // brochure ~5 trang
    });

    it("làm tròn LÊN, không cho lẻ miễn phí", () => {
        expect(creditsForKbIndex(50)).toBe(1);
        expect(creditsForKbIndex(51)).toBe(2);
    });

    it("1 MB text ~ 807 chunk ~ 17 credit (con số công bố ở §2.1)", () => {
        // CHUNK_SIZE=1500, CHUNK_OVERLAP=200 → stride 1300 → 1.048.576 / 1300 ≈ 807.
        expect(creditsForKbIndex(807)).toBe(17);
    });

    it("0 chunk = 0 credit (file rỗng / extract hỏng không bị tính tiền)", () => {
        expect(creditsForKbIndex(0)).toBe(0);
        expect(creditsForKbIndex(-5)).toBe(0);
    });
});

describe("creditsForReportDraft", () => {
    it("4 credit — KHÔNG phải 12", () => {
        // 12 tính theo kịch bản Sonnet 5 cho EVAL_MODEL; đã chốt không tách (§8.2 #8).
        // Ở 12, một trung tâm 500 HS làm báo cáo quý (~167 bản/tháng) tốn 2.000 credit,
        // vượt gấp đôi hạn mức bundled 1.000 → hỏng đúng tính năng đáng giá nhất.
        expect(creditsForReportDraft()).toBe(4);
    });
});

describe("đối chiếu giá vốn thật — bảng tra không được lệch xa thực tế", () => {
    it("lượt chuẩn (4K prompt, 70% cache, 300 out) đúng bằng 1 credit tham chiếu", () => {
        const u = { promptTokens: 4000, cachedTokens: 2800, completionTokens: 300 };
        // Cùng công thức, cùng bảng giá env → phải khớp tới sai số làm tròn của costUsd.
        expect(Math.abs(costUsd(u) - referenceCostUsd())).toBeLessThan(1e-6);
    });

    it("prompt lạnh đắt ~1,9x lượt nền — khớp với việc tính 2 credit", () => {
        const warm = costUsd({ promptTokens: 4000, cachedTokens: 2800, completionTokens: 300 });
        const cold = costUsd({ promptTokens: 4000, cachedTokens: 0, completionTokens: 300 });
        const ratio = cold / warm;
        expect(ratio).toBeGreaterThan(1.5);
        expect(ratio).toBeLessThan(2.5);
    });

    it("drift ~1 khi lượt đúng như dự kiến", () => {
        const u = { promptTokens: 4000, cachedTokens: 2800, completionTokens: 300 };
        const d = creditDrift(1, costUsd(u));
        expect(d).toBeGreaterThan(0.9);
        expect(d).toBeLessThan(1.1);
    });

    it("drift < 1 nghĩa là đang bù lỗ (dùng để cảnh báo sau khi đổi model)", () => {
        // Tính 4 credit cho một lượt rẻ bèo → thu nhiều hơn chi phí tương đối.
        expect(creditDrift(4, costUsd({ promptTokens: 100, cachedTokens: 0, completionTokens: 10 }))).toBeLessThan(1);
    });

    it("creditDrift không chia cho 0", () => {
        expect(creditDrift(0, 0.01)).toBe(0);
    });
});

describe("embeddingCostUsd — chi phí trước đây không được đo ở đâu cả", () => {
    it("tính theo PRICE_EMB_PER_M", () => {
        // 1 MB text ≈ 346K token embedding.
        const usd = embeddingCostUsd(346_000);
        expect(usd).toBeGreaterThan(0);
        expect(usd).toBeLessThan(0.05);
    });

    it("0 token = 0", () => {
        expect(embeddingCostUsd(0)).toBe(0);
    });
});

describe("resolveAiLimit — cửa sổ deploy lệch giữa ai-service và BE", () => {
    it("BE mới: đọc credit", () => {
        expect(resolveAiLimit({ aiMonthlyCredits: 1000, aiMonthlyTurns: -1 }))
            .toEqual({ unit: "credits", limit: 1000 });
    });

    it("BE CŨ (chưa có field credit): fallback sang trần LƯỢT, không tắt dịch vụ", () => {
        // Mặc định 0 ở đây = tắt Moov AI của TOÀN BỘ tenant ngay lúc ai-service deploy
        // trước BE. Đó là sự cố im lặng, không phải fail-safe.
        expect(resolveAiLimit({ aiMonthlyTurns: -1 })).toEqual({ unit: "turns", limit: -1 });
        expect(resolveAiLimit({})).toEqual({ unit: "turns", limit: -1 });
    });

    it("credit = 0 là TẮT, không bị nhầm thành 'chưa có field'", () => {
        // Bẫy falsy kinh điển: `profile.aiMonthlyCredits || -1` sẽ biến 0 thành vô hạn.
        expect(resolveAiLimit({ aiMonthlyCredits: 0 })).toEqual({ unit: "credits", limit: 0 });
    });

    it("credit -1 là không giới hạn", () => {
        expect(resolveAiLimit({ aiMonthlyCredits: -1 })).toEqual({ unit: "credits", limit: -1 });
    });
});
