import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { LlmMessage, LlmTool } from "../llm/gateway.js";

/**
 * prompt/builder — đọc prompts/*.md (nguồn chân lý), ghép messages theo layout cache-first
 * (plan §16.1): [system: khối1 | khối2 | khối3 mỗi khối 1 cache_control] → history
 * (cache_control ở tin áp chót) → user cuối (state + message, KHÔNG cache).
 *
 * Đọc file 1 lần lúc boot (prompt đổi = restart, cố ý — đổi prompt là release).
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../prompts");

function load(name: string): string {
    return readFileSync(path.join(ROOT, name), "utf8");
}

function stripComments(s: string): string {
    return s.replace(/<!--[\s\S]*?-->/g, "").trim();
}

const consultantRaw = load("consultant.system.md");
export const CONSULTANT_PROMPT_VERSION =
    /prompt_version:\s*([\w.-]+)/.exec(consultantRaw)?.[1] ?? "consultant-unknown";
const blocks = stripComments(consultantRaw)
    .split(/^===BLOCK===$/m)
    .map((s) => s.trim());
if (blocks.length !== 3 || blocks.some((b) => !b)) throw new Error("consultant.system.md must have 3 blocks");
const [BLOCK1, BLOCK2_TPL, BLOCK3_TPL] = blocks as [string, string, string];

const GLOBAL_POLICY = stripComments(load("global_policy.md"));
export const CONSULTANT_TOOLS: LlmTool[] = JSON.parse(load("consultant.tools.json")) as LlmTool[];

export const EVALUATION_PROMPT = stripComments(load("evaluation.system.md"));
/** Longitudinal child growth profile and roadmap (AI Insights C2). */
export const GROWTH_PROFILE_PROMPT = stripComments(load("growth-profile.system.md"));
/** Evidence-bound retention explanation and parent outreach draft (AI Insights D2). */
export const CHURN_EXPLANATION_PROMPT = stripComments(load("churn-explanation.system.md"));
/** Fixed-taxonomy multilingual feedback classification (AI Insights E2). */
export const SATISFACTION_CLASSIFICATION_PROMPT = stripComments(load("satisfaction-classification.system.md"));
export const SATISFACTION_SUMMARY_PROMPT = stripComments(load("satisfaction-summary.system.md"));
export const TEACHER_COACHING_PROMPT = stripComments(load("teacher-coaching.system.md"));
export const VOICE_NOTES_PROMPT = stripComments(load("voice-notes.system.md"));
export const EXECUTIVE_WEEKLY_SUMMARY_PROMPT = stripComments(load("executive-weekly-summary.system.md"));
export const SALES_MESSAGE_DRAFT_PROMPT = stripComments(load("sales-message-draft.system.md"));
/** Moov App Studio: one Activity per call (data contract V2, 30/11/2026). */
export const ACTIVITY_GENERATE_PROMPT = stripComments(load("activity-generate.system.md"));
/** PASSAGE: lượt thứ hai tự trả lời câu TFNG từ bài đọc (không thấy đáp án) để bắt đáp án sai. */
export const TFNG_CHECK_PROMPT = stripComments(load("passage-tfng-check.system.md"));
/** FILL_BLANK: lượt riêng hỏi từng ô học sinh có suy ra được đúng một đáp án không (khoét số đề cho, số nào cũng đúng). */
export const BLANK_CHECK_PROMPT = stripComments(load("fill-blank-check.system.md"));
/** FILL_BLANK luyện dấu thanh: lượt riêng hỏi câu điền đáp án vào có đúng nghĩa không (model ép chữ có dấu vào câu). */
export const SENSE_CHECK_PROMPT = stripComments(load("fill-sense-check.system.md"));
/** MCQ: lượt riêng tự làm câu trắc nghiệm (không thấy đáp án) để bắt câu có nhiều lựa chọn đúng hay đánh dấu sai. */
export const MCQ_CHECK_PROMPT = stripComments(load("mcq-check.system.md"));
export const MATCH_CHECK_PROMPT = stripComments(load("match-check.system.md"));
export const UNSEEN_STORY_PROMPT = stripComments(load("unseen-story-check.system.md"));
/** MCQ môn Toán, khoa học tự nhiên: lượt riêng giải bài trước rồi mới so với các lựa chọn. */
export const MCQ_SOLVE_PROMPT = stripComments(load("mcq-solve.system.md"));
/** Điền đáp số từ lớp 6: lượt riêng giải lại bài (không thấy đáp số), code so hai số. */
export const NUMERIC_SOLVE_PROMPT = stripComments(load("numeric-solve.system.md"));
/** ORDER: lượt riêng xếp lại các mục đã xáo để bắt bài xếp sai hay có hai bước đổi chỗ được. */
export const ORDER_CHECK_PROMPT = stripComments(load("order-check.system.md"));
/** Tài liệu có từ khoá bạo lực: lượt riêng hỏi đúng 1 câu "có phải tin bạo lực không" trước khi sinh bài/dàn bài. */
export const SOURCE_SAFETY_PROMPT = stripComments(load("source-safety.system.md"));
/** C13: có tài liệu mà chủ đề không có trong đó → lượt riêng hỏi "chủ đề có trong tài liệu không" (prompt sinh bài không giữ được luật này với tiếng Anh). */
export const TOPIC_COVERAGE_PROMPT = stripComments(load("topic-coverage.system.md"));
/** Chủ đề lệch tài liệu (422): lượt riêng liệt kê ≤ 4 chủ đề tài liệu có dạy để giáo viên bấm chọn. */
export const SOURCE_TOPICS_PROMPT = stripComments(load("source-topics.system.md"));
/** Moov App: học sinh bấm vào 1 câu để xem nghĩa (Việt ↔ Anh). */
export const TRANSLATE_PROMPT = stripComments(load("translate.system.md"));
/** Moov App Studio: dịch chữ rời của khóa (tên khóa, mô tả, tên chương, tên bài học) khi thêm ngôn ngữ cho khóa. */
export const TRANSLATE_TEXTS_PROMPT = stripComments(load("translate-texts.system.md"));
/** moovOS: dịch nội dung website/app của tenant (giới thiệu, sự kiện, FAQ, blog, bài học Academy), chữ thường hoặc HTML, 8 ngôn ngữ. */
export const CONTENT_TRANSLATE_PROMPT = stripComments(load("content-translate.system.md"));
/** Moov App Studio: dàn bài cả khóa. Bước 1 khung (chương, bài học), bước 2 kế hoạch bài tập từng bài học. */
export const COURSE_OUTLINE_PROMPT = stripComments(load("course-outline.system.md"));
export const COURSE_PLAN_PROMPT = stripComments(load("course-outline-plan.system.md"));
/** Moov App: gợi ý từng bậc khi học sinh làm sai (không lộ đáp án). */
export const HINT_PROMPT = stripComments(load("hint.system.md"));
/** Moov App: học sinh bấm "Nhờ AI tìm lỗi" ở bài lập trình bằng chữ (CODE_TEXT). */
export const CODE_DEBUG_PROMPT = stripComments(load("code-debug.system.md"));
export const OCR_PROMPT = stripComments(load("ocr-vision.system.md"));
export const SOURCE_IMAGE_PROMPT = stripComments(load("source-image.system.md"));
const buddyRaw = load("buddy.system.md");
export const BUDDY_PROMPT = stripComments(buddyRaw);
export const BUDDY_PROMPT_VERSION = /prompt_version:\s*([\w.-]+)/.exec(buddyRaw)?.[1] ?? "buddy-unknown";
/** Moov App: nhận xét tiến độ ngắn cho phụ huynh sau một mốc học (BE chèn vào email). */
const parentPulseRaw = load("parent-pulse.system.md");
export const PARENT_PULSE_PROMPT = stripComments(parentPulseRaw);
export const PARENT_PULSE_PROMPT_VERSION = /prompt_version:\s*([\w.-]+)/.exec(parentPulseRaw)?.[1] ?? "parent-pulse-unknown";
/** Moov App: chấm bài Luyện viết tiếng Anh theo thang Cambridge (W1, BE 23/12). */
const writingGradeRaw = load("writing-grade.system.md");
export const WRITING_GRADE_PROMPT = stripComments(writingGradeRaw);
export const WRITING_GRADE_PROMPT_VERSION = /prompt_version:\s*([\w.-]+)/.exec(writingGradeRaw)?.[1] ?? "writing-grade-unknown";
/** Moov App: chấm nói tự do theo thang Cambridge trên bản chữ máy chấm nghe được (N2, BE 23/12). */
const speakingGradeRaw = load("speaking-grade.system.md");
export const SPEAKING_GRADE_PROMPT = stripComments(speakingGradeRaw);
export const SPEAKING_GRADE_PROMPT_VERSION = /prompt_version:\s*([\w.-]+)/.exec(speakingGradeRaw)?.[1] ?? "speaking-grade-unknown";
/** Bài IELTS ≤ 20 từ: viết bằng tiếng Anh, tiếng khác hay chữ vô nghĩa (BE chốt 25/12). */
export const WRITING_SHORT_PROMPT = stripComments(load("writing-short-language.system.md"));
/** Moov App: học sinh bôi đen chữ ở trang học → tra từ hoặc dịch (22/12). */
const lookupRaw = load("lookup.system.md");
export const LOOKUP_PROMPT = stripComments(lookupRaw);
export const LOOKUP_PROMPT_VERSION = /prompt_version:\s*([\w.-]+)/.exec(lookupRaw)?.[1] ?? "lookup-unknown";
/** Moov App: người học đọc to 1 câu, máy chấm nói Alibaba cho điểm → lời nhận xét dễ hiểu. */
export const PRONUNCIATION_FEEDBACK_PROMPT = stripComments(load("pronunciation-feedback.system.md"));
/** One-time legacy report-template classification (AI Insights A3). */
export const SKILL_MAPPING_PROMPT = stripComments(load("skill-mapping.system.md"));
export const META_EXTRACT_PROMPT = stripComments(load("lead_state.extract.md"));
/** Chọn buổi học thử khách đã chốt (call phụ trước lượt chính — chat/trial-choice.ts). */
export const TRIAL_CHOICE_PROMPT = stripComments(load("trial_choice.extract.md"));
/** Migration Center — map cột file nguồn → trường MoovOS (BE gọi /api/migration/map-columns). */
export const MIGRATION_MAP_PROMPT = stripComments(load("migration.map-columns.system.md"));

