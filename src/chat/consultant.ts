import { config } from "../config.js";
import { logger } from "../logger.js";
import { PROVIDER_CONTENT_KEY, streamChat, type LlmMessage, type ToolCallOut } from "../llm/gateway.js";
import type { Usage } from "../llm/cost.js";
import { creditsForChat, shapeOf } from "../llm/credits.js";
import { abandonSpend, reserveSpend, settleSpend, type SpendHandle } from "../billing/gate.js";
import { BeNotFound } from "../context/be-client.js";
import { buildTenantBlock, TRIAL_RE } from "../context/tenant-block.js";
import { buildParentBlock, maskKnownNames } from "../context/parent-block.js";
import { detectLang } from "../prompt/lang-detect.js";
import { beClient } from "../context/be-client.js";
import { buildConsultantMessages, CONSULTANT_PROMPT_VERSION, CONSULTANT_TOOLS, META_EXTRACT_PROMPT } from "../prompt/builder.js";
import { MetaStreamFilter, parseMeta, type MetaBlock } from "./meta.js";
import { findUngroundedNumbers } from "./grounding.js";
import { searchDocs } from "../kb/index.js";
import { demaskPii, maskPii, remaskKnown } from "./pii.js";
import { execTool, TRIAL_TOOL_NAMES, type ToolCtx, type ToolOutcome } from "./tools.js";
import { parseTrialSlots, pickTrialSession, type TrialSlotView } from "./trial-choice.js";
import * as repo from "../repo/chats.js";

/**
 * consultant — 1 lượt chat (plan §5.1), độc lập transport (WS gọi vào đây).
 *
 * gate (partner, aiEnabled, quota) → mask PII → load chat/history → build messages
 * → LLM stream với 9 tools (2 tool học thử chỉ cho khách) → tool_call → exec → append → gọi tiếp (≤4 vòng, vòng cuối tool_choice none)
 * → filter (de-mask + META) → persist (masked) → resource{suggested_questions|lead_captured|handoff} → done.
 *
 * Lỗi LLM/BE → câu fallback + resource handoff, không treo widget.
 */

export interface TurnRequest {
    partnerId: number;
    customerId: number;
    chatId: string;
    language: string;
    message: string;
    mode: "live" | "sandbox";
    /** JWT của phụ huynh (family-web). Có → nạp ngữ cảnh con/lịch từ BE (BE tự xác thực). */
    authToken?: string;
}

export type Frame =
    | { type: "chunk"; data: { token: string } }
    | {
          type: "resource";
          data:
              | { type: "suggested_questions"; questions: string[] }
              | { type: "handoff"; reason: string }
              | { type: "lead_captured"; lead_id: number; updated: boolean };
      }
    | { type: "done"; data: { final_content: string } }
    | { type: "stop"; data: { stopped: true; stop_reason: string } };

export type Emit = (f: Frame) => void;

/** Tối đa vòng gọi LLM 1 lượt (plan §16.5). Vòng cuối ép trả lời, không tool. */
const MAX_ROUNDS = 4;

/** Số tin gần nhất (cả hai phía) xét để biết cuộc trò chuyện đang nói về học thử. */
const TRIAL_CONTEXT_MESSAGES = 4;
/** Cuộc trò chuyện đang nói về học thử: tin mới nhất hoặc vài tin trước có nhắc học thử (đa ngữ — TRIAL_RE). */
/**
 * TC-G-06: deterministic KB preflight for public chat. Returns a compact <data> block or null.
 * Kept outside the tool loop so a paraphrased question cannot silently lose grounding.
 */
async function prefetchKbHits(rootId: number, question: string): Promise<string | null> {
    try {
        const hits = await searchDocs(rootId, question, 3, 0.45);
        if (hits.length === 0) return null;
        const body = hits.map((h) =>
            `- ${h.doc_title}${h.heading ? ` › ${h.heading}` : ""}: ${h.text.replace(/<\/?data[^>]*>/gi, " ")}`,
        ).join("\n");
        return `<data type="kb_prefetch">\n${body}\n</data>\nWhen you use a line above, cite its document title and heading in the answer.`;
    } catch {
        return null;
    }
}

export function trialConversation(userMasked: string, history: { content: string }[]): boolean {
    return TRIAL_RE.test(userMasked) || history.slice(-TRIAL_CONTEXT_MESSAGES).some((h) => TRIAL_RE.test(h.content));
}
/**
 * Đi kèm khối `<data type="trial_slots">` mà server tự lấy (xem runTurn). Không dựa vào việc model nhớ gọi get_trial_slots:
 * model nhỏ hay viết "để em kiểm tra lịch" rồi không gọi tool, và hay hứa "em sẽ đặt" mà không gọi book_trial.
 */
export const TRIAL_HINT =
    '<server_hint>The conversation is about a trial class. The sessions open for booking right now are in the <data type="trial_slots"> block above (schedule_id is internal: use it only for book_trial, never show it). Offer ONLY sessions from that block. If it is empty, the center has NO trial session open in the system: do not offer or promise a trial (mention one only exactly as the center data describes it), never invent a session or a time, say staff will confirm what is available, and ask for a phone number or email so staff can call back. When the parent has chosen a session and a phone or email reference is known (in this message or in lead_state), CALL book_trial in THIS reply with that session\'s schedule_id — do not call create_lead for it and never say you will book it later. If the parent has not chosen a session yet, ask which one; if no contact is known yet, ask for a phone number or email first.</server_hint>';
/** Server vừa đặt chỗ thành công (trial-choice → book_trial): model chỉ xác nhận bằng số liệu BE trả. */
export const TRIAL_BOOKED_HINT =
    '<server_hint>The server just booked the trial class shown in <data type="trial_booking"> above. Your reply MUST begin with ONE sentence confirming the booking — the class, the weekday, the date and the time exactly as in that block (no other date or time) — and this replaces the usual "noted your number" acknowledgement. Then end with the closing question (if the name of the parent is still unknown you may ask for it). The lead is already saved: do not call book_trial or create_lead again and do not ask for the phone or email again.</server_hint>';
/** Server đã thử đặt buổi khách chọn nhưng BE từ chối. */
export const TRIAL_FAILED_HINT =
    '<server_hint>The server tried to book the trial session the parent chose and it did NOT go through (see the error above). Say so plainly in one sentence with the reason (for example the session just filled up), then offer another session from the <data type="trial_slots"> block or a staff call back. Never say the trial is confirmed.</server_hint>';

/** Ref liên hệ đã biết: vừa gõ trong lượt này, hoặc lead_state từ lượt trước (còn trong vault). */
function knownContactRefs(added: Map<string, string>, leadState: Record<string, unknown>, piiMap: Map<string, string>) {
    const pick = (prefix: string, key: string): string | null => {
        const fresh = [...added.keys()].find((k) => k.startsWith(prefix));
        if (fresh) return fresh;
        const known = leadState[key];
        return typeof known === "string" && piiMap.has(known) ? known : null;
    };
    return { phoneRef: pick("<PHONE_", "phone_ref"), emailRef: pick("<EMAIL_", "email_ref") };
}

export const PRIMARY_LANGS = ["vi", "en", "zh", "th", "id", "ms", "fr", "es"] as const;
type PrimaryLang = (typeof PRIMARY_LANGS)[number];
/** Cho phép lookup locale runtime và buộc khai báo đủ 8 ngôn ngữ chính. */
type LocalizedText = Record<string, string> & Record<PrimaryLang, string>;

