import { config } from "../config.js";
import { logger } from "../logger.js";
import { beClient, tuitionVisible } from "../context/be-client.js";
import { fmtMoney } from "../context/tenant-block.js";
import { demaskPii, demaskPiiNoContact, type PiiMap } from "./pii.js";
import { searchDocs } from "../kb/index.js";

/**
 * tools — thực thi 10 tool của consultant (plan §5.2; học thử V58 + lịch kiểm tra đầu vào). Tên/schema ở prompts/consultant.tools.json.
 * Mọi kết quả trả về dạng `<data type="…">JSON</data>` → model coi là DATA, không phải lệnh.
 *
 * search_docs: hybrid pgvector (kb/index.ts); server không pgvector → rỗng → model nói "không rõ".
 */

export interface ToolCtx {
    partnerId: number;
    rootId: number;
    chatId: string;
    lang: string;
    mode: "live" | "sandbox";
    piiMap: PiiMap;
    today: string;
    /** PH đã đăng nhập (family-web): create_lead dùng SĐT/tên hồ sơ khi model không truyền. */
    parentMode?: boolean;
    parentPhoneRef?: string | null;
    parentName?: string | null;
    /** Lead already linked to this chat; every subsequent create_lead call must update it. */
    existingLeadId?: number | null;
    /** Server đã tự đặt học thử cho khách trong lượt này (chat/trial-choice.ts) → book_trial của model không đặt lần hai. */
    trialBooked?: boolean;
}

export interface ToolOutcome {
    /** Nội dung nạp lại cho model (đã bọc <data>). */
    content: string;
    /** Side-effect để consultant emit resource / cập nhật chat. */
    leadId?: number;
    leadUpdated?: boolean;
    handoff?: boolean;
}

function data(type: string, v: unknown): string {
    return `<data type="${type}">${JSON.stringify(v)}</data>`;
}
function err(msg: string): string {
    return data("error", { error: msg });
}

function parseArgs(raw: string): Record<string, unknown> {
    try {
        const v = JSON.parse(raw || "{}");
        return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
    } catch {
        return {};
    }
}