export function fill(tpl: string, vars: Record<string, string>): string {
    return tpl.replace(/\{\{(\w+)\}\}/g, (_, k: string) => vars[k] ?? "");
}

type CachedPart = { type: "text"; text: string; cache_control?: { type: "ephemeral" } };
const cached = (text: string): CachedPart => ({ type: "text", text, cache_control: { type: "ephemeral" } });

export interface HistoryMsg {
    role: "user" | "assistant";
    content: string;
}

export interface ConsultantPromptInput {
    tenantLang: string;
    /** Ngôn ngữ TRẢ LỜI lượt này (đã detect từ tin khách, fallback tenantLang) — consultant.ts tính. */
    replyLang?: string;
    tone?: string | null;
    extraInstructions?: string | null;
    tenantBlock: string;
    history: HistoryMsg[];
    leadState: Record<string, unknown>;
    /** yyyy-MM-dd theo timezone tenant — chỉ đi vào user message cuối. */
    today: string;
    turn: number;
    userMessage: string;
    /** <data type="parent"> cho PH đăng nhập — đi trong user message cuối (phần động). */
    parentBlock?: string | null;
}

const LANG_NAMES: Record<string, string> = {
    vi: "Vietnamese", en: "English", th: "Thai", id: "Indonesian", ms: "Malay", zh: "Chinese",
    fr: "French", es: "Spanish", ja: "Japanese", ko: "Korean",
};

