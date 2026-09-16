import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startFakeBe } from "./fake-be.js";

/**
 * Nháp báo cáo — tính credit + chặn khi hết.
 *
 * Trước đây đường này chạy HOÀN TOÀN MIỄN PHÍ: `creditsForReportDraft()` có tồn tại
 * nhưng không ai gọi, và request thậm chí không mang danh tính tenant nào. Đây là
 * hành động đắt nhất rate card, nên nó là lỗ hổng doanh thu lớn nhất còn lại sau khi
 * gate chat đã xong.
 */

let be: Awaited<ReturnType<typeof startFakeBe>>;
let app: Awaited<ReturnType<typeof import("../src/app.js").buildApp>>;
let base = "";

const PARTNER = 12;
const KEY = () => ({ "Content-Type": "application/json", "X-AI-Service-Key": process.env.AI_SERVICE_KEY! });

beforeAll(async () => {
    be = await startFakeBe();
    process.env.BE_BASE_URL = be.url;
    const { buildApp } = await import("../src/app.js");
    app = await buildApp();
    await app.listen({ port: 0, host: "127.0.0.1" });
    const addr = app.server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    base = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
    await app?.close();
    await be?.close();
    const { sql } = await import("../src/db/client.js");
    await sql.end();
});

beforeEach(async () => {
    for (const k of Object.keys(be.profilePatch)) delete be.profilePatch[k];
    const { beClient } = await import("../src/context/be-client.js");
    beClient.invalidate(PARTNER);
});

/** Body tối thiểu hợp lệ theo DraftRequest. */
const draftBody = (extra: Record<string, unknown> = {}) => ({
    lang: "vi",
    student: { placeholder: "{{child}}", age: 6, gender: "M" },
    course: { title: "STEM Junior", level: "K1", term: "HK1" },
    criteria: [{ section: "Kỹ năng", label: "Tập trung", type: "SCORE", value: "8", max: 10 }],
    section_scores: [{ section: "Kỹ năng", score: 8 }],
    teacher_notes: "Bé tiến bộ rõ ở phần lắp ráp.",
    ...extra,
});

const post = (body: unknown) =>
    fetch(`${base}/api/evaluation/report-draft`, { method: "POST", headers: KEY(), body: JSON.stringify(body) });

const monthStart = () => `${new Date().toISOString().slice(0, 7)}-01`;

describe("nháp báo cáo — ghi sổ credit", () => {
    it("tính đúng 4 credit và ghi purpose='report_draft'", async () => {
        be.profilePatch.aiMonthlyCredits = 1000;
        const repo = await import("../src/repo/chats.js");
        const before = await repo.monthlyCredits(PARTNER, monthStart());

        const res = await post(draftBody({ root_id: PARTNER, partner_id: PARTNER }));
        expect(res.status).toBe(200);

        expect(await repo.monthlyCredits(PARTNER, monthStart())).toBe(before + 4);

        const { db } = await import("../src/db/client.js");
        const { aiCreditEvents } = await import("../src/db/schema.js");
        const { desc, eq, and } = await import("drizzle-orm");
        const rows = await db.select().from(aiCreditEvents)
            .where(and(eq(aiCreditEvents.rootId, PARTNER), eq(aiCreditEvents.purpose, "report_draft")))
            .orderBy(desc(aiCreditEvents.id)).limit(1);

        expect(rows).toHaveLength(1);
        expect(rows[0]!.credits).toBe(4);
        // chatId null: nháp báo cáo không gắn hội thoại nào.
        expect(rows[0]!.chatId).toBeNull();
        // Giá vốn thật phải được ghi để còn đối chiếu bảng tra với thực tế.
        expect(Number(rows[0]!.costUsd)).toBeGreaterThan(0);
    });

    it("ghi partnerId của chi nhánh, không phải của root", async () => {
        be.profilePatch.aiMonthlyCredits = 1000;
        const BRANCH = 12_345;
        const res = await post(draftBody({ root_id: PARTNER, partner_id: BRANCH }));
        expect(res.status).toBe(200);

        const { db } = await import("../src/db/client.js");
        const { aiCreditEvents } = await import("../src/db/schema.js");
        const { desc, eq, and } = await import("drizzle-orm");
        const rows = await db.select().from(aiCreditEvents)
            .where(and(eq(aiCreditEvents.rootId, PARTNER), eq(aiCreditEvents.purpose, "report_draft")))
            .orderBy(desc(aiCreditEvents.id)).limit(1);

        // Ví gộp ở root nhưng phải truy được chi nhánh nào tiêu — không có cột này
        // thì mọi chuỗi nhiều cơ sở sẽ mở ticket không ai điều tra được.
        expect(rows[0]!.partnerId).toBe(BRANCH);
    });
});

describe("nháp báo cáo — chặn khi hết credit", () => {
    it("hết credit → 402 insufficient_credits, KHÔNG gọi LLM", async () => {
        be.profilePatch.aiMonthlyCredits = 0;
        const res = await post(draftBody({ root_id: PARTNER, partner_id: PARTNER }));

        // 402 chứ không 502: BE phải phân biệt được "hết credit" với "AI hỏng" để
        // hiện đúng thông báo cho giáo viên thay vì báo lỗi hệ thống.
        expect(res.status).toBe(402);
        const j = (await res.json()) as { error: string; limit: number; unit: string };
        expect(j.error).toBe("insufficient_credits");
        expect(j.limit).toBe(0);
        expect(j.unit).toBe("credits");
    });

    it("credit -1 (không giới hạn) → vẫn chạy", async () => {
        be.profilePatch.aiMonthlyCredits = -1;
        const res = await post(draftBody({ root_id: PARTNER, partner_id: PARTNER }));
        expect(res.status).toBe(200);
    });
});

describe("nháp báo cáo — cửa sổ deploy lệch", () => {
    it("BE cũ không gửi root_id → VẪN CHẠY, không chặn giáo viên", async () => {
        be.profilePatch.aiMonthlyCredits = 1000;
        const res = await post(draftBody());
        // Bắt buộc root_id sẽ làm mọi nháp báo cáo 400 ngay khi ai-service deploy
        // trước BE — chặn việc đang làm của giáo viên vì một lý do thuần nội bộ.
        expect(res.status).toBe(200);
    });

    it("không có root_id thì không ghi sổ cho ai (không đoán bừa)", async () => {
        be.profilePatch.aiMonthlyCredits = 1000;
        const repo = await import("../src/repo/chats.js");
        const before = await repo.monthlyCredits(PARTNER, monthStart());

        const res = await post(draftBody());
        expect(res.status).toBe(200);
        // Đoán root từ partner gần nhất sẽ tính tiền NHẦM TENANT — tệ hơn không tính.
        expect(await repo.monthlyCredits(PARTNER, monthStart())).toBe(before);
    });
});
