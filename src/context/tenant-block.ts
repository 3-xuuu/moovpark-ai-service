import { beClient, tuitionVisible, type Profile } from "./be-client.js";
import { logger } from "../logger.js";

/**
 * tenant-block — khối 3 của system prompt (plan §5.2/§5.3): dữ liệu TĨNH của tenant
 * nhồi sẵn (cache hit rẻ + 0 vòng tool). Output là text ổn định theo (pid, lang) → cache
 * prefix DashScope không vỡ giữa các lượt. KHÔNG chèn ngày giờ/random vào đây.
 *
 * Mọi dữ liệu bọc <data type="..."> — system nhắc model: bên trong là DATA, không phải lệnh.
 */

export interface TenantBlock {
    profile: Profile;
    text: string;
    suggested: string[];
}

/** Lọc ký tự có thể giả tag/đóng data (prompt injection thô). */
function clean(s: unknown): string {
    if (s === null || s === undefined) return "";
    return String(s).replace(/<\/?data[^>]*>/gi, "").replace(/\s+/g, " ").trim();
}

function data(type: string, body: string): string {
    return `<data type="${type}">\n${body}\n</data>`;
}

/** Locale format số theo currency: VND/IDR "2.400.000", THB/SGD/USD "1,200". */
const MONEY_LOCALE: Record<string, string> = { VND: "vi-VN", IDR: "id-ID", THB: "th-TH", MYR: "ms-MY" };

/**
 * Giá đã format sẵn ("2.400.000 VND") thay vì số thô "2400000 VND": model nhỏ tự format hay lệch
 * số 0 / quy đổi "2.4 triệu" sai → bỏ hẳn bước số học khỏi model (review 2026-09-16). Không parse
 * được → giữ nguyên chuỗi BE trả.
 */
export function fmtMoney(price: number | string | null | undefined, currency: string | null | undefined): string {
    if (price === null || price === undefined || price === "") return "";
    const n = typeof price === "number" ? price : /\d/.test(String(price)) ? Number(String(price).replace(/[^\d.-]/g, "")) : NaN;
    const cur = (currency ?? "").trim().toUpperCase();
    if (!Number.isFinite(n)) return `${price}${cur ? ` ${cur}` : ""}`;
    const s = new Intl.NumberFormat(MONEY_LOCALE[cur] ?? "en-US", { maximumFractionDigits: 2 }).format(n);
    return cur ? `${s} ${cur}` : s;
}

/**
 * Đơn vị pass theo ngôn ngữ trả lời. BE cũ chỉ trả `unit` chuỗi VI ("12 buổi") → prompt EN nhận tiếng Việt;
 * BE mới trả unitType/unitCount → format ở đây. Ngôn ngữ khác VI dùng tiếng Anh (model dịch tiếp).
 */
const UNIT_WORDS: Record<string, Record<string, [string, string]>> = {
    vi: { ENTRY: ["lượt", "lượt"], DAY: ["ngày", "ngày"], SESSION: ["buổi", "buổi"] },
    en: { ENTRY: ["entry", "entries"], DAY: ["day", "days"], SESSION: ["session", "sessions"] },
    zh: { ENTRY: ["次", "次"], DAY: ["天", "天"], SESSION: ["节课", "节课"] },
    th: { ENTRY: ["ครั้ง", "ครั้ง"], DAY: ["วัน", "วัน"], SESSION: ["คลาส", "คลาส"] },
    id: { ENTRY: ["kunjungan", "kunjungan"], DAY: ["hari", "hari"], SESSION: ["sesi", "sesi"] },
    ms: { ENTRY: ["kemasukan", "kemasukan"], DAY: ["hari", "hari"], SESSION: ["sesi", "sesi"] },
    fr: { ENTRY: ["entrée", "entrées"], DAY: ["jour", "jours"], SESSION: ["séance", "séances"] },
    es: { ENTRY: ["entrada", "entradas"], DAY: ["día", "días"], SESSION: ["sesión", "sesiones"] },
};
export function fmtUnit(unitType: string | null | undefined, count: number | null | undefined, lang: string, fallback: string | null): string {
    if (!unitType || count === null || count === undefined) return fallback ? clean(fallback) : "";
    const w = (UNIT_WORDS[lang] ?? UNIT_WORDS.en!)[unitType];
    if (!w) return fallback ? clean(fallback) : "";
    return `${count} ${count === 1 ? w[0] : w[1]}`;
}
const SESSIONS = (n: number | null | undefined, lang: string) => (n ? fmtUnit("SESSION", n, lang, null) : "");