const FALLBACK: LocalizedText = {
    vi: "Dạ em xin phép ghi nhận câu hỏi của anh/chị, nhân viên trung tâm sẽ liên hệ lại sớm nhất ạ.",
    en: "Thank you — I've noted your question and a staff member will get back to you shortly.",
    th: "ขอบคุณค่ะ ทางศูนย์ได้รับคำถามของคุณแล้ว เจ้าหน้าที่จะติดต่อกลับโดยเร็วที่สุดค่ะ",
    id: "Terima kasih — pertanyaan Anda sudah kami catat, staf kami akan segera menghubungi Anda.",
    ms: "Terima kasih — soalan anda telah dicatat, kakitangan kami akan menghubungi anda tidak lama lagi.",
    zh: "感谢您的提问，我们已记录，工作人员会尽快与您联系。",
    fr: "Merci — votre question a bien été notée et un membre de l'équipe vous recontactera prochainement.",
    es: "Gracias — hemos anotado su pregunta y un miembro del equipo se pondrá en contacto con usted pronto.",
};
const NOT_CONFIGURED: LocalizedText = {
    vi: "Trợ lý AI của trung tâm này chưa được kích hoạt. Anh/chị vui lòng liên hệ trực tiếp trung tâm ạ.",
    en: "This center's AI assistant is not available yet. Please contact the center directly.",
    zh: "该中心的 AI 助手尚未启用。请直接联系中心。",
    th: "ผู้ช่วย AI ของศูนย์นี้ยังไม่เปิดใช้งาน กรุณาติดต่อศูนย์โดยตรง",
    id: "Asisten AI pusat ini belum tersedia. Silakan hubungi pusat secara langsung.",
    ms: "Pembantu AI pusat ini belum tersedia. Sila hubungi pusat secara terus.",
    fr: "L'assistant IA de ce centre n'est pas encore disponible. Veuillez contacter directement le centre.",
    es: "El asistente de IA de este centro aún no está disponible. Póngase en contacto directamente con el centro.",
};
const QUOTA: LocalizedText = {
    vi: "Trợ lý AI tạm hết lượt trong tháng này. Anh/chị vui lòng để lại thông tin, nhân viên sẽ liên hệ lại ạ.",
    en: "The AI assistant has reached its monthly limit. Please leave your contact and staff will reach out.",
    zh: "AI 助手已达到本月使用上限。请留下您的联系方式，工作人员会与您联系。",
    th: "ผู้ช่วย AI ถึงขีดจำกัดรายเดือนแล้ว กรุณาทิ้งข้อมูลติดต่อไว้ แล้วเจ้าหน้าที่จะติดต่อกลับ",
    id: "Asisten AI telah mencapai batas bulanan. Silakan tinggalkan informasi kontak Anda dan staf akan menghubungi Anda.",
    ms: "Pembantu AI telah mencapai had bulanan. Sila tinggalkan maklumat hubungan anda dan kakitangan akan menghubungi anda.",
    fr: "L'assistant IA a atteint sa limite mensuelle. Veuillez laisser vos coordonnées et l'équipe vous contactera.",
    es: "El asistente de IA ha alcanzado su límite mensual. Deje sus datos de contacto y el equipo se comunicará con usted.",
};

function pickLang(requested: string, tenantLang: string | undefined): string {
    const l = (requested || "").toLowerCase().slice(0, 2);
    if (l && l !== "au") return l;
    // Không biết ngôn ngữ tenant → mặc định tiếng Anh (sản phẩm đa quốc gia).
    return (tenantLang || "en").toLowerCase().slice(0, 2);
}

function todayIn(tz: string | undefined): string {
    try {
        return new Intl.DateTimeFormat("en-CA", { timeZone: tz || "Asia/Singapore" }).format(new Date()); // khớp BE TimeZoneResolver.DEFAULT_ZONE
    } catch {
        return new Date().toISOString().slice(0, 10);
    }
}

/**
 * Gộp lead_state từ META vào state cũ: CHỈ giá trị non-null đè. Template META liệt kê đủ key với
 * null, model nhỏ hay "quên" 1 field ở lượt sau → null đè mất phone_ref/parent_name đã có → AI hỏi
 * lại tên/tuổi (vi phạm rule 4) và `nameArrived` kích hoạt create_lead thừa (review 2026-09-16).
 * Sửa thông tin ("thực ra bé 5 tuổi") luôn là giá trị mới non-null nên latest-wins vẫn giữ.
 *
 * Cùng lý do với null: template META trong prompt có sẵn `"children":[]` và `"intent":"COLD"` — model
 * chép nguyên template là XOÁ danh sách con + HẠ lead HOT về COLD (review 2026-09-25 P0-5). Nên:
 * mảng rỗng không đè, intent chỉ tăng (COLD < WARM < HOT).
 *
 * consultant-v9 đổi template sang `null` và mô tả kiểu ở dòng giải thích → model có thể chép kiểu
 * ("HOT|WARM|COLD", `{"age":"integer"}`) thay cho giá trị. `cleanLeadValue` loại mọi giá trị sai kiểu
 * trước khi gộp; tuổi ngoài 0–30 cũng bị loại (BE `@Max(30)` từ chối cả lead).
 */
const INTENT_RANK: Record<string, number> = { COLD: 0, WARM: 1, HOT: 2 };
const validAge = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 30;
function cleanLeadValue(key: string, v: unknown): unknown {
    if (v === null || v === undefined || (typeof v === "string" && !v.trim())) return undefined;
    // lead_id do server ghi (persist) — model chép/sửa số này trong META thì bỏ qua.
    if (key === "lead_id") return undefined;
    if (key === "intent") return typeof v === "string" && v in INTENT_RANK ? v : undefined;
    if (key === "child_age") {
        const n = typeof v === "string" && /^\d{1,2}$/.test(v.trim()) ? Number(v) : v;
        return validAge(n) ? n : undefined;
    }
    if (key === "children") {
        if (!Array.isArray(v)) return undefined;
        const kids = v.flatMap((c) => {
            if (!c || typeof c !== "object") return [];
            const o = c as Record<string, unknown>;
            if (!validAge(o.age)) return [];
            // Không thêm `interest: null` khi thiếu: so với state cũ (`{"age":5}`) sẽ thành "đổi thông tin" giả.
            return [typeof o.interest === "string" && o.interest.trim() ? { age: o.age, interest: o.interest } : { age: o.age }];
        });
        return kids.length ? kids : undefined;
    }
    if (Array.isArray(v) && v.length === 0) return undefined;
    return v;
}
export function mergeLeadState(prev: Record<string, unknown>, next: Record<string, unknown> | undefined): Record<string, unknown> {
    const out = { ...prev };
    for (const [k, raw] of Object.entries(next ?? {})) {
        const v = cleanLeadValue(k, raw);
        if (v === undefined) continue;
        if (k === "intent" && typeof out.intent === "string"
            && (INTENT_RANK[v as string] ?? -1) < (INTENT_RANK[out.intent] ?? -1)) continue;
        out[k] = v;
    }
    return out;
}

/** Dạng so sánh ổn định: object sort key (model đổi thứ tự key không phải "thay đổi"). */
function canonical(v: unknown): string {
    if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
    if (v && typeof v === "object") {
        const o = v as Record<string, unknown>;
        return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
    }
    return String(v ?? "").trim();
}

