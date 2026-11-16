import { createHash } from "node:crypto";
import { config } from "../config.js";
import { logger } from "../logger.js";

const hashToken = (t: string) => createHash("sha256").update(t).digest("hex").slice(0, 32);

/**
 * be-client — gọi Spring BE `/api/public/ai-context/{pid}/{slice}` (gate X-AI-Service-Key)
 * + cache TTL in-memory theo (pid, slice, lang). Shape khớp AiContextResponse.java.
 */

export interface Profile {
    partnerId: number;
    name: string;
    introduction: string | null;
    phone: string | null;
    email: string | null;
    address: string | null;
    lang: string;
    slug: string | null;
    subdomain: string | null;
    customDomain: string | null;
    // B5 (Phase 1) — BE sẽ thêm; optional để không vỡ khi chưa có.
    rootTenantId?: number;
    timezone?: string;
    aiEnabled?: boolean;
    /**
     * @deprecated Trần theo LƯỢT — BE đã chuyển sang credit và luôn trả -1.
     * Giữ để không vỡ khi BE cũ deploy sau ai-service. Xoá khi BE bỏ field.
     */
    aiMonthlyTurns?: number;
    /**
     * Trần CREDIT/tháng cho ví root (AI_ADDON_PRICING_PLAN §4.1).
     * -1 = không giới hạn · 0 = tắt AI · >0 = trần cụ thể.
     *
     * undefined = BE chưa deploy bản có field này → fallback về `aiMonthlyTurns`
     * (xem `resolveAiLimit`). KHÔNG mặc định 0 ở đây: BE cũ + mặc định 0 sẽ tắt
     * Moov AI của toàn bộ tenant ngay khi ai-service deploy trước BE.
     */
    aiMonthlyCredits?: number;
    /** ISO date. Trial points to trial start (one-time bucket); paid plans to month start. */
    aiCreditPeriodStart?: string;
}
export interface Lesson { lessonId: number; title: string; activities: string | null }
export interface Course {
    courseId: number; title: string; level: string | null; totalLessons: number | null;
    introduction: string | null; lessons: Lesson[] | null;
    /** AI Insights metadata do trung tâm nhập (BE cũ chưa gửi → undefined). */
    minAge?: number | null; maxAge?: number | null; levelOrder?: number | null; nextCourseIds?: number[] | null;
}
export interface Program { id: number; name: string; description: string | null; courses: Course[] | null }
export interface Teacher { fullName: string; degree: string | null; areaOfExpertise: string | null; yearsOfExperience: string | null }
export interface Faq { question: string; answer: string }
/** Gói MoovPass (Entry/Day/Session pass) — KHÔNG phải học phí lớp. unitType/unitCount: BE mới; unit: chuỗi VI cũ. */
export interface Pricing {
    name: string; price: number | string; currency: string; unit: string | null;
    unitType?: "ENTRY" | "DAY" | "SESSION" | null; unitCount?: number | null;
}
/** Gói học phí đang áp dụng (BE /tuition-plans). amount null = PER_SESSION ăn theo số buổi lớp → xem ClassInfo.tuition. */
export interface TuitionPlanItem {
    name: string; chargeType: "ONE_TIME" | "PER_SESSION"; sessions: number | null;
    amount: number | string | null; pricePerSession: number | string | null; currency: string;
    /** Báo được cho khách CHƯA đăng nhập — xem ClassTuition.publicListed. */
    publicListed?: boolean;
}
/** Gói học phí đã gắn vào lớp, amount đã resolve (override + số buổi thật). */
export interface ClassTuition {
    planName: string; chargeType: string; sessions: number | null; amount: number | string | null; currency: string;
    /**
     * Chốt 2026-10-01: khách CHƯA đăng nhập (widget website) chỉ được nghe giá trung tâm đã bật "Hiện
     * trên website"; phụ huynh đăng nhập nghe đủ. BE luôn true cho tổ hợp. undefined = BE cũ → coi như true.
     */
    publicListed?: boolean;
}

/** Giá này nói được với người đang chat không. */
export const tuitionVisible = (t: { publicListed?: boolean }, publicOnly: boolean): boolean =>
    !publicOnly || t.publicListed !== false;