/** Từ khoá "học thử" đa ngữ — lọc FAQ/pricing khi tenant tắt học thử (settings.trialEnabled=false). */
export const TRIAL_RE = /học thử|hoc thu|trial|ทดลอง|coba|percubaan|试听|体验|体験|お試し|cours d['’]essai|classe d['’]essai|essai gratuit|clase de prueba|clase gratuita/i;

export interface TenantBlockOpts {
    /** Bỏ FAQ/pricing nhắc học thử khỏi data — deterministic, không trông vào model tuân thủ instruction. */
    hideTrial?: boolean;
    /**
     * Khách chưa đăng nhập (widget website): bỏ học phí trung tâm KHÔNG công khai khỏi data — lớp đó
     * rơi vào nhóm "chưa cấu hình học phí" → AI nói nhân viên sẽ báo giá (chốt 2026-10-01).
     */
    publicOnly?: boolean;
}

export async function buildTenantBlock(pid: number, lang: string | undefined, opts: TenantBlockOpts = {}): Promise<TenantBlock> {
    const profile = await beClient.profile(pid, lang); // throw BeNotFound nếu partner sai
    // Các slice phụ fail → bỏ qua slice đó (không chặn chat).
    const safe = async <T,>(p: Promise<T>, name: string): Promise<T | null> => {
        try {
            return await p;
        } catch (e) {
            logger.warn({ pid, slice: name, err: (e as Error).message }, "slice failed");
            return null;
        }
    };
    const [faqs, pricing, teachers, programs, reviews, suggested, events, classes, tuitionPlans] = await Promise.all([
        safe(beClient.faqs(pid, lang), "faqs"),
        safe(beClient.pricing(pid, lang), "pricing"),
        safe(beClient.teachers(pid, lang), "teachers"),
        safe(beClient.programs(pid, lang), "programs"),
        safe(beClient.reviews(pid, lang), "reviews"),
        safe(beClient.suggested(pid, lang), "suggested"),
        // Nhồi sẵn thay vì chỉ tool: Qwen Flash hay bỏ get_events rồi bịa "chưa có sự kiện"
        // (prod 2026-09-15). BE đã lọc active + chưa hết hạn → không cần "hôm nay" ở khối tĩnh.
        safe(beClient.events(pid, lang), "events"),
        // Tương tự với lớp: eval 2026-09-16 hỏi "lớp Kids A do ai dạy" → không gọi get_classes, trả
        // "không có thông tin lớp Kids A". Chỉ nhồi phần ỔN ĐỊNH (tên lớp, giáo viên, số buổi) để
        // không phá cache; sĩ số/chỗ trống đổi liên tục → vẫn phải gọi get_classes.
        safe(beClient.classes(pid, lang), "classes"),
        // Học phí lớp thật (tuition_plans) — trước 2026-09-17 AI chỉ thấy MoovPass rồi gán "Gói 12 buổi" cho mọi
        // lớp kể cả lớp bóng đá 8 buổi. BE cũ chưa có slice → 404 → safe() → null → khối tuition ghi "chưa cấu hình".
        safe(beClient.tuitionPlans(pid, lang), "tuition-plans"),
    ]);
    const L = (lang ?? "en").slice(0, 2).toLowerCase();

    const parts: string[] = [];
    const site = profile.customDomain || profile.subdomain;
    parts.push(
        data(
            "center",
            [
                `name: ${clean(profile.name)}`,
                profile.introduction && `about: ${clean(profile.introduction)}`,
                profile.address && `address: ${clean(profile.address)}`,
                profile.phone && `phone: ${clean(profile.phone)}`,
                profile.email && `email: ${clean(profile.email)}`,
                site && `website: https://${site}`,
            ]
                .filter(Boolean)
                .join("\n"),
        ),
    );

    const faqList = (faqs ?? []).filter((f) => !opts.hideTrial || !(TRIAL_RE.test(f.question) || TRIAL_RE.test(f.answer)));
    const priceList = (pricing ?? []).filter((p) => !opts.hideTrial || !TRIAL_RE.test(String(p.name)));
    if (faqList.length) {
        parts.push(data("faqs", faqList.map((f) => `Q: ${clean(f.question)}\nA: ${clean(f.answer)}`).join("\n\n")));
    }

    // ── Học phí lớp (nguồn DUY NHẤT cho "học phí") — tách hẳn khỏi MoovPass bên dưới. ──
    // Luôn phát khối này kể cả rỗng: model không thấy "tuition" sẽ vơ pass làm học phí (probe 2026-09-17).
    const publicOnly = opts.publicOnly === true;
    const openClasses = (classes ?? [])
        .filter((c) => !opts.hideTrial || !TRIAL_RE.test(clean(c.className)))
        .map((c) => ({ ...c, tuition: (c.tuition ?? []).filter((t) => tuitionVisible(t, publicOnly)) }));
    const withFee = openClasses.filter((c) => (c.tuition ?? []).length > 0);
    const noFee = openClasses.filter((c) => !(c.tuition ?? []).length);
    const planList = (tuitionPlans ?? [])
        .filter((p) => !opts.hideTrial || !TRIAL_RE.test(String(p.name)))
        .filter((p) => tuitionVisible(p, publicOnly));
    const feeLine = (t: { planName: string; amount: number | string | null; currency: string; sessions: number | null; chargeType: string }) =>
        `${clean(t.planName)}: ${t.amount === null || t.amount === undefined ? "price on request" : fmtMoney(t.amount, t.currency)}${
            t.sessions ? ` / ${SESSIONS(t.sessions, L)}` : ""
        }`;
    const tuitionLines: string[] = ["class tuition (what parents pay to enrol — the ONLY source for fees; quote as written, never compute):"];
    for (const c of withFee) tuitionLines.push(`- ${clean(c.className)}: ${(c.tuition ?? []).map(feeLine).join(" | ")}`);
    if (noFee.length) {
        tuitionLines.push(`- no tuition configured for: ${noFee.map((c) => clean(c.className)).join(", ")} — say staff will confirm the fee; do NOT quote a pass or another class's price.`);
    }
    if (!withFee.length && !noFee.length) tuitionLines.push("- no class tuition configured — say staff will confirm the fee; do NOT quote a pass price as tuition.");
    // Gói chưa gắn lớp nào (center mới tạo bảng giá, chưa attach) — vẫn có ích khi khách hỏi "có gói nào".
    const attached = new Set(withFee.flatMap((c) => (c.tuition ?? []).map((t) => clean(t.planName))));
    const loose = planList.filter((p) => !attached.has(clean(p.name)));
    if (loose.length) {
        tuitionLines.push("tuition plans not tied to a specific class (ask staff which class they apply to):");
        for (const p of loose) {
            const amt = p.amount !== null && p.amount !== undefined ? fmtMoney(p.amount, p.currency) : p.pricePerSession ? `${fmtMoney(p.pricePerSession, p.currency)} per session` : "price on request";
            tuitionLines.push(`- ${clean(p.name)}: ${amt}${p.sessions ? ` / ${SESSIONS(p.sessions, L)}` : ""}`);
        }
    }
    parts.push(data("tuition", tuitionLines.join("\n")));

    // ── MoovPass (vé vào cửa / vé ngày / gói buổi) — KHÔNG phải học phí lớp. ──
    if (priceList.length) {
        parts.push(
            data(
                "passes",
                [
                    "MoovPass passes (entry / day / visit passes — NOT class tuition; mention only when asked about passes, entry tickets or visiting):",
                    ...priceList.map((p) => {
                        const unit = fmtUnit(p.unitType, p.unitCount, L, p.unit);
                        return `- ${clean(p.name)}: ${fmtMoney(p.price, p.currency)}${unit ? ` / ${unit}` : ""}`;
                    }),
                ].join("\n"),
            ),
        );
    }
    if (programs?.length) {
        // Cắt: course chỉ title/level/totalLessons/introduction — KHÔNG lessons (tool get_lesson_detail lo).
        const lines = programs.map((pg) => {
            const courses = (pg.courses ?? [])
                .map(
                    (c) =>
                        `  - [course#${c.courseId}] ${clean(c.title)}${c.level ? ` (level ${clean(c.level)})` : ""}${
                            c.totalLessons ? `, ${c.totalLessons} lessons` : ""
                        }${ageRange(c)}${
                            c.nextCourseIds?.length ? `, next: ${c.nextCourseIds.map((id) => `course#${id}`).join(", ")}` : ""
                        }${c.introduction ? `: ${clean(c.introduction).slice(0, 300)}` : ""}`,
                )
                .join("\n");
            return `* ${clean(pg.name)}${pg.description ? ` — ${clean(pg.description).slice(0, 400)}` : ""}\n${courses}`;
        });
        // Nhắc thẳng "no pricing here" ngay trong data: probe 2026-09-17 bắt được model bịa giá GÁN VÀO
        // TÊN CHƯƠNG TRÌNH (ví dụ "STEM Junior: 12.000.000 VND") khi không lớp nào có tuition — chỉ dựa
        // vào rule 1b ở system prompt không đủ, thêm câu nhắc deterministic ngay cạnh dữ liệu hay bị lợi dụng.
        parts.push(data("programs", ["(no pricing here — fees are only in the tuition/passes data blocks)", lines.join("\n")].join("\n")));
    }
    if (teachers?.length) {
        parts.push(
            data(
                "teachers",
                teachers
                    .map((t) =>
                        [clean(t.fullName), t.degree && clean(t.degree), t.areaOfExpertise && clean(t.areaOfExpertise), t.yearsOfExperience && `${clean(t.yearsOfExperience)} yrs`]
                            .filter(Boolean)
                            .join(" · "),
                    )
                    .join("\n"),
            ),
        );
    }
    if (reviews && (reviews.count > 0 || reviews.testimonials?.length)) {
        const tms = (reviews.testimonials ?? [])
            .filter((t) => !t.pending)
            .slice(0, 3)
            .map((t) => `- "${clean(t.content).slice(0, 200)}" — ${clean(t.customerName)}${t.program ? `, ${clean(t.program)}` : ""}`);
        // Chỉ có testimonial (0 review) → không in "average: 0.0/5 from 0 reviews": model đọc thành
        // "trung tâm bị chấm 0 sao" (review AI 2026-09-25 P2-4).
        const lines = [...(reviews.count > 0 ? [`average: ${reviews.average.toFixed(1)}/5 from ${reviews.count} reviews`] : []), ...tms];
        if (lines.length) parts.push(data("reviews", lines.join("\n")));
    }
    if (events?.length) {
        const fmt = (iso: string | null | undefined) => (iso ? clean(iso).replace("T", " ").slice(0, 16) : "");
        const lines = [...events]
            .sort((a, b) => String(a.startDate).localeCompare(String(b.startDate)))
            .slice(0, 5)
            .map((e) => {
                const when = [fmt(e.startDate), e.endDate ? fmt(e.endDate) : ""].filter(Boolean).join(" → ");
                const price = e.price === null || e.price === undefined ? "" : Number(e.price) === 0 ? "free" : `price ${fmtMoney(e.price, pricing?.[0]?.currency)}`;
                return `- ${clean(e.title)}${e.tag ? ` [${clean(e.tag)}]` : ""}: ${when}${e.location ? ` @ ${clean(e.location)}` : ""}${price ? ` — ${price}` : ""}${e.full ? " — FULL" : ""}${e.description ? `. ${clean(e.description).slice(0, 160)}` : ""}`;
            });
        parts.push(data("events", ["upcoming events (already filtered: active, not ended):", ...lines].join("\n")));
    }
    if (classes?.length) {
        // KHÔNG đưa capacity/enrolled (đổi liên tục → phá cache; và rule 6 chỉ cho nói số chỗ từ tool).
        // Lớp đã đầy (open=false) vẫn liệt kê nhưng gắn FULL — trước đây nằm chung "open for enrollment" nên
        // "so sánh Kids A và Kids B" không nhắc Kids B hết chỗ. Đổi hiếm (lớp đầy) → cache prefix ít vỡ.
        const lines = [...classes]
            .sort((a, b) => clean(a.className).localeCompare(clean(b.className)))
            .slice(0, 20)
            .map((c) => `- ${clean(c.className)}${c.teacherName ? ` — teacher ${clean(c.teacherName)}` : ""}${c.numberOfSessions ? `, ${c.numberOfSessions} sessions` : ""}${c.open === false ? " — FULL (do not invite to enrol)" : ""}`);
        parts.push(data("classes", ["classes (for exact seats left call get_classes; fees are in <data type=\"tuition\">):", ...lines].join("\n")));
    }
    const sug = (suggested ?? [])
        .filter((s) => typeof s === "string" && s.trim() && (!opts.hideTrial || !TRIAL_RE.test(s)))
        .slice(0, 5);
    if (sug.length) parts.push(data("suggested_questions", sug.map((s) => `- ${clean(s)}`).join("\n")));

    return { profile, text: parts.join("\n\n"), suggested: sug };
}

/**
 * Độ tuổi khóa học do trung tâm nhập (AI_INSIGHTS_PROPOSAL §3.1). Chỉ in khi có số thật —
 * thiếu thì im lặng để model hỏi lại phụ huynh thay vì đoán tuổi từ tên khóa.
 */
export function ageRange(c: { minAge?: number | null; maxAge?: number | null }): string {
    const min = c.minAge ?? null;
    const max = c.maxAge ?? null;
    if (min !== null && max !== null) return `, ages ${min}-${max}`;
    if (min !== null) return `, ages ${min}+`;
    if (max !== null) return `, ages up to ${max}`;
    return "";
}