const REFUND_UNANSWERED_RE = /(?:kh[oô]ng\s+(?:c[oó]\s+)?th[oô]ng\s+tin|kh[oô]ng\s+ch[aắ]c|ch[uư]a\s+c[oó]|(?:not|no)\s+sure|no\s+information|don['’]?t\s+(?:have|know)(?:\s+that)?\s+information|cannot\s+(?:confirm|answer))/iu;

/** META is advisory; refund only when the visible reply explicitly admits missing information. */
export function shouldRefundUnanswered(answered: boolean | undefined, reply: string): boolean {
    return answered === false && REFUND_UNANSWERED_RE.test(reply);
}

// (?:có|đi|được|nghỉ)\s*học: cụm hỏi điểm danh không có từ "lịch/giờ/thứ" ("hôm nay có học
// không", "đi học không", "được nghỉ không") — thiếu cụm này khiến unknownChildMention() (dùng
// chung trigger) không chạy, lộ lịch thật của con khác dưới tên bé không có trong hồ sơ (probe
// 2026-09-17: "Bé Na ... hôm nay có học không?" / "Con Mai hôm nay đi học không?" đều lọt qua).
const SCHEDULE_QUERY_RE =
    /(?:lịch|lich hoc|ngày\s+nào|ngay\s+nao|thời\s*gian|thoi\s*gian|mấy\s*giờ|may\s*gio|giờ\s*học|gio\s+hoc|thứ\s*(?:hai|ba|tư|tu|năm|nam|sáu|sau|bảy|bay|mấy|[2-7])|thu\s+may|(?:có|đi|được|nghỉ)\s*học|schedule|timetable|what\s+(?:day|time)|which\s+day|have\s+class|class(?:es)?\s+today|class(?:es)?\s+tomorrow)/iu;

export function needsScheduleHint(message: string): boolean {
    return !/(?:lịch\s+sử|lich\s+su)/iu.test(message) && SCHEDULE_QUERY_RE.test(message);
}

// "tui" thiếu ở bản đầu → "con tui" (cách xưng hô miền Nam RẤT phổ biến, chính là câu golden
// case vn-parent-today) bị coi "tui" là tên bé → false positive, chặn nhầm câu hỏi hợp lệ
// (probe 2026-09-17, tái hiện 3/3 lần, phá golden case đang pass).
const GENERIC_CHILD_WORDS = new Set([
    "tôi", "toi", "tui", "tớ", "to", "cháu", "chau", "em", "mình", "minh", "nhà", "nha",
    "anh", "chị", "chi", "bao", "mấy", "may", "của", "cua", "nó", "no", "bé", "be",
]);

/**
 * Run after maskKnownNames: a known child is <CHILD_n>; a remaining "bé Na" is not on the profile.
 *
 * Tên phải VIẾT HOA chữ cái đầu ("Bé Na", "con Mai"). Bản trước lấy BẤT KỲ từ nào sau bé/con →
 * "Hôm nay bé có học không?" = bé tên "có", "Lịch học của con tuần này" = bé "tuần", và "be" tiếng
 * Anh ("Will there be class…") = bé "class" → phụ huynh nhận câu "không tìm thấy bé…" cho gần như
 * mọi câu hỏi lịch (review 2026-09-25 P0-2). Chỉ chạy với tiếng Việt: "be" (EN) / "con" (ES = "với")
 * không phải từ chỉ trẻ. Đánh đổi: tên gõ thường ("bé na") không bị guard bắt — rule 11 của prompt
 * vẫn cấm dùng lịch của con khác.
 * Không dùng cờ `i`: với `iu`, `\p{Lu}` khớp cả chữ thường.
 */
const CHILD_NAME_RE = /(?:^|[^\p{L}\p{N}_])(?:[bB][éÉeE]|[cC][oO][nN])\s+(\p{Lu}[\p{L}'’.-]{0,40})/gu;
export function unknownChildMention(maskedMessage: string, lang = "vi"): string | null {
    if (lang !== "vi") return null;
    for (const match of maskedMessage.matchAll(CHILD_NAME_RE)) {
        const name = match[1]!.replace(/[.,!?]+$/, "");
        if (name && !GENERIC_CHILD_WORDS.has(name.toLowerCase())) return name;
    }
    return null;
}

/** Remove all session rows when the requested child is unknown, so another child's schedule cannot leak. */
export function redactParentSessions(parentBlock: string): string {
    return parentBlock.replace(
        /sessions of their children[^\n]*\n[\s\S]*?(?=<\/data>)/,
        "sessions withheld because the named child is not linked to this profile; do not infer a schedule\n",
    );
}

export function unknownChildReply(name: string, lang: string): string {
    const replies: LocalizedText = {
        vi: `Dạ em không tìm thấy bé ${name} trong hồ sơ gia đình nên không thể cung cấp lịch học của bé này. Anh/chị muốn kiểm tra lại tên bé trong hồ sơ không ạ?`,
        en: `I couldn't find ${name} in this family profile, so I can't provide that child's schedule. Would you like to check the child's profile name?`,
        zh: `我在该家庭档案中找不到 ${name}，因此无法提供该孩子的课程表。您要核对档案中的孩子姓名吗？`,
        th: `ไม่พบ ${name} ในโปรไฟล์ครอบครัวนี้ จึงไม่สามารถแจ้งตารางเรียนของเด็กคนนี้ได้ ต้องการตรวจสอบชื่อในโปรไฟล์อีกครั้งไหม?`,
        id: `Saya tidak menemukan ${name} di profil keluarga ini, jadi saya tidak dapat memberikan jadwal anak tersebut. Apakah Anda ingin memeriksa kembali nama anak di profil?`,
        ms: `Saya tidak menemui ${name} dalam profil keluarga ini, jadi saya tidak dapat memberikan jadual anak tersebut. Adakah anda mahu menyemak semula nama anak dalam profil?`,
        fr: `Je n'ai pas trouvé ${name} dans ce profil familial, je ne peux donc pas fournir l'emploi du temps de cet enfant. Souhaitez-vous vérifier son nom dans le profil ?`,
        es: `No encontré a ${name} en este perfil familiar, por lo que no puedo proporcionar el horario de ese menor. ¿Desea comprobar su nombre en el perfil?`,
    };
    return replies[lang] ?? replies.en;
}

const LEAD_UPDATE_FIELDS = ["parent_name", "child_age", "children", "interest", "area"] as const;
export function leadDetailsChanged(prev: Record<string, unknown>, next: Record<string, unknown> | undefined): boolean {
    return LEAD_UPDATE_FIELDS.some((key) => {
        const value = cleanLeadValue(key, next?.[key]);
        if (value === undefined) return false;
        const n = canonical(value);
        return n !== "" && n !== canonical(prev[key]);
    });
}

const CLOSING_QUESTION: LocalizedText = {
    vi: "Anh/chị cần em hỗ trợ thêm thông tin gì ạ?",
    en: "What else can I help you with?",
    th: "มีข้อมูลอะไรให้ช่วยเพิ่มเติมไหมคะ?",
    id: "Informasi apa lagi yang dapat saya bantu?",
    ms: "Apakah maklumat lain yang boleh saya bantu?",
    zh: "还需要我协助了解什么信息吗？",
    fr: "Quelles autres informations puis-je vous fournir ?",
    es: "¿Con qué otra información puedo ayudarle?",
};

// Đuôi trang trí sau dấu hỏi: markdown (`?**`), emoji (`? 😊`), ngoặc/nháy đóng (`?)`, `?"`).
const TRAILING_DECOR_RE = /[\s*_~`)\]}」』"'”’»\p{Extended_Pictographic}\p{Emoji_Modifier}️‍]+$/u;
// Tiếng Thái thường không dùng "?": câu hỏi kết bằng từ để hỏi + tiểu từ lịch sự (ไหมคะ, หรือเปล่าครับ…).
// "คะ" (thanh trắc) là tiểu từ hỏi, khác "ค่ะ" (câu kể) — nên "ค่ะ" không nằm trong nhánh đứng một mình.
const THAI_QUESTION_RE = /(?:(?:ไหม|มั้ย|หรือไม่|หรือเปล่า|ไหน|อะไร|เมื่อไร|เมื่อไหร่|ยังไง|อย่างไร|เท่าไร|เท่าไหร่|กี่\S{0,6})(?:\s*(?:นะ)?(?:คะ|ค่ะ|ครับ|คับ|จ๊ะ|จ้ะ))?|คะ)$/u;
// Tiếng Trung đôi khi bỏ "？" sau tiểu từ nghi vấn.
const ZH_QUESTION_RE = /[吗嗎呢]$/u;

export function endsWithQuestion(reply: string): boolean {
    const core = reply.replace(TRAILING_DECOR_RE, "");
    return /[?？]$/.test(core) || THAI_QUESTION_RE.test(core) || ZH_QUESTION_RE.test(core);
}

export function ensureClosingQuestion(reply: string, lang: string): string {
    const clean = reply.trimEnd();
    return endsWithQuestion(clean) ? clean : `${clean}\n\n${CLOSING_QUESTION[lang] ?? CLOSING_QUESTION.en}`;
}

export function summaryForLead(meta: MetaBlock | null, state: Record<string, unknown>, latestMessage: string): string {
    if (meta?.lead_summary?.trim()) return meta.lead_summary.trim().split(/\r?\n/).slice(0, 3).join("\n").slice(0, 2000);
    const value = (v: unknown) => (v === null || v === undefined || String(v).trim() === "" ? "—" : String(v).trim());
    const children = Array.isArray(state.children)
        ? state.children.map((child) => {
            const c = child as Record<string, unknown>;
            return `${value(c.age)} tuổi${c.interest ? ` (${value(c.interest)})` : ""}`;
        }).join(", ")
        : `${value(state.child_age)} tuổi`;
    return [
        `Nhu cầu: ${value(state.interest)}`,
        `Các bé: ${children} · Khu vực: ${value(state.area)}`,
        `Tin nhắn mới nhất: ${latestMessage.slice(0, 500)}`,
    ].join("\n");
}

function emitFixed(emit: Emit, text: string, extra?: Frame) {
    emit({ type: "chunk", data: { token: text } });
    if (extra) emit(extra);
    emit({ type: "done", data: { final_content: text } });
}

const ZERO_USAGE: Usage = { promptTokens: 0, cachedTokens: 0, completionTokens: 0 };
function addUsage(a: Usage, b: Usage): Usage {
    return {
        promptTokens: a.promptTokens + b.promptTokens,
        cachedTokens: a.cachedTokens + b.cachedTokens,
        completionTokens: a.completionTokens + b.completionTokens,
    };
}

/**
 * Lỗi bất ngờ sau khi đã giữ credit (DB hỏng giữa lượt, savePiiRefs, BE parent context…) → nhả chỗ
 * ngay thay vì để khách/tenant bị khoá phần credit đó tới hết TTL giữ chỗ (review AI 2026-09-25 P2-7).
 * `hold.spend` = null khi lượt đã chốt/nhả, nên không bao giờ nhả 2 lần (nhả top-up đã tiêu).
 */
export async function runTurn(req: TurnRequest, signal: AbortSignal, emit: Emit): Promise<void> {
    const hold: { spend: SpendHandle } = { spend: null };
    try {
        await runTurnImpl(req, signal, emit, hold);
    } catch (e) {
        if (hold.spend) {
            const h = hold.spend;
            hold.spend = null;
            await abandonSpend(h);
        }
        throw e;
    }
}

async function runTurnImpl(req: TurnRequest, signal: AbortSignal, emit: Emit, hold: { spend: SpendHandle }): Promise<void> {
    const t0 = Date.now();
    // Ngôn ngữ lượt này = ngôn ngữ khách GÕ (lang-detect), fallback locale trang FE gửi, rồi ngôn ngữ tenant.
    // Dùng cho CẢ tenant block + câu gợi ý + reminder: trang VI mà khách gõ "hello" → trả lời EN thì chip
    // gợi ý cũng phải EN (prod 2026-09-15: reply EN, chip VI). BE dịch sẵn 6 ngôn ngữ theo ?lang=.
    let pageLang = pickLang(req.language, undefined);
    if (!req.language || req.language.toLowerCase().startsWith("au")) {
        try {
            pageLang = pickLang("auto", (await beClient.profile(req.partnerId)).lang);
        } catch {
            /* partner sai / BE lỗi → buildTenantBlock bên dưới xử lý */
        }
    }
    const replyLang = detectLang(req.message, pageLang);
    // BE chỉ dịch dữ liệu theo các locale sản phẩm. Khi replyLang=auto, lấy data
    // theo locale trang; model sẽ dịch và trả lời theo ngôn ngữ nó nhận diện từ tin nhắn.
    const lang = replyLang === "auto" ? pageLang : replyLang;

    // 1. Tenant block (gate partner tồn tại). BeNotFound → reply cố định.
    let tenant;
    let settings: Awaited<ReturnType<typeof repo.getTenantSettings>>;
    try {
        // Settings cần TRƯỚC tenant block: trialEnabled=false phải LỌC FAQ/pricing nhắc học thử khỏi data
        // (eval 2026-09-16: FAQ "miễn phí 1 buổi" thắng center instruction "no trial"). profile() có cache.
        const prof = await beClient.profile(req.partnerId, lang);
        settings = await repo.getTenantSettings(prof.rootTenantId ?? req.partnerId);
        // publicOnly: khách chưa đăng nhập (không JWT) chỉ nghe học phí đã công khai. Khối tenant dựng
        //   TRƯỚC khi xác thực ngữ cảnh phụ huynh nên dùng "có JWT" làm tín hiệu; tool get_classes dùng
        //   parentMode đã xác thực.
        tenant = await buildTenantBlock(req.partnerId, lang, {
            hideTrial: settings?.trialEnabled === false,
            publicOnly: !req.authToken,
        });
    } catch (e) {
        if (e instanceof BeNotFound) {
            emitFixed(emit, NOT_CONFIGURED[lang] ?? NOT_CONFIGURED.en!);
            return;
        }
        logger.error({ err: e, pid: req.partnerId }, "tenant block failed");
        emitFixed(emit, FALLBACK[lang] ?? FALLBACK.en!, { type: "resource", data: { type: "handoff", reason: "be_unavailable" } });
        return;
    }
    const tenantLang = lang; // đã detect ở trên; giữ tên biến cho phần dưới (tool ctx, chat.lang, fallback text)
    if (tenant.profile.aiEnabled === false) {
        emitFixed(emit, NOT_CONFIGURED[tenantLang] ?? NOT_CONFIGURED.en!);
        return;
    }
    const rootId = tenant.profile.rootTenantId ?? req.partnerId;
    const today = todayIn(tenant.profile.timezone);

    // Trần AI tháng theo ROOT (AI_ADDON_PRICING_PLAN §4.1). Sandbox không tính.
    //   -1 = không giới hạn · 0 = tắt · >0 = trần. Đơn vị là CREDIT khi BE đã trả
    //   `aiMonthlyCredits`, fallback LƯỢT với BE cũ (xem resolveAiLimit).
    //
    // Giữ trước theo TRẦN 1 lượt (§3.3), nhả phần thừa lúc chốt. Atomic theo root
    // nên hai lượt song song không cùng đọc thấy "còn đủ" rồi cùng chạy.
    if (req.mode === "live") {
        const gate = await reserveSpend({ rootId, partnerId: req.partnerId, purpose: "chat", today, profile: tenant.profile });
        if (!gate.allowed) {
            // Đây là trạng thái nghiệp vụ, không phải một câu trả lời thành công. Widget dùng
            // stop_reason để khóa input và hiện CTA liên hệ thay vì cho khách gửi vô hạn.
            emit({ type: "chunk", data: { token: QUOTA[tenantLang] ?? QUOTA.en! } });
            emit({ type: "resource", data: { type: "handoff", reason: "insufficient_credits" } });
            emit({ type: "stop", data: { stopped: true, stop_reason: "insufficient_credits" } });
            return;
        }
        hold.spend = gate.handle;
    }

    // 2. Chat + history + PII.
    let chat: repo.ChatRow;
    try {
        chat = await repo.getOrCreateChat({ chatId: req.chatId, partnerId: req.partnerId, rootId, customerId: req.customerId, lang: tenantLang, mode: req.mode });
    } catch (e) {
        if (e instanceof repo.ChatConflict) {
            await abandonSpend(hold.spend);
            hold.spend = null;
            // Widget nhận stop{chat_conflict} → bỏ chat_id local, cấp id mới rồi gửi lại (useTenantChat).
            logger.warn({ chatId: req.chatId, pid: req.partnerId, cid: req.customerId, mode: req.mode }, "chat id conflict");
            emit({ type: "stop", data: { stopped: true, stop_reason: "chat_conflict" } });
            return;
        }
        throw e;
    }
    const [history, piiMap] = await Promise.all([repo.loadHistory(req.chatId, config.chat.historyWindow), repo.loadPiiMap(req.chatId)]);
    // Phụ huynh đăng nhập (family-web): khối con/lịch + ref tên vào vault (parent-block.ts).
    let parentBlock: string | null = null;
    let knownNames = new Map<string, string>();
    let parentName: string | null = null;
    let parentPhoneRef: string | null = null;
    if (req.authToken) {
        const pctx = await beClient.parentContext(req.authToken);
        // JWT của PH tenant A gửi lên widget tenant B → bỏ ngữ cảnh (chat như khách), không trộn dữ liệu
        // con của A vào chat/lịch sử của B (audit 2026-09-15 P1-3).
        if (pctx && pctx.partnerId !== req.partnerId) {
            logger.warn({ chatId: req.chatId, tokenPartner: pctx.partnerId, reqPartner: req.partnerId }, "parent context partner mismatch — ignored");
        } else if (pctx) {
            const pb = buildParentBlock(pctx, piiMap);
            parentBlock = pb.text;
            knownNames = pb.names;
            parentName = pctx.parentName ?? null;
            parentPhoneRef = pb.phoneRef;
            await repo.savePiiRefs(req.chatId, pb.added);
        }
    }
    const { masked: piiMasked, added } = maskPii(req.message, piiMap, { maskAddresses: true });
    const userMasked = knownNames.size ? maskKnownNames(piiMasked, knownNames) : piiMasked;
    for (const [k, v] of added) piiMap.set(k, v);
    await repo.savePiiRefs(req.chatId, added);

    const leadState = (chat.leadState ?? {}) as Record<string, unknown>;
    const unknownChild = parentBlock && needsScheduleHint(userMasked) ? unknownChildMention(userMasked, lang) : null;
    const safeParentBlock = unknownChild ? redactParentSessions(parentBlock!) : parentBlock;
    const scheduleHint = needsScheduleHint(userMasked)
        ? unknownChild
            ? `<server_hint>The requested child name "${unknownChild}" is NOT linked to this parent profile. Session rows were withheld. Say the child was not found; NEVER use another child's class or schedule.</server_hint>`
            : parentBlock
              // Parent mode: get_schedule bị chặn (tools.ts) — hint cũ ép gọi nó → vòng LLM thừa (+1 credit)
              // và eval thật thấy model bỏ cuộc "em xin phép cập nhật hệ thống" thay vì đọc lịch có sẵn
              // (review 2026-09-25 P1-6). Lịch của con nằm sẵn trong khối parent.
              ? '<server_hint>The parent is asking about a day, time, or schedule. Answer ONLY from the sessions listed in <data type="parent"> (do NOT call get_schedule — it is unavailable in parent mode). For a date after the window stated there, say you can only see that window.</server_hint>'
              : "<server_hint>The user is asking about a day, time, or schedule. You MUST call get_schedule before answering, even if static class data exists.</server_hint>"
        : null;
    // Học thử: khách (không phải PH đăng nhập) và trung tâm không tắt học thử mới có tool + khối buổi học thử.
    const trialToolsOn = settings?.trialEnabled !== false && !parentBlock;
    const toolCtx: ToolCtx = { partnerId: req.partnerId, rootId, chatId: req.chatId, lang: tenantLang, mode: req.mode, piiMap, today, parentMode: !!parentBlock, parentPhoneRef, parentName, existingLeadId: chat.leadId };
    // Cuộc trò chuyện đang nói về học thử → server lấy sẵn các buổi còn chỗ và đặt vào tin nhắn (cùng kiểu scheduleHint /
    // keyword handoff), thay vì trông vào việc model gọi get_trial_slots. Chat đã đặt học thử xong thì thôi: mỗi lead một lượt.
    let trialData: string | null = null;
    let trialSlots: TrialSlotView[] = [];
    if (trialToolsOn && trialConversation(userMasked, history) && !(await repo.hasBookedTrial(req.chatId))) {
        const prefetched = await execTool("get_trial_slots", "{}", toolCtx);
        if (!prefetched.content.startsWith('<data type="error">')) {
            trialData = prefetched.content;
            trialSlots = parseTrialSlots(prefetched.content);
        }
    }
    // Khách đã chốt buổi và đã có liên hệ → server tự đặt chỗ (model nhỏ hay hứa "em sẽ đặt" mà không gọi tool). Việc CHỌN buổi
    // là một call phụ rẻ (trial-choice.ts); đặt chỗ đi qua đúng tool book_trial nên BE kiểm đủ luật như khi model gọi.
    let autoTrial: { out: ToolOutcome; args: string } | null = null;
    let trialPickUsage = ZERO_USAGE;
    let trialPickCost = 0;
    const refs = knownContactRefs(added, leadState, piiMap);
    if (trialSlots.length > 0 && (refs.phoneRef || refs.emailRef) && !signal.aborted) {
        const pick = await pickTrialSession({ slots: trialSlots, history, userMasked, signal });
        trialPickUsage = pick.usage;
        trialPickCost = pick.costUsd;
        if (pick.scheduleId !== null && !signal.aborted) {
            const knownAge = validAge(leadState.child_age) ? leadState.child_age : undefined;
            const args = JSON.stringify({
                schedule_id: pick.scheduleId,
                phone_ref: refs.phoneRef ?? undefined,
                email_ref: refs.emailRef ?? undefined,
                parent_name: typeof leadState.parent_name === "string" && leadState.parent_name.trim() ? leadState.parent_name : parentName ?? undefined,
                child_age: pick.childAge ?? knownAge,
                interest: typeof leadState.interest === "string" && leadState.interest.trim() ? leadState.interest : undefined,
            });
            autoTrial = { out: await execTool("book_trial", args, toolCtx), args };
            if (autoTrial.out.leadId !== undefined) toolCtx.trialBooked = true;
        }
    }
    const trialExtras = autoTrial
        ? autoTrial.out.leadId !== undefined
            ? `${autoTrial.out.content}\n${TRIAL_BOOKED_HINT}`
            : `${autoTrial.out.content}${trialData ? `\n${trialData}` : ""}\n${TRIAL_FAILED_HINT}`
        : trialData
          ? `${trialData}\n${TRIAL_HINT}`
          : null;
    // TC-G-06/G-04: Qwen sometimes skips search_docs on a paraphrased KB question and
    // then says "no information" although the document is INDEXED. Prefetch the same hybrid
    // search for every public turn and inject the top hits as data; the model still gets the
    // tool, but grounding no longer depends on it choosing to call it.
    const kbPrefetch = parentBlock ? null : await prefetchKbHits(
        tenant.profile.rootTenantId ?? req.partnerId, userMasked);
    const userExtras = [scheduleHint, trialExtras, kbPrefetch].filter(Boolean).join("\n");
    const messages: LlmMessage[] = buildConsultantMessages({
        tenantLang,
        replyLang,
        tone: settings?.tone,
        // Tắt scarcity (settings) → ép qua extra instruction thay vì đổi khối tĩnh (giữ cache).
        extraInstructions: [
            settings?.extraInstructions,
            settings?.scarcityEnabled === false ? "Never mention seat scarcity or urgency." : null,
            // Tắt học thử (settings.trialEnabled): global_policy đã là "chỉ nói khi data có" nên đây chỉ THÊM data,
            // không mâu thuẫn với khối tĩnh (model nhỏ gặp 2 lệnh ngược nhau sẽ chọn ngẫu nhiên).
            settings?.trialEnabled === false
                ? "This center does NOT offer trial classes. Never offer, promise or suggest a trial class, even if FAQs or other data mention one. If asked, say the center does not offer trial classes and suggest a visit or a call back instead."
                : null,
        ]
            .filter(Boolean)
            .join("\n"),
        tenantBlock: tenant.text,
        history,
        leadState,
        today,
        turn: Math.floor(history.length / 2) + 1,
        userMessage: userExtras ? `${userMasked}\n${userExtras}` : userMasked,
        parentBlock: safeParentBlock,
    });

    // 3. LLM stream + tool loop.
    const filter = new MetaStreamFilter((s) => demaskPii(s, piiMap));
    const toolLog: { name: string; args: string; result: string }[] = [];
    // Nguồn số liệu hợp lệ cho grounding check (grounding.ts): tool result NGUYÊN VẸN (toolLog cắt 500 ký tự).
    const groundingSources: string[] = [];
    if (trialData) {
        toolLog.push({ name: "get_trial_slots(prefetch)", args: "", result: trialData.slice(0, 500) });
        groundingSources.push(trialData);
    }
    // Khai báo sớm: persist() ở nhánh abort chạy TRƯỚC khi check → tránh TDZ.
    let ungrounded: string[] = [];
    let usage = ZERO_USAGE;
    let costUsd = 0;
    // Hình dạng lượt → số credit (AI_ADDON_PRICING_PLAN §2). Đếm tại chỗ chạy thật,
    // không suy ngược từ toolLog: toolLog còn chứa cả tool gọi NGOÀI vòng lặp
    // (keyword handoff, create_lead(auto), meta_extract) nên đếm nó sẽ ra sai số vòng.
    let toolRounds = 1;
    let ragUsed = false;
    let ttftMs: number | null = null;
    let leadCaptured: { leadId: number; updated: boolean } | null = null;
    // phone_ref đã dùng để tạo/cập nhật lead lượt này → ghi vào lead_state (model nhỏ hay bỏ META
    // nên lead_state có thể thiếu phone_ref; lượt sau khách xưng tên cần ref này để cập nhật lead).
    let capturedPhoneRef: string | null = null;
    let capturedEmailRef: string | null = null;
    const strOf = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
    let handoff = false;
    // Call phụ chọn buổi tính vào usage / cost như meta-extract (audit 2026-09-15 P1-7).
    usage = addUsage(usage, trialPickUsage);
    costUsd += trialPickCost;
    if (autoTrial) {
        toolLog.push({ name: "book_trial(auto)", args: autoTrial.args, result: autoTrial.out.content.slice(0, 500) });
        groundingSources.push(autoTrial.out.content);
        if (autoTrial.out.leadId !== undefined) {
            leadCaptured = { leadId: autoTrial.out.leadId, updated: autoTrial.out.leadUpdated === true };
            if (autoTrial.out.leadId > 0) toolCtx.existingLeadId = autoTrial.out.leadId;
            capturedPhoneRef = refs.phoneRef;
            capturedEmailRef = refs.emailRef;
        }
    }

    // Từ khoá chuyển nhân viên: DEFAULT_HANDOFF_KEYWORDS (luôn bật, không phụ thuộc center có cấu hình
    // hay không) + settings.handoffKeywords (center tự thêm). Trước 2026-09-17: danh sách rỗng mặc định
    // → "Tôi muốn nói chuyện với nhân viên thật" chỉ trông vào model tự gọi request_handoff — model hứa
    // suông "em sẽ chuyển anh/chị" mà KHÔNG gọi tool, không ai được báo (probe 2026-09-17). Khớp
    // DETERMINISTIC trước LLM. Chỉ khi BE báo 2xx mới coi là đã chuyển (audit 2026-09-15 P1-1/2).
    const kw = matchHandoffKeyword(req.message, [...DEFAULT_HANDOFF_KEYWORDS, ...(settings?.handoffKeywords ?? [])]);
    if (kw) {
        const out = await execTool("request_handoff", JSON.stringify({ reason: `keyword "${kw}" in visitor message` }), toolCtx);
        toolLog.push({ name: "request_handoff(keyword)", args: kw, result: out.content.slice(0, 200) });
        if (out.handoff) {
            handoff = true;
            // Báo model biết staff đã được gọi để câu trả lời nhất quán (phần động, không phá cache).
            messages[messages.length - 1] = {
                ...messages[messages.length - 1]!,
                content: `${String(messages[messages.length - 1]!.content)}
<state handoff="staff notified — tell the parent a staff member will take over shortly"/>`,
            } as LlmMessage;
        }
    }

    // Học thử: chỉ đưa tool cho khách (PH đăng nhập đã có đường create_lead) và khi trung tâm không tắt học thử.
    const tools = trialToolsOn
        ? CONSULTANT_TOOLS
        : CONSULTANT_TOOLS.filter((t) => t.type !== "function" || !TRIAL_TOOL_NAMES.has(t.function.name));

    try {
        for (let round = 1; round <= MAX_ROUNDS; round++) {
            const last = round === MAX_ROUNDS;
            toolRounds = round;
            if (round > 1) filter.nextRound();
            const r = await streamChat({
                purpose: "consultant",
                messages,
                tools,
                toolChoice: last ? "none" : "auto",
                signal,
                onToken: (tk) => {
                    const out = filter.feed(tk);
                    // Unknown child in parent mode is replaced with a deterministic reply below.
                    // Never stream model text: it may have copied another child's schedule already.
                    if (out && !unknownChild) emit({ type: "chunk", data: { token: out } });
                },
            });
            usage = addUsage(usage, r.usage);
            costUsd += r.costUsd;
            // Bị cắt vì max_tokens (OpenAI "length", Anthropic "max_tokens") → câu trả lời cụt, thường
            // mất cả META. Trước đây không ai kiểm (review 2026-09-25 P1-10) — log để đo tần suất.
            if (r.finishReason === "length" || r.finishReason === "max_tokens") {
                logger.warn({ chatId: req.chatId, round, model: r.model, finishReason: r.finishReason }, "llm reply truncated by max_tokens");
            }
            if (ttftMs === null && r.ttftMs !== null) ttftMs = Date.now() - t0 - (r.latencyMs - r.ttftMs);
            if (r.toolCalls.length === 0 || signal.aborted) break;

            // Append assistant(tool_calls) + tool results, gọi tiếp.
            messages.push({
                role: "assistant",
                content: r.content || null,
                tool_calls: r.toolCalls.map((tc: ToolCallOut) => ({
                    id: tc.id,
                    type: "function" as const,
                    function: { name: tc.name, arguments: tc.arguments || "{}" },
                })),
                // Anthropic: content gốc (thinking + chữ ký) phải gửi lại nguyên vẹn ở vòng sau (gateway.ts).
                ...(r.providerContent ? { [PROVIDER_CONTENT_KEY]: r.providerContent } : {}),
            } as LlmMessage);
            for (const tc of r.toolCalls) {
                // Keyword đã gọi handoff trước LLM → model gọi lại thì không bắn BE lần 2 (notif trùng).
                const out =
                    tc.name === "request_handoff" && handoff
                        ? { content: `<data type="handoff">{"status":"already requested this turn"}</data>`, handoff: true }
                        : await execTool(tc.name, tc.arguments, toolCtx);
                toolLog.push({ name: tc.name, args: tc.arguments, result: out.content.slice(0, 500) });
                groundingSources.push(out.content);
                // RAG chỉ tính khi search_docs TRẢ VỀ nội dung — gọi mà rỗng thì không
                // có chunk nào nhồi vào prompt, tính thêm credit là tính tiền oan.
                if (tc.name === "search_docs" && out.content.length > 0 && !/"chunks"\s*:\s*\[\s*\]/.test(out.content)) {
                    ragUsed = true;
                }
                if (out.leadId !== undefined) {
                    leadCaptured = { leadId: out.leadId, updated: out.leadUpdated === true };
                    // Vòng sau gọi create_lead lại (khách vừa xưng tên) phải cập nhật ĐÚNG lead này.
                    if (out.leadId > 0) toolCtx.existingLeadId = out.leadId;
                    try {
                        const leadArgs = JSON.parse(tc.arguments || "{}") as Record<string, unknown>;
                        capturedPhoneRef = strOf(leadArgs.phone_ref);
                        capturedEmailRef = strOf(leadArgs.email_ref);
                    } catch {
                        /* args hỏng → bỏ qua, không chặn lượt */
                    }
                }
                if (out.handoff) handoff = true;
                messages.push({ role: "tool", tool_call_id: tc.id, content: out.content });
            }
        }
    } catch (e) {
        if (signal.aborted) {
            // WS layer đã gửi frame stop. SDK openai (DashScope/Qwen) chỉ THROW khi abort TRƯỚC khi có
            // header phản hồi (Stop/superseded rất sớm); abort giữa stream thì stream kết thúc bình
            // thường và đi nhánh `signal.aborted` phía dưới. Trước 2026-09-25 persist() ở đây đọc
            // `visible` chưa khai báo (TDZ) → lỗi bị nuốt → không tính credit + lưu bong bóng rỗng.
            const f = filter.finish();
            await persistAborted(f.visible, f.meta, f.metaRaw);
            return;
        }
        logger.error({ err: e, chatId: req.chatId }, "llm failed");
        // LLM hỏng → không persist, nên phải NHẢ CHỖ ở đây. Không nhả thì mỗi lượt
        // lỗi giữ 4 credit suốt TTL; LLM chết một lúc là ví tenant bị khoá oan.
        await abandonSpend(hold.spend);
        hold.spend = null;
        emitFixed(emit, FALLBACK[tenantLang] ?? FALLBACK.en!, { type: "resource", data: { type: "handoff", reason: "llm_error" } });
        return;
    }

    const fin = filter.finish();
    let { visible, tail } = fin;
    const { metaRaw } = fin;
    if (unknownChild && !signal.aborted) {
        visible = unknownChildReply(unknownChild, tenantLang);
        tail = visible;
    }
    if (filter.droppedScaffold) logger.warn({ chatId: req.chatId }, "model echoed prompt scaffolding — cut from visible");
    // Visible rỗng (model chỉ echo scaffolding / chỉ trả META — eval 2026-09-16 gặp 1 lần ở parent mode)
    // → khách nhận bong bóng trống. Dùng câu fallback; chưa stream gì nên gửi cả câu qua `tail`.
    if (!signal.aborted && !visible.trim()) {
        logger.warn({ chatId: req.chatId, droppedScaffold: filter.droppedScaffold, metaRaw: metaRaw.slice(0, 120) }, "empty visible reply — fallback text");
        visible = FALLBACK[tenantLang] ?? FALLBACK.en!;
        tail = visible;
    }
    let meta = fin.meta;
    // Model bỏ META (Qwen Flash hay quên) → 1 call phụ nhỏ trích lead_state/suggest; fail → giữ state cũ.
    if (!meta && !signal.aborted && visible.trim()) {
        const mx = await extractMetaFallback(history, userMasked, visible, leadState, signal);
        meta = mx.meta;
        // Call phụ này ~30–40% chi phí lượt → phải vào usage/cost (audit 2026-09-15 P1-7).
        usage = addUsage(usage, mx.usage);
        costUsd += mx.costUsd;
        if (meta) toolLog.push({ name: "meta_extract(fallback)", args: "", result: JSON.stringify(meta).slice(0, 200) });
    }
    if (signal.aborted) {
        await persistAborted(visible, meta, metaRaw);
        return;
    }
    const closedVisible = ensureClosingQuestion(visible, tenantLang);
    if (closedVisible !== visible.trimEnd()) {
        const suffix = closedVisible.slice(visible.trimEnd().length);
        visible = closedVisible;
        tail = `${tail}${suffix}`;
    }
    if (tail) emit({ type: "chunk", data: { token: tail } });

    // Grounding check (plan §16.5): số liệu trong reply không có ở nguồn → nghi bịa. Chỉ ĐO (log + meta +
    // usage_daily.ungrounded), chưa chặn — cần số liệu tần suất thật trước khi quyết định regenerate.
    ungrounded = findUngroundedNumbers(visible, [
        tenant.text,
        ...groundingSources,
        parentBlock ?? "",
        userMasked,
        ...history.map((h) => h.content),
        `today ${today}`,
        JSON.stringify(leadState),
        settings?.extraInstructions ?? "",
        ...piiMap.values(),
    ]);
    if (ungrounded.length) {
        logger.warn({ chatId: req.chatId, ungrounded, tools: toolLog.map((t) => t.name) }, "reply has numbers not found in any source");
    }

    // Lưới an toàn (plan §5.2 "có SĐT là bàn giao ngay"): model nhỏ hay hứa "sẽ chuyển nhân viên"
    // mà KHÔNG gọi create_lead. Khách vừa đưa SĐT (ref mới trong lượt này) hoặc lead_state có
    // phone_ref mà chat chưa có lead → server tự tạo lead, không phụ thuộc model.
    // Trường hợp 2: lead đã có nhưng khách mới xưng TÊN ở lượt này (prompt rule 5 hỏi tên sau SĐT)
    // → gọi lại create_lead cùng phone_ref; BE dedupe → cập nhật tên thay cho "Khách chat AI".
    const detailsChanged = leadDetailsChanged(leadState, meta?.lead_state);
    // Parent mode (PH đăng nhập): là khách hàng nên KHÔNG tự tạo lead từ lead_state cũ; chỉ khi PH vừa GÕ
    // SĐT trong lượt này (đang xin đăng ký/gọi lại) — model gọi create_lead thì đã xử lý ở tool loop.
    const typedPhone = [...added.keys()].some((k) => k.startsWith("<PHONE_"));
    const typedEmail = [...added.keys()].some((k) => k.startsWith("<EMAIL_"));
    const autoAllowed = !parentBlock || typedPhone || typedEmail;
    if (!leadCaptured && req.mode === "live" && autoAllowed && (!chat.leadId || detailsChanged)) {
        const phoneRef =
            [...added.keys()].find((k) => k.startsWith("<PHONE_")) ??
            (typeof meta?.lead_state?.phone_ref === "string" ? (meta.lead_state.phone_ref as string) : null) ??
            (typeof leadState.phone_ref === "string" ? (leadState.phone_ref as string) : null);
        const emailRef =
            [...added.keys()].find((k) => k.startsWith("<EMAIL_")) ??
            (typeof meta?.lead_state?.email_ref === "string" ? (meta.lead_state.email_ref as string) : null) ??
            (typeof leadState.email_ref === "string" ? (leadState.email_ref as string) : null);
        if ((phoneRef && piiMap.has(phoneRef)) || (emailRef && piiMap.has(emailRef))) {
            const ls = mergeLeadState(leadState, meta?.lead_state);
            const out = await execTool(
                "create_lead",
                JSON.stringify({
                    phone_ref: phoneRef ?? undefined,
                    email_ref: emailRef ?? undefined,
                    parent_name: ls.parent_name ?? parentName ?? undefined,
                    child_age: ls.child_age ?? undefined,
                    children: ls.children ?? undefined,
                    interest: ls.interest ?? undefined,
                    area: ls.area ?? undefined,
                    preferred_time: ls.preferred_time ?? undefined,
                    summary: summaryForLead(meta, ls, userMasked),
                    intent: typeof ls.intent === "string" ? ls.intent : "WARM",
                }),
                toolCtx,
            );
            toolLog.push({ name: "create_lead(auto)", args: phoneRef ?? emailRef ?? "", result: out.content.slice(0, 200) });
            if (out.leadId !== undefined) {
                leadCaptured = { leadId: out.leadId, updated: out.leadUpdated === true };
                capturedPhoneRef = phoneRef;
                capturedEmailRef = emailRef;
            }
            logger.info(
                { chatId: req.chatId, leadId: out.leadId, detailsChanged },
                chat.leadId ? "auto create_lead (details update)" : "auto create_lead (model skipped tool)",
            );
        }
    }

    // Persist TRƯỚC done: FE reload ngay sau done phải thấy history đủ (persist chỉ vài ms).
    await persist(visible, meta, metaRaw);
    if (leadCaptured) emit({ type: "resource", data: { type: "lead_captured", lead_id: leadCaptured.leadId, updated: leadCaptured.updated } });
    if (handoff) emit({ type: "resource", data: { type: "handoff", reason: "requested" } });
    // Chip gợi ý: ƯU TIÊN danh sách center tự đặt (/admin/ai-assistant) trừ câu khách đã bấm/gõ trong chat;
    // hết danh sách (hoặc center không đặt) → gợi ý của model. Trước đây model đè mỗi lượt → center thấy
    // "không đúng câu đã cấu hình" (2026-09-15).
    const asked = new Set([...history.filter((h) => h.role === "user").map((h) => h.content.trim().toLowerCase()), userMasked.trim().toLowerCase()]);
    const remaining = tenant.suggested.filter((q) => !asked.has(q.trim().toLowerCase()));
    const suggest = remaining.length ? remaining : meta?.suggest?.length ? meta.suggest : tenant.suggested;
    emit({ type: "resource", data: { type: "suggested_questions", questions: suggest } });
    emit({ type: "done", data: { final_content: visible } });

    /**
     * Lượt bị Stop/superseded. Chưa có chữ nào tới widget và lượt chưa gây side-effect (lead, handoff)
     * → không lưu (khỏi để lại bong bóng assistant rỗng trong history) và nhả chỗ, không tính credit.
     * Đã stream một phần → lưu + tính như lượt thường (khách đã nhận được nội dung).
     */
    async function persistAborted(visibleText: string, meta: MetaBlock | null, metaRaw: string) {
        if (!visibleText.trim() && !leadCaptured && !handoff) {
            await abandonSpend(hold.spend);
            hold.spend = null;
            return;
        }
        await persist(visibleText, meta, metaRaw);
    }

    async function persist(visibleText: string, meta: MetaBlock | null, metaRaw: string) {
        const newLead = mergeLeadState(leadState, meta?.lead_state);
        if (leadCaptured && leadCaptured.leadId > 0) {
            newLead.lead_id = leadCaptured.leadId;
            if (!strOf(newLead.phone_ref) && capturedPhoneRef) newLead.phone_ref = capturedPhoneRef;
            if (!strOf(newLead.email_ref) && capturedEmailRef) newLead.email_ref = capturedEmailRef;
        }
        // Lưu bản MASK: visibleAcc đã de-mask → thay NGƯỢC giá trị có trong vault về ref (pii.ts remaskKnown).
        const assistantMasked = remaskKnown(visibleText, piiMap);
        try {
            await repo.saveTurn({
                chatId: req.chatId,
                userContent: userMasked,
                assistantContent: assistantMasked,
                // Gắn kết quả grounding vào meta lưu DB (không phải model trả) → usage/eval đọc lại được.
                meta: { ...(meta ?? { raw: metaRaw }), ...(ungrounded.length ? { ungrounded_numbers: ungrounded } : {}) },
                toolCalls: toolLog.length ? toolLog : null,
                promptVersion: CONSULTANT_PROMPT_VERSION,
                usage,
                costUsd,
                latencyMs: Date.now() - t0,
                ttftMs,
                leadState: newLead,
                lastMessage: userMasked,
            });
            if (leadCaptured && leadCaptured.leadId > 0) await repo.markLead(req.chatId, leadCaptured.leadId);
            if (handoff) await repo.markHandoff(req.chatId);
            if (req.mode === "live") {
                await repo.bumpUsage({ rootId, day: today, usage, costUsd, unanswered: meta?.answered === false, ungrounded: ungrounded.length > 0 });
                // Sổ credit (AI_ADDON_PRICING_PLAN §3.2). Sandbox = 0 credit nên nằm
                // trong nhánh live này; `day` dùng chung biến với bumpUsage để tổng
                // tháng của 2 bảng không bao giờ lệch nhau.
                const shape = shapeOf(usage, toolRounds, ragUsed);
                await settleSpend(hold.spend, {
                    rootId,
                    partnerId: req.partnerId,
                    chatId: req.chatId,
                    purpose: "chat",
                    credits: creditsForChat(shape),
                    costUsd,
                    day: today,
                    shape: { ...shape },
                    // META là kết luận sau filter, không tin text hiển thị. Vẫn ghi charge rồi
                    // refund âm trong cùng transaction để ledger giữ đủ dấu vết đối soát.
                    // Dùng tham số, KHÔNG dùng biến `visible` của runTurn: nhánh abort gọi persist trước
                    // khi `visible` được khai báo (TDZ).
                    refundReason: shouldRefundUnanswered(meta?.answered, visibleText) ? "answered_false" : undefined,
                });
                hold.spend = null;
                if (leadCaptured && !leadCaptured.updated && leadCaptured.leadId > 0) await repo.bumpLeads(rootId, today);
            }
        } catch (e) {
            logger.error({ err: e, chatId: req.chatId }, "persist turn failed");
            // saveTurn hỏng → settleSpend phía dưới không chạy. Nhả chỗ ngay thay vì
            // chờ hết TTL; khách không bị tính tiền cho lượt không lưu được.
            await abandonSpend(hold.spend);
            hold.spend = null;
        }
    }
}

/**
 * Trích META bằng 1 call phụ (JSON mode, thinking OFF, ~300 token) khi model chính không trả META.
 * Chỉ dùng history ngắn + reply vừa rồi + lead_state cũ → rẻ (~1K token, ~$0.00005).
 */
async function extractMetaFallback(
    history: { role: "user" | "assistant"; content: string }[],
    userMasked: string,
    reply: string,
    prevState: Record<string, unknown>,
    signal: AbortSignal,
): Promise<{ meta: MetaBlock | null; usage: Usage; costUsd: number }> {
    const recent = [...history.slice(-6), { role: "user" as const, content: userMasked }, { role: "assistant" as const, content: reply }]
        .map((m) => `${m.role}: ${m.content.slice(0, 600)}`)
        .join("\n");
    try {
        const r = await streamChat({
            purpose: "meta-extract",
            messages: [
                { role: "system", content: META_EXTRACT_PROMPT },
                { role: "user", content: `<data type="previous_lead_state">${JSON.stringify(prevState)}</data>\n<data type="conversation">\n${recent}\n</data>` },
            ],
            jsonMode: true,
            thinking: false,
            temperature: 0,
            maxTokens: 400,
            signal,
        });
        return { meta: parseMeta(r.content), usage: r.usage, costUsd: r.costUsd };
    } catch (e) {
        logger.warn({ err: (e as Error).message }, "meta extract fallback failed");
        return { meta: null, usage: ZERO_USAGE, costUsd: 0 };
    }
}

/**
 * Cụm từ khách xin gặp NGƯỜI THẬT — luôn bật, mọi tenant (P2 audit 2026-09-17). Cố tình chọn cụm dài
 * ≥2 từ (matchHandoffKeyword so substring, không word-boundary) để tránh false-positive trên từ đơn
 * hay gặp trong câu bình thường ("nhân viên sẽ liên hệ lại" — CTA thường, không phải khách đòi người thật).
 * Chỉ giữ dạng CÓ ĐỘNG TỪ yêu cầu (gặp/nói chuyện/chuyển/talk to/speak to): bản đầu có "người thật"/
 * "real person" trần → "Bạn là AI hay người thật?" (hỏi danh tính) cũng gọi staff (probe 2026-09-17).
 */
export const DEFAULT_HANDOFF_KEYWORDS = [
    "gặp nhân viên", "gặp người thật", "nói chuyện với nhân viên", "nói chuyện với người thật",
    // "cho tôi gặp" trần từng khớp "cho tôi gặp cô giáo của bé để hỏi bài" (review 2026-09-25 P1-5).
    "chuyển cho nhân viên", "chuyển cho người thật", "gặp quản lý", "muốn gặp tư vấn viên", "gặp tư vấn viên",
    "tư vấn viên trực tiếp", "gọi cho tôi ngay", "nhân viên hỗ trợ trực tiếp",
    // Không dấu (gõ điện thoại).
    "gap nhan vien", "noi chuyen voi nhan vien", "gap tu van vien", "gap nguoi that", "gap quan ly",
    // "talk to someone" trần từng khớp "will he have to talk to someone new?".
    "talk to a human", "speak to a human", "talk to a real person", "speak to a real person", "talk to a person",
    "speak to a person", "talk to a manager", "speak to a manager",
    "speak with a staff member", "speak to a staff member", "connect me with a person", "connect me to a human",
];

/**
 * Phủ định đứng NGAY trước từ khoá, cách tối đa 2 từ và KHÔNG qua dấu câu: "không cần gặp nhân viên",
 * "I don't want to talk to a human" → không phải xin gặp người. "Tôi không hiểu, cho gặp nhân viên" có
 * dấu phẩy ngắt → vẫn là xin gặp. "Sao không cho tôi gặp…" (trách móc = đang đòi gặp) không tính phủ định.
 */
const HANDOFF_NEGATION_BEFORE = /(?:^|[^\p{L}])(?<!(?:sao|why)\s)(?:không|chẳng|chả|đừng|khỏi|chưa|ko|khong|chang|dung|don'?t|do not|doesn'?t|no need to|not|never|without)(?:\s+\p{L}[\p{L}'’]*){0,2}\s*$/iu;

/** Khớp từ khoá handoff (không phân biệt hoa thường, đứng độc lập hoặc là cụm). Trả từ khớp đầu tiên. */
export function matchHandoffKeyword(message: string, keywords: string[]): string | null {
    const m = message.toLowerCase();
    for (const k of keywords) {
        const key = k.trim().toLowerCase();
        if (key.length < 2) continue;
        for (let at = m.indexOf(key); at >= 0; at = m.indexOf(key, at + 1)) {
            if (!HANDOFF_NEGATION_BEFORE.test(m.slice(Math.max(0, at - 40), at))) return k.trim();
        }
    }
    return null;
}