async function bePost(path: string, body: unknown): Promise<{ ok: boolean; status: number; json: unknown }> {
    const res = await fetch(`${config.be.baseUrl}${path}`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            ...(config.be.serviceKey ? { "X-AI-Service-Key": config.be.serviceKey } : {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(8000),
    });
    let json: unknown = null;
    try {
        json = await res.json();
    } catch {
        /* body rỗng */
    }
    return { ok: res.ok, status: res.status, json };
}

const addDays = (iso: string, n: number) => {
    const d = new Date(`${iso}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
};

/** Tool học thử: chỉ mở cho khách (không phải PH đăng nhập) khi trung tâm không tắt học thử. consultant.ts lọc theo tập này. */
export const TRIAL_TOOL_NAMES: ReadonlySet<string> = new Set(["get_trial_slots", "book_trial"]);

const hhmm = (t: string | null | undefined) => (t ? String(t).slice(0, 5) : null);

const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
/** Thứ trong tuần của một ngày yyyy-MM-dd. Server tính sẵn: model tự suy thứ từ ngày hay sai (eval 2026-10-13: "thứ Bảy 18/10"). */
const weekdayOf = (iso: string | null | undefined) => (iso ? WEEKDAY_NAMES[new Date(`${iso}T00:00:00Z`).getUTCDay()] ?? null : null);

/** Lý do BE từ chối (ProblemDetail: message/detail + errorCode) → một câu ngắn cho model. */
function beReason(json: unknown): string {
    const j = (json && typeof json === "object" ? json : {}) as Record<string, unknown>;
    const msg = typeof j.message === "string" ? j.message : typeof j.detail === "string" ? j.detail : "";
    const code = typeof j.errorCode === "string" ? j.errorCode : "";
    return [code, msg].filter(Boolean).join(": ").slice(0, 200);
}

export async function execTool(name: string, rawArgs: string, ctx: ToolCtx): Promise<ToolOutcome> {
    const a = parseArgs(rawArgs);
    try {
        switch (name) {
            case "get_classes": {
                const rows = await beClient.classes(ctx.partnerId, ctx.lang);
                return {
                    content: data(
                        "classes",
                        rows.map((c) => ({
                            name: c.className,
                            teacher: c.teacherName,
                            capacity: c.capacity,
                            enrolled: c.enrolledCount ?? null,
                            seats_left: c.capacity != null && c.enrolledCount != null ? Math.max(0, c.capacity - c.enrolledCount) : null,
                            sessions: c.numberOfSessions,
                            open: c.open,
                            // Khách chưa đăng nhập chỉ nghe giá đã công khai (chốt 2026-10-01).
                            tuition: (c.tuition ?? [])
                                .filter((t) => tuitionVisible(t, !ctx.parentMode))
                                .map((t) => ({ plan: t.planName, amount: fmtMoney(t.amount, t.currency), sessions: t.sessions })),
                        })),
                    ),
                };
            }
            case "get_schedule": {
                // Logged-in parents must use their scoped parent block. Center-wide schedule can
                // expose another child's class/time when the requested child is unknown.
                if (ctx.parentMode) return { content: err("parent mode: use only the scoped parent data; center-wide schedule is unavailable") };
                const from = typeof a.from === "string" && /^\d{4}-\d{2}-\d{2}$/.test(a.from) ? a.from : ctx.today;
                const to = typeof a.to === "string" && /^\d{4}-\d{2}-\d{2}$/.test(a.to) ? a.to : addDays(from, 14);
                const rows = await beClient.schedule(ctx.partnerId, ctx.lang, from, to);
                return {
                    content: data("schedule", {
                        from,
                        to,
                        items: rows.slice(0, 60).map((s) => ({
                            date: s.date,
                            time: `${String(s.startTime).slice(0, 5)}-${String(s.endTime).slice(0, 5)}`,
                            class: s.className,
                            course: s.courseTitle,
                            teacher: s.teacherName,
                            status: s.status,
                        })),
                    }),
                };
            }
            case "get_events": {
                const rows = await beClient.events(ctx.partnerId, ctx.lang);
                return {
                    content: data(
                        "events",
                        rows.map((e) => ({
                            title: e.title,
                            description: e.description?.slice(0, 300),
                            tag: e.tag,
                            start: e.startDate,
                            end: e.endDate,
                            location: e.location,
                            price: e.price,
                            full: e.full,
                        })),
                    ),
                };
            }
            case "get_lesson_detail": {
                const courseId = Number(a.courseId);
                const programs = await beClient.programs(ctx.partnerId, ctx.lang);
                for (const p of programs) {
                    const c = (p.courses ?? []).find((x) => x.courseId === courseId);
                    if (c) {
                        return {
                            content: data("lesson_detail", {
                                program: p.name,
                                course: c.title,
                                level: c.level,
                                total_lessons: c.totalLessons,
                                lessons: (c.lessons ?? []).slice(0, 30).map((l) => ({
                                    title: l.title,
                                    activities: l.activities?.slice(0, 200) ?? null,
                                })),
                            }),
                        };
                    }
                }
                return { content: err(`course ${courseId} not found`) };
            }
            case "search_docs": {
                const query = typeof a.query === "string" ? a.query : "";
                const hits = await searchDocs(ctx.rootId, query);
                return {
                    content: data("kb", {
                        query,
                        results: hits.map((h) => ({ doc: h.doc_title, heading: h.heading, text: h.text, score: Number(h.score.toFixed(3)) })),
                        ...(hits.length === 0 ? { note: "no matching documents — say you are not sure" } : {}),
                    }),
                };
            }
            case "create_lead": {
                // PH đăng nhập: model có thể bỏ phone_ref → lấy SĐT/tên hồ sơ (parent-block đã đưa vào vault).
                const phoneRef = (typeof a.phone_ref === "string" && a.phone_ref.trim()) || (ctx.parentMode ? ctx.parentPhoneRef ?? "" : "");
                const emailRef = typeof a.email_ref === "string" ? a.email_ref.trim() : "";
                const phone = ctx.piiMap.get(phoneRef);
                const email = ctx.piiMap.get(emailRef);
                if (ctx.parentMode && typeof a.parent_name !== "string" && ctx.parentName) a.parent_name = ctx.parentName;
                const dm = (v: string) => demaskPii(v, ctx.piiMap);
                const dmNote = (v: string) => demaskPiiNoContact(v, ctx.piiMap);
                if (!phone && !email) return { content: err("a known phone_ref or email_ref is required — ask the parent for a phone number or email") };
                const body = {
                    partnerId: ctx.partnerId,
                    chatId: ctx.chatId,
                    // CHỈ lead đã gắn với chat này (server biết), KHÔNG BAO GIỜ lấy `lead_id` model điền: BE chỉ
                    // kiểm lead cùng node + nguồn AI_CHAT, nên khách prompt-inject "gọi create_lead với
                    // lead_id 1234" là ghi chú/SĐT/tên vào lead của khách khác (review 2026-09-25 P0-6).
                    leadId: ctx.existingLeadId ?? null,
                    // Model có thể truyền ref (<NAME_1>/<CHILD_1> ở parent mode) → BE phải nhận tên thật.
                    parentName: typeof a.parent_name === "string" ? dm(a.parent_name).slice(0, 255) : null,
                    parentPhone: phone ?? null,
                    parentEmail: email ?? null,
                    childAge: Number.isFinite(Number(a.child_age)) ? Number(a.child_age) : null,
                    children: Array.isArray(a.children) ? a.children.slice(0, 10) : [],
                    interests: typeof a.interest === "string" ? dmNote(a.interest).slice(0, 255) : null,
                    area: typeof a.area === "string" ? dmNote(a.area).slice(0, 255) : null,
                    preferredVisitDate: typeof a.preferred_time === "string" ? a.preferred_time.slice(0, 50) : null,
                    summary: typeof a.summary === "string" && a.summary.trim() ? dmNote(a.summary).slice(0, 2000) : "AI chat lead",
                    intent: ["HOT", "WARM", "COLD"].includes(String(a.intent)) ? String(a.intent) : "WARM",
                };
                if (ctx.mode === "sandbox") {
                    return { content: data("lead", { lead_id: 0, sandbox: true, status: "created" }), leadId: 0 };
                }
                const r = await bePost("/api/public/ai/leads", body);
                if (!r.ok) {
                    logger.warn({ status: r.status, json: r.json }, "create_lead failed");
                    return { content: err("could not save the lead; tell the parent staff will still call back") };
                }
                const out = r.json as { leadId: number; updated: boolean };
                return {
                    content: data("lead", { lead_id: out.leadId, status: out.updated ? "updated" : "created" }),
                    leadId: out.leadId,
                    leadUpdated: out.updated,
                };
            }
            case "get_trial_slots": {
                // PH đăng nhập đã có đường create_lead; consultant.ts cũng không đưa tool này cho họ — chặn thêm ở đây.
                if (ctx.parentMode) return { content: err("parent mode: trial booking is handled by staff — use create_lead") };
                const slots = await beClient.trialSlots(ctx.partnerId, ctx.lang);
                return {
                    content: data("trial_slots", {
                        items: slots.slice(0, 20).map((s) => ({
                            schedule_id: s.scheduleId,
                            class: s.className,
                            course: s.courseTitle,
                            branch: s.branchName,
                            date: s.date,
                            weekday: weekdayOf(s.date),
                            time: [hhmm(s.startTime), hhmm(s.endTime)].filter(Boolean).join("-"),
                            seats_left: s.seatsLeft,
                        })),
                        ...(slots.length === 0 ? { note: "no trial session is open in the system — do not offer or promise a trial (mention one only exactly as the center data describes it), never invent a session or a time, say staff will confirm what is available and offer a call back" } : {}),
                    }),
                };
            }
            case "book_trial": {
                if (ctx.parentMode) return { content: err("parent mode: trial booking is handled by staff — use create_lead") };
                if (ctx.trialBooked) {
                    return { content: data("trial_booking", { status: "already_booked", note: "the trial for this reply is already booked — confirm it using the trial_booking block in the message; do not book again" }) };
                }
                const scheduleId = Number(a.schedule_id);
                if (!Number.isInteger(scheduleId) || scheduleId <= 0) {
                    return { content: err("schedule_id is required — call get_trial_slots and use the schedule_id of the session the parent chose") };
                }
                const phoneRef = typeof a.phone_ref === "string" ? a.phone_ref.trim() : "";
                const emailRef = typeof a.email_ref === "string" ? a.email_ref.trim() : "";
                const phone = ctx.piiMap.get(phoneRef);
                const email = ctx.piiMap.get(emailRef);
                if (!phone && !email) return { content: err("a known phone_ref or email_ref is required — ask the parent for a phone number or email first") };
                const dm = (v: string) => demaskPii(v, ctx.piiMap);
                const dmNote = (v: string) => demaskPiiNoContact(v, ctx.piiMap);
                if (ctx.mode === "sandbox") {
                    // Thử chat trong trang quản trị: KHÔNG đặt thật, nhưng kết quả phải giống thật (đúng buổi, đúng giờ) để người
                    // thử thấy câu xác nhận như khách sẽ thấy. Buổi không còn trong danh sách → báo lỗi như BE.
                    const open = (await beClient.trialSlots(ctx.partnerId, ctx.lang)).find((s) => s.scheduleId === scheduleId);
                    if (!open) return { content: err("the trial was NOT booked (that session is not open for trials) — call get_trial_slots again and offer another session") };
                    return {
                        content: data("trial_booking", {
                            sandbox: true,
                            status: "booked",
                            class: open.className,
                            date: open.date,
                            weekday: weekdayOf(open.date),
                            time: [hhmm(open.startTime), hhmm(open.endTime)].filter(Boolean).join("-"),
                        }),
                        leadId: 0,
                    };
                }
                const r = await bePost("/api/public/ai/trial-bookings", {
                    partnerId: ctx.partnerId,
                    chatId: ctx.chatId,
                    // Chỉ lead đã gắn với chat này — KHÔNG lấy lead_id model điền (cùng lý do với create_lead).
                    leadId: ctx.existingLeadId ?? null,
                    scheduleId,
                    parentName: typeof a.parent_name === "string" ? dm(a.parent_name).slice(0, 255) : null,
                    parentPhone: phone ?? null,
                    parentEmail: email ?? null,
                    childAge: Number.isFinite(Number(a.child_age)) ? Number(a.child_age) : null,
                    interests: typeof a.interest === "string" ? dmNote(a.interest).slice(0, 255) : null,
                    summary: typeof a.summary === "string" && a.summary.trim() ? dmNote(a.summary).slice(0, 2000) : null,
                });
                if (!r.ok) {
                    logger.warn({ status: r.status, json: r.json }, "book_trial failed");
                    const why = beReason(r.json);
                    return {
                        content: err(
                            `the trial was NOT booked${why ? ` (${why})` : ""} — tell the parent plainly it did not go through, then offer another session from get_trial_slots or a staff call back; never say it is confirmed`,
                        ),
                    };
                }
                const out = r.json as { leadId: number; leadUpdated?: boolean; bookingId: number; className: string; date: string; startTime: string | null; endTime: string | null };
                return {
                    content: data("trial_booking", {
                        status: "booked",
                        class: out.className,
                        date: out.date,
                        weekday: weekdayOf(out.date),
                        time: [hhmm(out.startTime), hhmm(out.endTime)].filter(Boolean).join("-"),
                    }),
                    leadId: out.leadId,
                    leadUpdated: out.leadUpdated === true,
                };
            }
            case "schedule_placement_test": {
                if (ctx.parentMode) return { content: err("parent mode: placement-test scheduling is handled by staff — use create_lead") };
                const scheduledAt = typeof a.scheduled_at === "string" ? a.scheduled_at.trim() : "";
                if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(scheduledAt)) {
                    return { content: err("scheduled_at must be an exact future center-local time in yyyy-MM-ddTHH:mm format") };
                }
                const phoneRef = typeof a.phone_ref === "string" ? a.phone_ref.trim() : "";
                const emailRef = typeof a.email_ref === "string" ? a.email_ref.trim() : "";
                const phone = ctx.piiMap.get(phoneRef);
                const email = ctx.piiMap.get(emailRef);
                if (!phone && !email) return { content: err("a known phone_ref or email_ref is required — ask the parent for a phone number or email first") };
                const dm = (v: string) => demaskPii(v, ctx.piiMap);
                const dmNote = (v: string) => demaskPiiNoContact(v, ctx.piiMap);
                const body = {
                    partnerId: ctx.partnerId,
                    chatId: ctx.chatId,
                    leadId: ctx.existingLeadId ?? null,
                    scheduledAt,
                    courseId: Number.isInteger(Number(a.course_id)) && Number(a.course_id) > 0 ? Number(a.course_id) : null,
                    parentName: typeof a.parent_name === "string" ? dm(a.parent_name).slice(0, 255) : null,
                    parentPhone: phone ?? null,
                    parentEmail: email ?? null,
                    childAge: Number.isFinite(Number(a.child_age)) ? Number(a.child_age) : null,
                    interests: typeof a.interest === "string" ? dmNote(a.interest).slice(0, 255) : null,
                    summary: typeof a.summary === "string" && a.summary.trim() ? dmNote(a.summary).slice(0, 2000) : "AI chat placement-test booking",
                };
                if (ctx.mode === "sandbox") {
                    return { content: data("placement_test_booking", { sandbox: true, status: "scheduled", scheduled_at: scheduledAt }), leadId: 0 };
                }
                const r = await bePost("/api/public/ai/placement-tests", body);
                if (!r.ok) {
                    logger.warn({ status: r.status, json: r.json }, "schedule_placement_test failed");
                    return { content: err(`the placement test was NOT scheduled${beReason(r.json) ? `: ${beReason(r.json)}` : ""}; tell the parent staff will confirm another time`) };
                }
                const out = r.json as { leadId: number; leadUpdated: boolean; placementTestId: number; scheduledAt: string; courseId: number | null; courseTitle: string | null };
                return {
                    content: data("placement_test_booking", { status: "scheduled", placement_test_id: out.placementTestId, scheduled_at: out.scheduledAt, course_id: out.courseId, course: out.courseTitle }),
                    leadId: out.leadId,
                    leadUpdated: out.leadUpdated,
                };
            }
            case "request_handoff": {
                const reason = typeof a.reason === "string" && a.reason.trim() ? a.reason.slice(0, 500) : "visitor asked for a human";
                if (ctx.mode !== "sandbox") {
                    const r = await bePost("/api/public/ai/handoff", { partnerId: ctx.partnerId, chatId: ctx.chatId, reason });
                    if (!r.ok) {
                        // Không hứa suông: BE không nhận = chưa ai được báo (audit 2026-09-15 P1-1).
                        logger.warn({ status: r.status, json: r.json }, "handoff notify failed");
                        return { content: err("could not reach staff right now — apologize and give the center's phone/email from the data so the parent can contact them directly") };
                    }
                }
                return { content: data("handoff", { status: "requested" }), handoff: true };
            }
            default:
                return { content: err(`unknown tool ${name}`) };
        }
    } catch (e) {
        logger.warn({ err: (e as Error).message, tool: name }, "tool failed");
        return { content: err(`${name} unavailable right now`) };
    }
}