export interface Review { rating: number; comment: string; author: string; targetLabel: string | null }
export interface Testimonial { customerName: string; customerRole: string | null; rating: number; content: string; program: string | null; pending: boolean }
export interface Reviews { average: number; count: number; items: Review[]; testimonials: Testimonial[] }
export interface EventItem { title: string; description: string | null; tag: string | null; startDate: string; endDate: string | null; location: string | null; price: number | string | null; full: boolean }
export interface ClassInfo {
    className: string; teacherName: string | null; capacity: number | null; numberOfSessions: number | null; open: boolean; enrolledCount?: number;
    /** BE mới (2026-09-17); undefined = BE cũ chưa deploy → coi như chưa cấu hình. */
    tuition?: ClassTuition[] | null;
}
export interface ScheduleItem { date: string; startTime: string; endTime: string; className: string; courseTitle: string | null; teacherName: string | null; status: string | null }
/** Buổi còn nhận học thử (BE /trial-slots, V58). seatsLeft null = lớp không giới hạn sĩ số. Không có tên học viên / giáo viên. */
export interface TrialSlot {
    scheduleId: number; className: string; courseTitle: string | null; branchName: string | null;
    date: string; startTime: string | null; endTime: string | null; seatsLeft: number | null;
}

/** Ngữ cảnh phụ huynh ĐÃ ĐĂNG NHẬP (family-web) — BE `/api/app/ai-context/me`, xác thực bằng JWT của PH. */
export interface ParentChild { studentId: number; name: string; age: number | null; status: string | null; classes: string[] }
export interface ParentSession {
    date: string; start: string | null; end: string | null;
    className: string; teacherName: string | null; status: string | null; studentIds: number[];
}
export interface ParentContext {
    parentId: number; parentName: string | null; parentPhone?: string | null; partnerId: number; today: string;
    children: ParentChild[]; sessions: ParentSession[];
    /** false = PH chưa đồng ý AI_PROCESSING → children/sessions rỗng có chủ đích. Thiếu field (BE cũ) = coi như đã đồng ý. */
    childDataConsent?: boolean;
}

interface Slice<T> { partnerId: number; lang: string; data: T }

export class BeNotFound extends Error {}

type Entry = { at: number; ttl: number; value: unknown };
const cache = new Map<string, Entry>();
const inflight = new Map<string, Promise<unknown>>();

/**
 * Trước đây entry chỉ bị bỏ qua khi hết hạn chứ không bị XOÁ: khoá lịch theo khoảng ngày do model chọn
 * và ngữ cảnh PH theo từng token cứ tích dần → RAM tăng theo thời gian chạy (review AI 2026-09-25 P2-8).
 * Giờ: quét định kỳ xoá entry hết hạn + trần số entry (vượt → bỏ entry cũ nhất, Map giữ thứ tự chèn).
 */
export const CACHE_MAX_ENTRIES = 5_000;
function cachePut(k: string, value: unknown, ttl: number) {
    cache.delete(k); // chèn lại ở cuối → thứ tự Map = thứ tự ghi
    cache.set(k, { at: Date.now(), ttl, value });
    while (cache.size > CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value!);
}
export function sweepBeCache(now = Date.now()): number {
    for (const [k, e] of cache) if (now - e.at >= e.ttl) cache.delete(k);
    return cache.size;
}
setInterval(() => sweepBeCache(), 60_000).unref();

async function fetchSlice<T>(pid: number, slice: string, lang: string | undefined, ttlMs: number, query = ""): Promise<T> {
    const k = `${pid}|${slice}|${lang ?? ""}|${query}`;
    const hit = cache.get(k);
    if (hit && Date.now() - hit.at < ttlMs) return hit.value as T;
    const running = inflight.get(k);
    if (running) return running as Promise<T>;

    const qs = new URLSearchParams();
    if (lang && lang !== "auto") qs.set("lang", lang);
    const url = `${config.be.baseUrl}/api/public/ai-context/${pid}/${slice}?${qs}${query ? `&${query}` : ""}`;
    const p = (async () => {
        const res = await fetch(url, {
            headers: { Accept: "application/json", ...(config.be.serviceKey ? { "X-AI-Service-Key": config.be.serviceKey } : {}) },
            signal: AbortSignal.timeout(8000),
        });
        if (res.status === 404) throw new BeNotFound(`partner ${pid} not found`);
        if (!res.ok) throw new Error(`BE ${slice} ${res.status}`);
        const body = (await res.json()) as Slice<T>;
        cachePut(k, body.data, ttlMs);
        return body.data;
    })();
    inflight.set(k, p);
    try {
        return await p;
    } finally {
        inflight.delete(k);
    }
}

