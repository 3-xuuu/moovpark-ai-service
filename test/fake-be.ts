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
    /** Body các POST intake nhận được (leads / handoff / trial-bookings). */
    leads: Record<string, unknown>[];
    handoffs: Record<string, unknown>[];
    trials: Record<string, unknown>[];
    placements: Record<string, unknown>[];
    /** schedule_id mà POST trial-bookings từ chối như buổi vừa đầy (400 CLASS_FULL) — test set / xoá. */
    trialRejects: Set<number>;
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
    const trials: Record<string, unknown>[] = [];
    const placements: Record<string, unknown>[] = [];
    const trialRejects = new Set<number>();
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
    // Buổi học thử của fixture (pid 12/14): 2 buổi cách hôm nay 3 và 5 ngày, ngày tính động để không bao giờ "đã qua".
    const dayIso = (plus: number) => new Date(Date.now() + plus * 86_400_000).toISOString().slice(0, 10);
    const TRIAL_SLOTS = () => [
        { scheduleId: 9001, className: "Kids A", courseTitle: "Level 1", branchName: "KIDSmoov Test", date: dayIso(3), startTime: "09:00:00", endTime: "10:00:00", seatsLeft: 4 },
        { scheduleId: 9002, className: "Kids A", courseTitle: "Level 1", branchName: "KIDSmoov Test", date: dayIso(5), startTime: "15:30:00", endTime: "16:30:00", seatsLeft: 2 },
    ];
    app.post<{ Body: Record<string, unknown> }>("/api/public/ai/trial-bookings", async (req, reply) => {
        if (!gate(req)) return reply.code(401).send({ error: "key" });
        // Buổi 9999 mô phỏng buổi vừa đầy (BE thật trả 400 CLASS_FULL).
        if (Number(req.body.scheduleId) === 9999 || trialRejects.has(Number(req.body.scheduleId))) {
            return reply.code(400).send({ title: "Business Error", status: 400, detail: "This session has no free seat.", message: "This session has no free seat.", errorCode: "CLASS_FULL" });
        }
        const slot = TRIAL_SLOTS().find((s) => s.scheduleId === Number(req.body.scheduleId));
        if (!slot) return reply.code(404).send({ title: "Resource Not Found", status: 404, message: "Schedule not found." });
        trials.push(req.body);
        const leadId = req.body.leadId ?? 600 + trials.length;
        return { leadId, leadUpdated: req.body.leadId != null, bookingId: 700 + trials.length, className: slot.className, date: slot.date, startTime: slot.startTime, endTime: slot.endTime };
    });
    app.post<{ Body: Record<string, unknown> }>("/api/public/ai/placement-tests", async (req, reply) => {
        if (!gate(req)) return reply.code(401).send({ error: "key" });
        placements.push(req.body);
        const leadId = req.body.leadId ?? 800 + placements.length;
        return { leadId, leadUpdated: req.body.leadId != null, placementTestId: 900 + placements.length, scheduledAt: req.body.scheduledAt, courseId: req.body.courseId ?? null, courseTitle: req.body.courseId ? "Level 1" : null };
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
            case "trial-slots":
                // pid 13 = trung tâm chưa mở buổi học thử nào → rỗng (AI không được hứa học thử).
                return slice(pid, pid === 13 ? [] : TRIAL_SLOTS());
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
    return { url: `http://127.0.0.1:${port}`, close: () => app.close(), calls, leads, handoffs, trials, placements, trialRejects, profilePatch };
}