export function buildConsultantMessages(i: ConsultantPromptInput): LlmMessage[] {
    const block1 = fill(BLOCK1, { tenant_lang: i.tenantLang });
    const block2 = fill(BLOCK2_TPL, { global_policy_snippets: GLOBAL_POLICY });
    const block3 = fill(BLOCK3_TPL, {
        tenant_lang: i.tenantLang,
        tone: i.tone?.trim() || "friendly and professional",
        extra_instructions: i.extraInstructions?.trim() ? `Center instructions: ${i.extraInstructions.trim()}` : "",
        tenant_block: i.tenantBlock,
    });

    const msgs: LlmMessage[] = [
        // Cast: OpenAI type không có cache_control nhưng DashScope đọc field này.
        { role: "system", content: [cached(block1), cached(block2), cached(block3)] as never },
    ];

    const hist = i.history;
    hist.forEach((h, idx) => {
        const isPenultimate = idx === hist.length - 2 && hist.length >= 2;
        // cache #4 ở tin áp chót: phần history cũ ổn định qua các lượt.
        const content = isPenultimate ? ([cached(h.content)] as never) : h.content;
        msgs.push({ role: h.role, content } as LlmMessage);
    });

    // Escape ' < > trong JSON (vẫn là JSON hợp lệ): tên "O'Brien" từng đóng sớm thuộc tính lead_state='…',
    // còn "/>" trong giá trị đóng luôn thẻ <state> (review AI 2026-09-25 P2-5).
    const leadJson = JSON.stringify(i.leadState).replace(/'/g, "\\u0027").replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
    const state = `<state today="${i.today}" turn="${i.turn}" lead_state='${leadJson}'/>`;
    // Nhắc META mỗi lượt ở phần ĐỘNG (không phá cache): Qwen Flash quên rule cuối system sau vài lượt.
    const parent = i.parentBlock ? `${i.parentBlock}\n` : "";
    // Ngôn ngữ nhắc ở phần ĐỘNG: Qwen Flash bỏ rule 2 ở system, trả tiếng Việt cho khách gõ tiếng Anh
    // vì dữ liệu tenant là tiếng Việt (prod 2026-09-15). replyLang = detectLang(tin khách) ?? ngôn ngữ FE/tenant —
    // nêu ĐÍCH DANH ("Reply in English"), câu điều kiện "language of the message" Flash vẫn bỏ qua.
    const reply = i.replyLang ?? i.tenantLang;
    const languageInstruction = reply === "auto"
        ? "Detect the language of the latest user message and reply in that same language. Ignore the language of center data and conversation history when choosing the reply language"
        : `Reply in ${LANG_NAMES[reply] ?? reply}`;
    msgs.push({
        role: "user",
        content: `${state}\n${parent}${i.userMessage}\n<reminder>${languageInstruction}. Latest message overrides lead_state. End your reply with the META block.</reminder>`,
    });
    return msgs;
}