async function walletPost<T>(action: string, body: unknown): Promise<T> {
    const res = await fetch(`${config.be.baseUrl}/api/public/ai/credit-wallet/${action}`, {
        method: "POST",
        headers: {
            Accept: "application/json", "Content-Type": "application/json",
            ...(config.be.serviceKey ? { "X-AI-Service-Key": config.be.serviceKey } : {}),
        },
        body: JSON.stringify(body), signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`BE credit-wallet ${action} ${res.status}`);
    return res.json() as Promise<T>;
}

export interface TopUpWalletResult { allowed: boolean; reserved: number; available: number; status: string }

const T = config.chat.tenantCacheMs;
const TWO_MIN = 2 * 60_000;
/** Chỗ học thử đổi theo từng lượt đặt: cache ngắn để không mời một buổi vừa đầy (BE vẫn kiểm lại lúc đặt). */
const THIRTY_SEC = 30_000;
const FIVE_MIN = 5 * 60_000;

export const beClient = {
    profile: (pid: number, lang?: string) => fetchSlice<Profile>(pid, "profile", lang, config.chat.profileCacheMs),
    faqs: (pid: number, lang?: string) => fetchSlice<Faq[]>(pid, "faqs", lang, T),
    pricing: (pid: number, lang?: string) => fetchSlice<Pricing[]>(pid, "pricing", lang, T),
    tuitionPlans: (pid: number, lang?: string) => fetchSlice<TuitionPlanItem[]>(pid, "tuition-plans", lang, T),
    teachers: (pid: number, lang?: string) => fetchSlice<Teacher[]>(pid, "teachers", lang, T),
    programs: (pid: number, lang?: string) => fetchSlice<Program[]>(pid, "programs", lang, T),
    reviews: (pid: number, lang?: string) => fetchSlice<Reviews>(pid, "reviews", lang, T),
    suggested: (pid: number, lang?: string) => fetchSlice<string[]>(pid, "suggested-questions", lang, T),
    classes: (pid: number, lang?: string) => fetchSlice<ClassInfo[]>(pid, "classes", lang, TWO_MIN),
    events: (pid: number, lang?: string) => fetchSlice<EventItem[]>(pid, "events", lang, FIVE_MIN),
    trialSlots: (pid: number, lang?: string) => fetchSlice<TrialSlot[]>(pid, "trial-slots", lang, THIRTY_SEC),
    schedule: (pid: number, lang: string | undefined, from?: string, to?: string) =>
        fetchSlice<ScheduleItem[]>(pid, "schedule", lang, TWO_MIN, [from && `from=${from}`, to && `to=${to}`].filter(Boolean).join("&")),
    reserveTopUp: (rootId: number, reference: string, credits: number, ttlSeconds: number) =>
        walletPost<TopUpWalletResult>("reserve", { rootId, reference, credits, ttlSeconds }),
    settleTopUp: (reference: string, usedCredits: number) =>
        walletPost<TopUpWalletResult>("settle", { reference, usedCredits }),
    releaseTopUp: (reference: string) => walletPost<TopUpWalletResult>("release", { reference }),

    /**
     * Ngữ cảnh PH đăng nhập. KHÔNG tin customer_id client gửi — forward nguyên JWT, BE tự
     * xác thực + chỉ trả con của chính PH đó. Token hết hạn/không phải PH → null (chat như khách).
     * Cache 2 phút theo hash token (không giữ token thô làm key).
     */
    parentContext: async (token: string): Promise<ParentContext | null> => {
        const k = `parent|${hashToken(token)}`;
        const hit = cache.get(k);
        if (hit && Date.now() - hit.at < TWO_MIN) return hit.value as ParentContext | null;
        try {
            const res = await fetch(`${config.be.baseUrl}/api/app/ai-context/me`, {
                headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
                signal: AbortSignal.timeout(8000),
            });
            if (!res.ok) {
                logger.warn({ status: res.status }, "parent context rejected");
                cachePut(k, null, TWO_MIN);
                return null;
            }
            const body = (await res.json()) as ParentContext;
            cachePut(k, body, TWO_MIN);
            return body;
        } catch (e) {
            logger.warn({ err: (e as Error).message }, "parent context failed");
            return null;
        }
    },

    /** Bỏ cache 1 partner (BE gọi khi center sửa FAQ/pricing… — B9). */
    invalidate(pid: number) {
        for (const k of cache.keys()) if (k.startsWith(`${pid}|`)) cache.delete(k);
        logger.info({ pid }, "be cache invalidated");
    },
};
