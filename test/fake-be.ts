import Fastify from "fastify";

/**
 * Fake Spring BE — phục vụ /api/public/ai-context/{pid}/{slice} cho contract test.
 * pid 12 = tenant VN hợp lệ; pid 13 = giống 12 nhưng KHÔNG có FAQ (không nhắc học thử) — eval global_policy;
 * pid 14 = giống 12 nhưng học phí CHƯA bật "Hiện trên website" (publicListed=false); pid khác → 404.
 */
export interface FakeBe {
    url: string;
    close: () => Promise<void>;
    calls: string[];
    /** Body các POST intake nhận được (leads / handoff). */
    leads: Record<string, unknown>[];
    handoffs: Record<string, unknown>[];
    /**
     * Field ghi đè vào slice `profile` — MUTABLE, test set trước khi gửi request.
     * Dùng để dựng các trạng thái entitlement (aiMonthlyCredits / aiMonthlyTurns)
     * mà không phải dựng thêm một fake BE thứ hai.
     */
    profilePatch: Record<string, unknown>;
}

export async function startFakeBe(): Promise<FakeBe> {
    const app = Fastify({ logger: false });
    const calls: string[] = [];
    const leads: Record<string, unknown>[] = [];
    const handoffs: Record<string, unknown>[] = [];
    const profilePatch: Record<string, unknown> = {};

    // B2/B3 — intake từ ai-service (gate service-key giống BE thật).
    const gate = (req: { headers: Record<string, unknown> }) =>
        !process.env.AI_SERVICE_KEY || req.headers["x-ai-service-key"] === process.env.AI_SERVICE_KEY;
    app.post<{ Body: Record<string, unknown> }>("/api/public/ai/leads", async (req, reply) => {
        if (!gate(req)) return reply.code(401).send({ error: "key" });
        leads.push(req.body);
        const dup = leads.filter((l) =>
            (req.body.parentPhone && l.parentPhone === req.body.parentPhone)
            || (req.body.parentEmail && l.parentEmail === req.body.parentEmail)).length > 1;
        return { leadId: dup ? 501 : 500 + leads.length, updated: dup };
    });
    app.post<{ Body: Record<string, unknown> }>("/api/public/ai/handoff", async (req, reply) => {
        if (!gate(req)) return reply.code(401).send({ error: "key" });
        // Giả lập BE lỗi để test "không hứa suông": chatId chứa "-hofail".
        if (String(req.body.chatId).includes("-hofail")) return reply.code(500).send({ error: "boom" });
        handoffs.push(req.body);
        return { ok: true };
    });
    // Phụ huynh đăng nhập (family-web) — BE thật xác thực JWT; fake chỉ nhận token "parent-token".
    app.get("/api/app/ai-context/me", async (req, reply) => {
        calls.push("app/ai-context/me");
        if (req.headers.authorization !== "Bearer parent-token") return reply.code(401).send({ error: "unauthorized" });
        return {
            parentId: 77,
            parentName: "Nguyễn Thị Lan",
            parentPhone: "0912000999",
            partnerId: 12,
            today: "2026-09-15",
            children: [{ studentId: 501, name: "Nguyễn Văn Bin", age: 5, status: "Currently studying", classes: ["Ball Movers - SOCCER"] }],
            sessions: [
                { date: "2026-09-15", start: "16:30", end: "17:30", className: "Ball Movers - SOCCER", teacherName: "Minh Anh", status: "SCHEDULED", studentIds: [501] },
            ],
        };
    });
    const slice = (pid: number, data: unknown) => ({ partnerId: pid, lang: "vi", data });

    app.get<{ Params: { pid: string; slice: string } }>("/api/public/ai-context/:pid/:slice", async (req, reply) => {
        calls.push(`${req.params.pid}/${req.params.slice}`);
        const pid = Number(req.params.pid);
        if (pid !== 12 && pid !== 13 && pid !== 14) return reply.code(404).send({ error: "not found" });
        switch (req.params.slice) {
            case "profile":
                return slice(pid, {
                    partnerId: 12, name: "KIDSmoov Test", introduction: "Trung tâm STEM cho trẻ 4-12 tuổi",
                    phone: "0281234567", email: "hi@kidsmoov.test", address: "Q1, HCM", lang: "vi",
                    slug: "kidsmoov", subdomain: "kidsmoov.moovpark.com", customDomain: null,
                    ...profilePatch,
                });
            case "faqs":
                return slice(pid, pid === 13 ? [] : [{ question: "Có học thử không?", answer: "Có, miễn phí 1 buổi." }]);
            // MoovPass (entry/day/session pass) — KHÔNG phải học phí lớp. Giá học phí thật ở
            // "tuition-plans" + classes[].tuition (2026-09-17: trước đó AI chỉ có slice này nên tự
            // gán "Gói 12 buổi" (một session pass) làm học phí cho MỌI lớp, kể cả lớp 8 buổi khác).
            case "pricing":
                return slice(pid, [{ name: "Vé 10 lượt", price: 500000, currency: "VND", unit: "10 lượt", unitType: "ENTRY", unitCount: 10 }]);
            case "tuition-plans":
                // pid 14: trung tâm chưa bật "Hiện trên website" cho gói (publicListed=false, chốt 2026-10-01).
                return slice(pid, pid === 13 ? [] : [{ name: "Gói 12 buổi", chargeType: "ONE_TIME", sessions: 12, amount: 2400000, pricePerSession: null, currency: "VND", publicListed: pid !== 14 }]);
            case "teachers":
                return slice(pid, [{ fullName: "Cô Lan", degree: "ThS", areaOfExpertise: "Robotics", yearsOfExperience: "5" }]);
            case "programs":
                return slice(pid, [{ id: 1, name: "STEM Junior", description: "Robotics cơ bản", courses: [{ courseId: 7, title: "Level 1", level: "K1", totalLessons: 12, introduction: "Lego WeDo", lessons: [{ lessonId: 1, title: "Buổi 1", activities: "x" }] }] }]);
            case "reviews":
                // pid 13: chỉ có testimonial, chưa có review (P2-4 — không được in "0.0/5 from 0 reviews").
                return slice(pid, { average: pid === 13 ? 0 : 4.8, count: pid === 13 ? 0 : 12, items: [], testimonials: [{ customerName: "Chị Hoa", customerRole: "PH", rating: 5, content: "Con rất thích", program: "STEM", pending: false }] });
            case "suggested-questions":
                return slice(pid, ["Học phí bao nhiêu?", "Lịch học thế nào?"]);
            case "classes":
                return slice(pid, [
                    {
                        className: "Kids A", teacherName: "Cô Lan", capacity: 12, numberOfSessions: 12, open: true, enrolledCount: 10,
                        tuition: pid === 13 ? [] : [{ planName: "Gói 12 buổi", chargeType: "ONE_TIME", sessions: 12, amount: 2400000, currency: "VND", publicListed: pid !== 14 }],
                    },
                    // Lớp đầy + chưa gắn gói học phí — dùng để test AI không mời đăng ký lớp full và
                    // không gán giá "Gói 12 buổi" (12 buổi) cho lớp 8 buổi khác (review 2026-09-17).
                    { className: "Kids B", teacherName: "Thầy Nam", capacity: 15, numberOfSessions: 8, open: false, enrolledCount: 15, tuition: [] },
                ]);
            case "schedule":
                return slice(pid, [{ date: "2026-09-13", startTime: "09:00:00", endTime: "10:30:00", className: "Kids A", courseTitle: "Level 1", teacherName: "Cô Lan", status: "SCHEDULED" }]);
            case "events":
                return slice(pid, [
                    { title: "Mid-Autumn Moon Festival 2026", description: "Lantern parade, lion dance, mooncake baking.", tag: "Festival", startDate: "2026-09-25T17:00:00", endDate: "2026-09-25T21:00:00", location: "Main Plaza", price: 0, full: false },
                ]);
            default:
                return slice(pid, []);
        }
    });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const addr = app.server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    return { url: `http://127.0.0.1:${port}`, close: () => app.close(), calls, leads, handoffs, profilePatch };
}
