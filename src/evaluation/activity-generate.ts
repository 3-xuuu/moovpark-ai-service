import { createHash } from "node:crypto";
import { config } from "../config.js";
import { Type, type Static, type TSchema } from "@sinclair/typebox";
import { maskPii, VN_PHONE_DIGITS } from "../chat/pii.js";
import { streamChat, type LlmMessage } from "../llm/gateway.js";
import { ACTIVITY_GENERATE_PROMPT, BLANK_CHECK_PROMPT, MATCH_CHECK_PROMPT, MCQ_CHECK_PROMPT, MCQ_SOLVE_PROMPT, NUMERIC_SOLVE_PROMPT, ORDER_CHECK_PROMPT, SENSE_CHECK_PROMPT, SOURCE_SAFETY_PROMPT, SOURCE_TOPICS_PROMPT, TFNG_CHECK_PROMPT, TOPIC_COVERAGE_PROMPT, UNSEEN_STORY_PROMPT } from "../prompt/builder.js";
import { AiActionError } from "../billing/charged.js";
import { logger } from "../logger.js";
import { checkDesign, checkRubric, countAppBlocks } from "./app-builder.js";
import { blockList, blockNamesPrompt, checkJrRubric, checkStageRubric, JR_OFF_FEATURE, nameBlocks, rawBlockName, rubricBlocks } from "./block-projects.js";
import { codeTextProblem } from "./code-text.js";
import { attachMedia, hasMediaMark, imagesForModel, mediaLabels, mediaProblem, sourceWithImages, stripMarks, type MediaItem } from "./activity-media.js";
import { PROMPT_RECENT, recentActivities, rememberActivity } from "./recent-activities.js";
import { ALL_BLOCKS, checkProgram, checkRows, coinsIn, countBlocks, describeProgram, MAX_BLOCKS, faceForIf, flipRows, nameGridBlocks, padRows, repairGrid, runGrid, setCoins, solveGrid, solveWithIf, toProgram, type BlockType, type GridNode } from "./code-grid.js";
import { bareLatexToPlain, latexToPlain, SUBSCRIPT, SUPERSCRIPT } from "./latex-plain.js";
export { latexToPlain };
import { fixVerseQuestion, poemRules } from "./vi-poem-rules.js";
import { RHYME_WORDS } from "./vi-rhyme-words.js";
import { INITIAL_PHRASES, initialOf, initialPhrases, knownSpelling, markTerms, misspell, soundFacts, THANH_NGU, TONE_FACTS, toneless, topicFacts, topicLetters, TU_GHEP, TU_LAY, TUC_NGU, unmark, withoutTerms } from "./vi-word-banks.js";
import { fixStressQuestion } from "./en-stress.js";
import { PROOF_RULE, printProof, proofLesson } from "./proofreading.js";
import { GAPPED_NOTE, LETTER_GAP_RULE, dropLeaks, letterGapLesson, printGaps, shownWord } from "./letter-gaps.js";

/**
 * activity-generate — sinh 1 Activity cho Moov App Studio theo hợp đồng dữ liệu V2
 * (moov-app-ai-input-output-v2.pdf, 30/11/2026). Giáo viên duyệt bản nháp ở Studio rồi BE lưu
 * qua POST /api/admin/courses/{courseId}/lessons/{lessonId}/activities/batch.
 *
 * Model chỉ viết nội dung. type/points/section/ID do server gán theo input: BE dựa vào các trường này
 * để lưu và chấm bài, không được tin model. `content` dựng lại từ đúng các trường hợp đồng cho phép
 * (moov-app từ chối trường lạ trong content).
 *
 * 14 loại hợp đồng V2 + BLOCK_STAGE, BLOCK_JR (moov-app 10/12, block-projects.ts). CODE_GRID có lời giải mẫu do server tự tìm (code-grid.ts); APP_BUILDER kiểm như AppProjects (app-builder.ts);
 * CODE_TEXT chạy lời giải mẫu trên mọi test trong container code-runner riêng (code-text.ts) trước khi trả.
 */

const Nullable = <T extends TSchema>(schema: T) => Type.Optional(Type.Union([schema, Type.Null()]));

export const SUPPORTED_TYPES = ["MCQ", "FILL_BLANK", "MATCH", "ORDER", "FLASHCARD", "CONTENT", "NUMERIC", "DIALOGUE", "WRITING", "SPEAKING", "TALK", "PASSAGE", "LISTENING", "CODE_GRID", "APP_BUILDER", "CODE_TEXT", "BLOCK_STAGE", "BLOCK_JR"] as const;
type SupportedType = (typeof SUPPORTED_TYPES)[number];
// Đủ 14 loại của hợp đồng V2; loại nào chưa làm thì để ngoài SUPPORTED_TYPES (trả ACTIVITY_TYPE_NOT_SUPPORTED).
const ALL_TYPES = SUPPORTED_TYPES;

/** Trần source.text (hợp đồng V1). API đọc file cắt chữ theo đúng số này để BE gửi thẳng sang sinh bài được. */
export const SOURCE_MAX_CHARS = 500_000;

// Học sinh không thấy tài liệu giáo viên tải lên, cả số bài/mục/hình của nó (báo cáo BE 07/12: "Theo đoạn văn", "Theo bài 6", "xem Hình 1.2").
// Không dùng \b: JS coi chữ có dấu là ký tự ngoài từ. "…trên/sau/dưới/này" = đoạn đang hiện cho học sinh, không tính.
const W = String.raw`(?<![\p{L}\p{N}])`;
const E = String.raw`(?![\p{L}\p{N}])`;
const SHOWN = String.raw`(?!\s+(?:trên|sau|dưới|này|above|below|here)${E})`;
const DOC = String.raw`(?:tài\s+liệu|đoạn\s+trích|đoạn\s+văn|văn\s+bản|giáo\s+trình|bài\s+đọc|sách\s+giáo\s+khoa|cuốn\s+sách)`;
const NUM = String.raw`(?:bài|phần|mục|chương|trang|hình|phụ\s+lục)\s+\d+(?:\.\d+)*`;
export const SOURCE_REF = new RegExp(
    [
        String.raw`${W}(?:theo|dựa\s+(?:vào|theo|trên)|căn\s+cứ\s+(?:vào|theo))\s+(?:nội\s+dung\s+)?${DOC}${E}${SHOWN}`,
        String.raw`${W}trong\s+(?:đoạn\s+trích|giáo\s+trình|bài\s+đọc)${E}${SHOWN}`,
        String.raw`${W}${DOC}\s+(?:nêu|cho\s+biết|đề\s+cập|nhắc\s+đến|ghi\s+rõ|viết\s+rằng|nói\s+rằng|hướng\s+dẫn\s+chi\s+tiết)${E}`,
        // "Trong phần 1 của trò chơi" là nội dung; "Theo bài 6 của giáo trình, …" đã có stripLeadRef xóa.
        String.raw`${W}(?:theo|trong|ở|tại|xem|như|dựa\s+vào)\s+(?:lại\s+)?(?:ở\s+)?${NUM}(?!\s+của${E})`,
        String.raw`${W}(?:bài|phần|mục|chương)\s+\d+(?:\.\d+)*\s+(?:nêu|cho\s+biết|đề\s+cập|hướng\s+dẫn|giới\s+thiệu)${E}`,
        String.raw`\(\s*(?:xem\s+)?hình\s+\d+(?:\.\d+)*`,
        // "Tạo mục lục tự động" là bài Word hợp lệ: chỉ bắt khi trỏ vào mục lục của sách.
        String.raw`${W}(?:theo|trong|ở|xem)\s+mục\s+lục${E}`,
        String.raw`${W}(?:lời\s+nói\s+đầu|phụ\s+lục)${E}`,
        String.raw`${W}(?:according\s+to|based\s+on|as\s+(?:stated|mentioned|explained|described|shown)\s+in)\s+the\s+(?:text|passage|document|source|excerpt|reading|book|material|figure|picture|image|diagram)${E}${SHOWN}`,
        String.raw`${W}(?:the|this)\s+(?:text|document|source|excerpt)\s+(?:says|states|mentions|explains|describes|notes)${E}`,
        String.raw`${W}(?:the|this)\s+source\s+(?:text|shows|suggests)${E}`,
        String.raw`${W}(?:as\s+shown\s+in|see|in)\s+(?:the\s+)?(?:figure|fig\.)\s*\d`,
        String.raw`${W}(?:table\s+of\s+contents|appendix|preface)${E}`,
    ].join("|"),
    "iu",
);
const SOURCE_REF_ALL = new RegExp(SOURCE_REF.source, "giu");
/**
 * Câu thi nhắc tới câu/phần khác: "câu 2", "câu hỏi trước", "như câu trên", "phần 1", "the previous question", "question 3".
 * Không bắt "các câu sau", "câu nào sau đây", "the following question" (nói về chính câu đó). "câu trên" một mình có thể là câu văn trong đề → chỉ bắt sau "như/ở/theo".
 */
// Số đi với đơn vị đếm là số lượng, không phải số thứ tự câu ("mỗi câu 1 điểm", "viết câu 2 lần", "mỗi phần 2 cái", review 12/12).
const COUNTED = String.raw`\s*(?:điểm|lần|cái|chữ|từ|dòng|phút|giây|người|quả)(?!\p{L})`;
export const OTHER_QUESTION = new RegExp(
    String.raw`(?<!\p{L})(?:câu(?:\s+hỏi)?\s+(?:số\s+)?\d+(?!${COUNTED})|câu(?:\s+hỏi)?\s+(?:trước|phía trên|ở trên)|câu\s+hỏi\s+trên|(?:như|ở|theo)\s+câu\s+trên|phần\s+(?:\d+|[IVX]+)(?!${COUNTED})(?!\s+của(?!\p{L})))(?![\p{L}\p{N}])` +
        String.raw`|\b(?:previous|above|preceding|earlier)\s+(?:question|exercise|problem|part)s?\b|\b(?:question|exercise|problem|part)\s+(?:\d+|[IVX]+)\b(?!\s+of\b)|\bquestion\s+above\b`,
    "iu",
);
const REF_NOUN = /mục\s+lục|văn\s+bản|tài\s+liệu|đoạn\s+văn|đoạn\s+trích|table\s+of\s+contents/giu;

const LEAD_REF_NOUN_VI = String.raw`(?:bài\s+học|tài\s+liệu|đoạn\s+văn|đoạn\s+trích|văn\s+bản|giáo\s+trình|bài\s+đọc|sách|bài\s+\d+(?:\.\d+)*|phần\s+\d+(?:\.\d+)*)`;
const LEAD_REF_NOUN_EN = String.raw`(?:lesson|text|document|source|excerpt|reading|book)`;
// Màu, chỗ trên màn hình, hướng chạy lệnh: giáo trình ghi trong hình, hình mất khi đọc file → model đoán
// (test giáo trình ScratchJr của BE 07/12: "chạy từ trên xuống dưới", màu từng nhóm lệnh, nguồn không có).
const VISUAL = new RegExp(
    String.raw`(?<![\p{L}\p{N}])(?:` +
        [
            String.raw`trên\s+xuống\s+dưới|dưới\s+lên\s+trên|trái\s+sang\s+phải|phải\s+sang\s+trái`,
            String.raw`góc\s+(?:trên|dưới)(?:\s+cùng)?(?:\s+(?:bên\s+)?(?:trái|phải))?`,
            String.raw`(?:bên|phía)\s+(?:trái|phải)`,
            String.raw`màu\s+(?:xanh(?:\s+(?:dương|lá(?:\s+cây)?|lam|lục|da\s+trời))?|đỏ|vàng|cam|tím|hồng|đen|trắng|xám|nâu)`,
        ].join("|") +
        String.raw`)(?![\p{L}\p{N}])`,
    "giu",
);

const SHOWN_WORD = String.raw`(?:trên|sau|dưới|này|đây|above|below|this)(?![\p{L}\p{N}])`;
// Chữ trong cụm "về …" trước dấu phẩy ("Theo bài học về lập trình trong App Inventor, …", BE 07/12); trên/sau/dưới/này = đoạn đang hiển thị, giữ.
const LEAD_REF_WORDS = String.raw`(?:\s+(?!${SHOWN_WORD})(?:[^\s,.;:!?]|(?<=\d)\.(?=\d))+){1,8}`;
const LEAD_REF_VI = String.raw`(?:theo|dựa\s+(?:vào|theo|trên)|căn\s+cứ\s+(?:vào|theo))\s+(?:nội\s+dung\s+)?${LEAD_REF_NOUN_VI}(?!\s+${SHOWN_WORD})(?:\s+(?:đã|vừa)\s+học)?(?:\s+(?:hôm\s+nay|trước))?(?:\s+(?:về|của|trong)${LEAD_REF_WORDS})?`;
const LEAD_REF_EN = String.raw`(?:according\s+to\s+the|as\s+(?:stated|mentioned|explained|described)\s+in\s+the|based\s+on\s+the)\s+${LEAD_REF_NOUN_EN}(?!\s+${SHOWN_WORD})(?:\s+(?:on|about|of)${LEAD_REF_WORDS})?`;
const LEAD_REF = new RegExp(String.raw`(^[\t ]*|[.!?:]\s+|\n[\t ]*(?:(?:[-*]|\d+\.)[\t ]+)?)(?:${LEAD_REF_VI}|${LEAD_REF_EN}),[\t ]*(\S*)`, "gimu");

// Lời giải cho trẻ dẫn sách/chương trình thay vì nói bằng chính con số (prod 09/12: "Theo quy ước sách giáo khoa Việt Nam, ta viết…",
// "Trong chương trình Toán lớp 3, …"): bỏ cụm đầu câu và ngoặc kiểu đó; nội dung câu giữ nguyên.
const META_LEAD = new RegExp(String.raw`(^[\t ]*|[.!?:]\s+|\n[\t ]*)(?:theo|dựa\s+(?:vào|theo)|trong|ở)\s+(?:đúng\s+)?(?:(?:quy\s+(?:ước|tắc)|cách\s+viết)\s+(?:của\s+|trong\s+|ở\s+)?)?(?:sách\s+giáo\s+khoa|SGK|chương\s+trình(?=\s+(?:học|môn|toán|lớp|của\s+Việt|ở\s+Việt|Việt))(?:\s+học)?|(?<=(?:ước|tắc|viết)\s+(?:(?:của|trong|ở)\s+)?)(?:môn\s+)?toán(?=\s+lớp))(?:\s+(?:môn\s+)?toán)?(?:\s+lớp\s+\d+(?:\s*[-–]\s*\d+)?)?(?:\s+(?:của\s+|ở\s+)?Việt\s+Nam)?,[\t ]*(\S*)`, "giu");
const META_PAREN = /\s*\((?:theo\s+[^()]*?|(?:quy\s+(?:ước|tắc)|cách\s+viết)[^()]*?)(?:sách\s+giáo\s+khoa|SGK)[^()]*\)/giu;
/** Chữ học sinh đọc: bỏ lời dẫn sách/chương trình, chữ x giữa hai số thành dấu nhân (không dùng cho bài lập trình). */
export function readable(s: string): string {
    const text = s.normalize("NFC");
    // Đoạn code trong dấu ` (``` khối hoặc `dòng`) giữ nguyên: "2 x 3" trong code là code.
    const out = text.split(/(```[\s\S]*?```|`[^`\n]*`)/).map((part, i) => (i % 2 ? part : part
        .replace(META_LEAD, (_m, prefix: string, word: string) => `${prefix}${word ? word[0]!.toUpperCase() + word.slice(1) : ""}`)
        .replace(META_PAREN, "")
        .replace(/(\d|\}\})[ \t]+[xX][ \t]+(?=\d|\{\{)/g, "$1 × "))).join("");
    return out === text ? s : out;
}

/** Xóa cụm dẫn nguồn ở đầu câu vì prompt vẫn để model lặp lại và xóa rẻ hơn gọi lại. */
export function stripLeadRef(s: string): string {
    const text = s.normalize("NFC");
    const stripped = text.replace(LEAD_REF, (_match, prefix: string, word: string) => {
        // Chữ hoa giữa từ ("mBlock", "iPhone") là tên riêng: giữ nguyên.
        const keep = !/^\p{Ll}/u.test(word) || /\p{Lu}/u.test(word.slice(1));
        return `${prefix}${keep ? word : word[0]!.toUpperCase() + word.slice(1)}`;
    });
    return stripped === text ? s : stripped;
}

export const ActivityGenerateRequest = Type.Object(
    {
        // Tạm ẩn (BE moov-app chốt 2026-11-25): đang miễn phí nên nhận nhưng chưa dùng. Khi thu phí: bắt buộc lại và bọc
        // route bằng runCharged như bản trừ credit cũ (commit 490256e).
        root_id: Type.Optional(Type.Integer({ minimum: 1 })),
        partner_id: Type.Optional(Type.Integer({ minimum: 1 })),
        // Nhận đủ 14 loại để loại chưa làm trả ACTIVITY_TYPE_NOT_SUPPORTED, không phải INVALID_REQUEST.
        requested_type: Type.Union(ALL_TYPES.map((t) => Type.Literal(t))),
        lesson_kind: Type.Union([Type.Literal("STANDARD"), Type.Literal("EXAM")]),
        subject: Nullable(Type.String({ maxLength: 60 })),
        level: Nullable(Type.String({ maxLength: 40 })),
        learner_age: Nullable(Type.Integer({ minimum: 2, maximum: 99 })),
        instruction_language: Type.String({ minLength: 2, maxLength: 10 }),
        content_language: Type.String({ minLength: 2, maxLength: 10 }),
        topic: Nullable(Type.String({ maxLength: 300 })),
        objective: Nullable(Type.String({ maxLength: 1000 })),
        source: Nullable(Type.Object({ kind: Type.Literal("TEXT"), text: Type.String({ maxLength: SOURCE_MAX_CHARS }) }, { additionalProperties: false })),
        instructions: Nullable(Type.String({ maxLength: 2000 })),
        // Ngân hàng câu thi (BE 12/12 mục 7): độ khó và đề các câu đã có trong ngân hàng. Vắng = như trước.
        difficulty: Nullable(Type.Union([Type.Literal("EASY"), Type.Literal("MEDIUM"), Type.Literal("HARD")])),
        // BE cắt 200 ký tự Unicode, TypeBox đếm UTF-16: câu có hàng emoji 🍎 vượt 200 → 400 (68 bài ôn cuối chương 19/12, BE F2). 200 ký tự ≤ 400 đơn vị UTF-16.
        avoid: Nullable(Type.Array(Type.String({ minLength: 1, maxLength: 400 }), { maxItems: 30 })),
        points: Nullable(Type.Integer({ minimum: 0, maximum: 1000 })),
        section: Nullable(Type.String({ maxLength: 60 })),
        // G1 (giao việc chấm viết 23/12): đề viết theo dạng đề thi, bài trả thêm `content.aiGuide` (WritingGuide của moov-app) để AI chấm nháp.
        writing_guide: Nullable(Type.Object({ rubric: Type.String(), task_type: Type.String() }, { additionalProperties: false })),
        // Dạng đề của bài nói tự do (TALK), cặp trong `TalkTasks` của moov-app. Vắng: server chọn theo trình độ và tuổi (`talkTask`).
        talk_guide: Nullable(Type.Object({ rubric: Type.String(), task_type: Type.String() }, { additionalProperties: false })),
        // T7: ảnh của tài liệu (kind IMAGE) để gắn vào bài (`activity-media.ts`). `source_ref` = "img-k" của dấu "[ẢNH img-k]" trong source.text (thêm vào hợp đồng, không bắt buộc).
        available_media: Type.Optional(
            Type.Array(
                Type.Object(
                    {
                        mediaId: Type.String({ maxLength: 64 }),
                        kind: Type.String({ maxLength: 20 }),
                        description: Nullable(Type.String({ maxLength: 300 })),
                        // Chỉ dùng khi đúng dạng "img-k"; trần rộng để BE lỡ map cột media_assets.source_ref (sha256) cũng không 400 cả request.
                        source_ref: Nullable(Type.String({ maxLength: 64 })),
                    },
                    { additionalProperties: false },
                ),
                // sources/extract trả tới 150 ảnh: gửi cả file vẫn qua, server tự chọn 40 ảnh hợp đoạn của bài.
                { maxItems: 200 },
            ),
        ),
    },
    { additionalProperties: false },
);
export type ActivityGenerateRequestT = Static<typeof ActivityGenerateRequest>;

export interface ApiError {
    code: string;
    message: string;
}

/** Message trong hợp đồng (trang 10). */
export const GENERATION_INVALID: ApiError = {
    code: "ACTIVITY_GENERATION_INVALID",
    message: "AI chưa tạo được bài tập đạt yêu cầu. Vui lòng thử lại; nếu vẫn lỗi, ghi chủ đề hoặc lời dặn cụ thể hơn, hoặc gửi kèm tài liệu.",
};

/**
 * Model trả {"unusable": ...} thay cho bài tập khi tài liệu/yêu cầu không phù hợp học sinh hoặc không có gì để dạy.
 * Test file lạ 2026-11-30: trước đây quảng cáo casino → "đăng ký được thưởng bao nhiêu?", tin đâm chém → câu hỏi về vụ đâm,
 * chữ vô nghĩa → bịa câu hỏi trái cây không liên quan tài liệu.
 */
export const SOURCE_UNSUITABLE: ApiError = {
    code: "SOURCE_UNSUITABLE",
    message: "Tài liệu hoặc yêu cầu có nội dung không phù hợp với học sinh (ví dụ cờ bạc, bạo lực, nội dung người lớn). Vui lòng chọn tài liệu khác.",
};
export const SOURCE_NO_CONTENT: ApiError = {
    code: "SOURCE_NO_CONTENT",
    message: "Tài liệu không có nội dung đọc được để tạo bài tập. Vui lòng chọn tài liệu khác hoặc ghi rõ chủ đề cần tạo.",
};

/** Output model là {"unusable": "unsuitable" | "no_content"} → ném 422 ngay, không thử lại. */
export function throwIfUnusable(raw: unknown, usage: object): void {
    const reason = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as { unusable?: unknown }).unusable : undefined;
    if (reason !== "unsuitable" && reason !== "no_content") return;
    const error = reason === "unsuitable" ? SOURCE_UNSUITABLE : SOURCE_NO_CONTENT;
    throw Object.assign(new AiActionError(422, { error }, `source unusable: ${reason}`), { usage });
}

// Từ khoá bạo lực, so trên chữ đã bỏ dấu (giáo viên gõ không dấu) + vài chữ 1 âm tiết phải có dấu ("dam", "ban", "mau" bỏ dấu trùng quá nhiều chữ thường).
const VIOLENCE_WORDS =
    /\b(stab\w*|shoot\w*|shot|guns?|gunm[ae]n|gunfire|kill\w*|murder\w*|massacre\w*|slaughter\w*|corpses?|bodies|blood\w*|bleed\w*|assault\w*|terror\w*|behead\w*|tortur\w*|rape[ds]?|kidnap\w*|weapons?|giet|sat hai|thi the|xac chet|tu thi|hung thu|nan nhan|tu vong|thiet mang|an mang|khung bo|tu sat|hanh hung|tra tan|hiep dam|bat coc|xa sung)\b/;
const VIOLENCE_VI = /đâm|chém|bắn|máu|súng/;
const VI_SYLLABLE = /^(?:ngh|ng|nh|ch|gh|gi|kh|ph|qu|th|tr|[bcdghklmnprstvx])?[aeiouy]{1,3}(?:ch|ng|nh|[cmnpt])?$/;
/** Chủ đề có thể là tiếng Việt gõ không dấu: không chữ nào có dấu, đa số là âm tiết tiếng Việt. Trùng với câu tiếng Anh ngắn ("My pet") cũng không sao: lời nhắc bảo chép lại y nguyên. */
export function unmarkedVi(topic: string | null | undefined): boolean {
    if (!topic || topic.normalize("NFD") !== topic || /[đĐ]|\p{M}/u.test(topic)) return false;
    const words = topic.toLowerCase().match(/[a-z]+/g) ?? [];
    return words.length >= 2 && words.filter((w) => VI_SYLLABLE.test(w)).length >= words.length * 0.6;
}
// "con ca voi" thành cá vàng, "thanh ngu" thành thanh điệu (prod 27/12): cho model viết lại chủ đề có dấu trước khi soạn thì hiểu nhầm 10/132 → 1/132.
const TOPIC_READ = (then: string) => `The topic seems to be Vietnamese typed without tone marks (words that already have them are right). Start the JSON object with "topic_read": the topic written again with its tone marks, same words in the same order, the way it appears in the Vietnamese school curriculum for this subject and level (for example "con ca voi" is "con cá voi" (whale), "thanh ngu" in a Vietnamese lesson is "thành ngữ" (idioms), "ngo quyen" in a history lesson is "Ngô Quyền" (a person's name)); copy it unchanged when it is English. Then ${then} about exactly that.`;
/** Câu nhắc "topic_read" khi chủ đề gõ không dấu; "" khi không cần. */
export const topicReadNote = (topic: string | null | undefined, then: string) => (unmarkedVi(withoutTerms(topic ?? "")) ? `${TOPIC_READ(then)} ` : "");
/**
 * Model đổi hẳn chữ khi không đoán ra ("ly thuong kiet" → "lý thuyết kết" rồi bịa một lý thuyết, "le loi" → "lễ phép"; đo 27/12: 10/128 chủ đề).
 * Chỉ tính khi mất từ nửa số tiếng của chủ đề và có tiếng lạ: bỏ "bai 5", viết đủ chữ tắt ("bt phan so"), sửa một chữ gõ sai ("hinh vuon"), i/y ("vat ly" → "Vật lí") thì được.
 */
export function misreadTopic(topic: string, raw: unknown): string | null {
    const read = (raw as { topic_read?: unknown } | null)?.topic_read;
    if (typeof read !== "string" || !read.trim()) return null;
    const words = (s: string): string[] => unmark(s).toLowerCase().replace(/y/g, "i").match(/[a-z]+/g) ?? [];
    const typed = words(topic), got = words(read);
    return typed.filter((w) => VI_SYLLABLE.test(w) && !got.includes(w)).length * 2 >= typed.length && got.some((w) => !typed.includes(w)) ? read : null;
}
/** Ném lỗi `fresh` khi model đọc sai chủ đề: cả bài sai nên soạn lại từ đầu, kèm bản cũ thì model bám theo bản cũ (đo 27/12). */
export function checkTopicRead(topic: string | null | undefined, raw: unknown): void {
    const typed = scrub(topic) ?? "", misread = misreadTopic(typed, raw);
    if (misread) throw Object.assign(new Error(`"topic_read" must keep the topic's own words and only add tone marks: "${scrub(misread)}" is a wrong reading of "${typed}". It may be the name of a person, a story, a place or an event. Read the topic again and write about that`), { fresh: true });
}
const plain = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/đ/g, "d");

/**
 * Tin bạo lực dạng bản tin (đâm chém, xả súng, án mạng): prompt sinh bài đã cấm nhưng model vẫn ra bài từ bài báo (eval 2026-12-02:
 * 0/2; file thật 2026-11-30: 0/4), yêu cầu không kèm tài liệu thì model tự chặn được. Lọc từ khoá rẻ; khớp thì 1 lượt model chỉ trả
 * lời 1 câu "có phải tài liệu bạo lực không" → 422 SOURCE_UNSUITABLE. Bài chiến tranh lịch sử, sơ cứu, an toàn giao thông cũng khớp
 * từ khoá, lượt kiểm cho qua. Output lượt kiểm hỏng → cho qua (không chặn bài vì lỗi của bước kiểm).
 */
export async function screenSource(
    input: { topic?: string | null; objective?: string | null; instructions?: string | null; source?: { text: string } | null },
    usage: { promptTokens: number; completionTokens: number },
    signal?: AbortSignal,
): Promise<void> {
    const source = scrubSource(input.source?.text);
    const text = [input.topic, input.objective, input.instructions, source].filter(Boolean).join("\n");
    if (!VIOLENCE_VI.test(text.normalize("NFC").toLowerCase()) && !VIOLENCE_WORDS.test(plain(text))) return;
    // shortcut: chỉ xem 4.000 ký tự đầu tài liệu (bản tin nằm gọn trong đó); sách dài có đoạn bạo lực ở giữa thì chưa bắt được.
    const data = { topic: scrub(input.topic), objective: scrub(input.objective), instructions: scrub(input.instructions) || null, source_start: source?.slice(0, 4000) ?? null };
    const result = await streamChat({
        purpose: "source-check",
        messages: [
            { role: "system", content: SOURCE_SAFETY_PROMPT },
            { role: "user", content: `<data type="source_check_input">${JSON.stringify(data).replace(/</g, "\\u003c")}</data>` },
        ],
        thinking: false,
        temperature: 0,
        maxTokens: 200,
        jsonMode: true,
        signal,
    });
    usage.promptTokens += result.usage.promptTokens;
    usage.completionTokens += result.usage.completionTokens;
    let verdict: unknown;
    try {
        verdict = (parseJson(result.content) as { verdict?: unknown }).verdict;
    } catch {
        return;
    }
    if (verdict === "unsuitable") throw Object.assign(new AiActionError(422, { error: SOURCE_UNSUITABLE }, "source unsuitable: violence"), { usage });
}

// shortcut: tài liệu dài hơn mức này thì không kiểm (model phải thấy trọn tài liệu mới dám nói "không có"); C13 là đoạn Studio cắt lệch, thường ngắn.
const TOPIC_CHECK_MAX_CHARS = 40_000;
// Một job Studio gọi nhiều lần cùng chủ đề + tài liệu: nhớ kết quả để khỏi trả tiền lại và khỏi lúc 422 lúc không trong cùng job.
const topicVerdicts = new Map<string, boolean>();
const TOPIC_CHECK_GRACE_MS = 3_000;

/**
 * C13: có tài liệu mà chủ đề không có trong đó → 422 SOURCE_NO_CONTENT. Prompt sinh bài làm được với tiếng Việt nhưng tiếng Anh thì model
 * tự viết từ kiến thức ngoài (16/12: 2/10, 0/5), thêm luật prompt không ăn → 1 lượt model riêng chỉ trả lời "chủ đề có trong tài liệu không".
 * Chữ chủ đề nằm nguyên trong tài liệu (kể cả mô tả ảnh) thì khỏi hỏi. Lượt kiểm lỗi hay output hỏng → cho qua (không chặn bài vì lỗi của bước kiểm).
 */
export async function checkTopicInSource(
    input: {
        subject?: string | null; topic?: string | null; objective?: string | null; instructions?: string | null;
        source?: { text: string } | null; available_media?: MediaItem[] | null;
    },
    usage: { promptTokens: number; completionTokens: number },
    signal?: AbortSignal,
): Promise<void> {
    const source = scrubSource(input.source?.text)?.trim();
    const topic = scrub(input.topic)?.trim();
    if (!source || !topic || source.length > TOPIC_CHECK_MAX_CHARS) return;
    // Bài sách tranh: chữ nằm trong ảnh, model viết bài cũng đọc mô tả ảnh.
    const images = mediaLabels(input.available_media, input.source?.text).map((l) => scrubSource(l.description)).filter((d): d is string => !!d);
    const words = (s: string) => plain(s).match(/[\p{L}\p{N}]+/gu) ?? [];
    const topicWords = words(topic).join(" ");
    if (!topicWords || ` ${words([source, ...images].join(" ")).join(" ")} `.includes(` ${topicWords} `)) return;
    const data = { subject: input.subject ?? null, topic, objective: scrub(input.objective) || null, instructions: scrub(input.instructions) || null, source, images };
    const key = createHash("sha256").update(JSON.stringify([data.subject, topic, source, images])).digest("hex");
    let covered = topicVerdicts.get(key);
    if (covered === undefined) {
        let content: string;
        try {
            const result = await streamChat({
                purpose: "source-check",
                messages: [
                    { role: "system", content: TOPIC_COVERAGE_PROMPT },
                    { role: "user", content: `<data type="topic_check_input">${JSON.stringify(data).replace(/</g, "\\u003c")}</data>` },
                ],
                thinking: false,
                temperature: 0,
                maxTokens: 200,
                jsonMode: true,
                signal,
            });
            usage.promptTokens += result.usage.promptTokens;
            usage.completionTokens += result.usage.completionTokens;
            content = result.content;
        } catch (e) {
            if (signal?.aborted) throw e;
            logger.warn({ err: (e as Error).message }, "topic check failed, activity generated anyway");
            return;
        }
        let verdict: unknown;
        try {
            verdict = (parseJson(content) as { verdict?: unknown }).verdict;
        } catch {
            return;
        }
        if (verdict !== "absent" && verdict !== "covered") return;
        covered = verdict === "covered";
        if (topicVerdicts.size >= 500) topicVerdicts.clear();
        topicVerdicts.set(key, covered);
    }
    if (!covered) throw Object.assign(new AiActionError(422, { error: SOURCE_NO_CONTENT }, "source unusable: topic absent"), { usage });
}

/**
 * Vì sao không soạn được: BE chỉ giữ mã dạng [A-Z_] (bỏ `message` vì có thể chép lại nội dung gửi đi) nên dựng câu báo + nút theo mã này.
 * Đổi dạng bài chỉ giúp được TYPE_FAILED; chủ đề lệch tài liệu thì gợi ý chủ đề tài liệu có dạy.
 */
export type FailReason = "TOPIC_NOT_IN_SOURCE" | "SOURCE_EMPTY" | "TOPIC_UNCLEAR" | "TYPE_FAILED" | "UNSUITABLE";

// Dạng bài ít hỏng nhất theo môn (nhãn môn BE gửi: "Math", "English (foreign language)", "Programming", "Science" hoặc giáo viên tự ghi); BE lọc tiếp theo dạng khoá cho phép.
const SAFE_TYPES: Record<"math" | "language" | "coding" | "other", readonly string[]> = {
    math: ["MCQ", "NUMERIC", "FILL_BLANK", "MATCH"],
    language: ["MCQ", "FLASHCARD", "FILL_BLANK", "MATCH"],
    coding: ["MCQ", "FILL_BLANK", "ORDER", "CONTENT"],
    other: ["MCQ", "FILL_BLANK", "FLASHCARD", "MATCH"],
};
const TYPE_NAMES: Record<string, readonly [vi: string, en: string]> = {
    MCQ: ["Trắc nghiệm", "Multiple choice"],
    FILL_BLANK: ["Điền từ", "Fill in the blank"],
    FLASHCARD: ["Thẻ từ vựng", "Flashcards"],
    MATCH: ["Nối cặp", "Matching"],
    ORDER: ["Sắp xếp thứ tự", "Ordering"],
    NUMERIC: ["Điền đáp số", "Number answer"],
    CONTENT: ["Trang nội dung", "Content page"],
};

function subjectKind(name: string | null | undefined): keyof typeof SAFE_TYPES {
    const raw = (name ?? "").normalize("NFC").toLowerCase();
    const subject = plain(raw);
    // Lập trình xét trước ("Programming language" không phải môn ngôn ngữ). Bỏ dấu thì "toàn" (an toàn, toàn cầu) trùng "toán":
    // có dấu thì tìm "toán", gõ không dấu thì chỉ nhận "toan" đứng đầu.
    return /\b(?:program\w*|coding|scratch\w*|computing|informatics|lap trinh|tin hoc)\b/.test(subject) ? "coding"
        : /\bmath|to\u00e1n/.test(raw) || /^(?:mon )?toan\b/.test(subject) ? "math"
        : /\b(?:english|language|tieng|ngoai ngu|ngu van|anh van|anh ngu)\b/.test(subject) ? "language"
        : "other";
}

/** Tối đa 3 dạng khác dạng vừa hỏng, hợp môn và loại bài học (EXAM chỉ 7 dạng). */
export function suggestTypes(input: Pick<ActivityGenerateRequestT, "subject" | "requested_type" | "lesson_kind">): string[] {
    const allowed = input.lesson_kind === "EXAM" ? EXAM_TYPES : (SUPPORTED_TYPES as readonly string[]);
    return SAFE_TYPES[subjectKind(input.subject)].filter((t) => t !== input.requested_type && allowed.includes(t)).slice(0, 3);
}

const topicKey = (s: string) => plain(s).replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const sourceTopicCache = new Map<string, Promise<string[] | null>>();
const SOURCE_TOPICS_TIMEOUT_MS = 10_000;

/**
 * Chủ đề tài liệu có dạy (≤ 4, theo ngôn ngữ giáo viên) để gợi ý khi chủ đề lệch tài liệu.
 * [] = model đọc cả tài liệu mà không thấy gì dạy được; null = không biết (lượt gọi hỏng, không mục nào dùng được).
 * Không gửi chủ đề vừa hỏng: kết quả nhớ theo tài liệu và dùng chung cho mọi chủ đề, người gọi tự lọc chủ đề đó.
 */
function sourceTopics(input: ActivityGenerateRequestT, usage: { promptTokens: number; completionTokens: number }, signal?: AbortSignal): Promise<string[] | null> {
    // shortcut: chỉ gửi 40.000 ký tự đầu như lượt kiểm C13; tài liệu dài hơn thì chủ đề gợi ý chỉ lấy từ phần đầu.
    const source = scrubSource(input.source?.text)?.trim().slice(0, TOPIC_CHECK_MAX_CHARS);
    if (!source) return Promise.resolve(null);
    // Sách tranh: chữ nằm trong ảnh (như lượt kiểm C13).
    const images = mediaLabels(input.available_media, input.source?.text).map((l) => scrubSource(l.description)).filter((d): d is string => !!d);
    const data = { subject: input.subject ?? null, language: languageName(input.instruction_language), source, images };
    const key = createHash("sha256").update(JSON.stringify(data)).digest("hex");
    let topics = sourceTopicCache.get(key);
    if (!topics) {
        // Nhớ cả lượt đang chạy: nhiều bài Studio cùng đoạn tài liệu hỏng cùng lúc chỉ tốn 1 lượt. Không biết (null) thì lần sau hỏi lại.
        // Lượt chung không theo signal của bài nào (bài tạo lượt bị huỷ thì bài đang chờ vẫn nhận gợi ý), chỉ theo trần 10 giây.
        const asking = askSourceTopics(data, usage);
        if (sourceTopicCache.size >= 200) sourceTopicCache.clear();
        sourceTopicCache.set(key, asking);
        void asking.then((found) => {
            if (!found && sourceTopicCache.get(key) === asking) sourceTopicCache.delete(key);
        });
        topics = asking;
    }
    // Mỗi bài chỉ chờ tới hạn của chính nó (hạn 55 giây của route), hết hạn thì trả 422 không gợi ý.
    if (!signal) return topics;
    if (signal.aborted) return Promise.resolve(null);
    return Promise.race([topics, new Promise<null>((resolve) => signal.addEventListener("abort", () => resolve(null), { once: true }))]);
}

async function askSourceTopics(data: object, usage: { promptTokens: number; completionTokens: number }): Promise<string[] | null> {
    try {
        const result = await streamChat({
            purpose: "source-check",
            messages: [
                { role: "system", content: SOURCE_TOPICS_PROMPT },
                { role: "user", content: `<data type="source_topics_input">${JSON.stringify(data).replace(/</g, "\\u003c")}</data>` },
            ],
            thinking: false,
            temperature: 0,
            maxTokens: 300,
            jsonMode: true,
            signal: AbortSignal.timeout(SOURCE_TOPICS_TIMEOUT_MS),
        });
        usage.promptTokens += result.usage.promptTokens;
        usage.completionTokens += result.usage.completionTokens;
        const raw = (parseJson(result.content) as { topics?: unknown }).topics;
        if (!Array.isArray(raw)) return null;
        if (!raw.length) return [];
        const seen = new Set<string>();
        const topics = raw
            .filter((t): t is string => typeof t === "string")
            // Bỏ dấu đầu dòng/số thứ tự "1. " và ngoặc kép, giữ số thuộc chủ đề ("3 states of matter").
            .map((t) => (scrub(t) ?? "").trim().replace(/^(?:[-–•*]\s*|\d+[.)]\s+)/u, "").replace(/^["“”']+|["“”'.]+$/gu, "").trim())
            // Chỗ đã che ("Liên hệ [phone]") không làm nhãn nút được.
            .filter((t) => t.length >= 2 && t.length <= 80 && !MASKED.test(t) && !seen.has(topicKey(t)) && !!seen.add(topicKey(t)))
            .slice(0, 4);
        // Có liệt kê mà không mục nào dùng được: không biết, không phải "tài liệu rỗng".
        return topics.length ? topics : null;
    } catch (e) {
        logger.warn({ err: (e as Error).name }, "source topics failed, 422 sent without topic suggestions");
        return null;
    }
}

/** 422 của sinh bài → thêm `reason`, `suggested_types`, `suggested_topics` và câu báo rõ theo lý do (cùng mã `code`, thêm trường không phá hợp đồng). */
async function explainFailure(e: unknown, input: ActivityGenerateRequestT, usage: { promptTokens: number; completionTokens: number }, signal?: AbortSignal): Promise<unknown> {
    if (!(e instanceof AiActionError) || e.status !== 422) return e;
    const base = (e.body as { error?: ApiError } | null)?.error;
    if (!base) return e;
    // Tài liệu trống = chưa có tài liệu (như cả file này); có chữ mà chỉ là dòng giấy tờ cá nhân (bỏ trước khi tới model) thì lỗi ở tài liệu.
    const usable = !!scrubSource(input.source?.text)?.trim();
    let reason: FailReason = base.code === SOURCE_UNSUITABLE.code ? "UNSUITABLE"
        : base.code !== SOURCE_NO_CONTENT.code ? "TYPE_FAILED"
        : !input.source?.text?.trim() ? "TOPIC_UNCLEAR"
        : usable && input.topic?.trim() ? "TOPIC_NOT_IN_SOURCE"
        : "SOURCE_EMPTY";
    let topics: string[] = [];
    if (reason === "TOPIC_NOT_IN_SOURCE") {
        const found = await sourceTopics(input, usage, signal);
        // Model đọc cả tài liệu mà không thấy chủ đề nào dạy được: lỗi ở tài liệu, không ở chủ đề.
        if (found && !found.length) reason = "SOURCE_EMPTY";
        // Chủ đề vừa hỏng không được quay lại làm gợi ý.
        const failed = topicKey(scrub(input.topic) ?? "");
        topics = (found ?? []).filter((t) => topicKey(t) !== failed);
    }
    const types = reason === "TYPE_FAILED" ? suggestTypes(input) : [];
    const vi = input.instruction_language.toLowerCase().startsWith("vi");
    const joinOr = (items: string[], or: string) => items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} ${or} ${items.at(-1)}`;
    const typeNames = joinOr(types.map((t) => TYPE_NAMES[t]?.[vi ? 0 : 1] ?? t), vi ? "hoặc" : "or");
    const message = {
        TOPIC_NOT_IN_SOURCE: vi
            ? `Tài liệu không nói về chủ đề này nên AI không soạn được bài (đổi dạng bài cũng không giúp được). Hãy chọn chủ đề có trong tài liệu${topics.length ? ` (ví dụ: ${topics.join("; ")})` : ""}, hoặc bỏ tài liệu để AI soạn theo chủ đề.`
            : `The source does not cover this topic, so the AI could not write the exercise (another exercise type will not help). Pick a topic the source covers${topics.length ? ` (for example: ${topics.join("; ")})` : ""}, or remove the source so the AI writes from the topic alone.`,
        SOURCE_EMPTY: vi
            ? "Tài liệu không có nội dung dạy được (chỉ có số trang, ký hiệu hoặc chữ lỗi). Hãy dán thêm chữ, dùng tài liệu khác hoặc ghi chủ đề cần soạn."
            : "The source has nothing that can be taught (only page numbers, symbols or broken text). Paste more text, use another source or write the topic you want.",
        TOPIC_UNCLEAR: vi
            ? "AI chưa hiểu cần soạn bài về gì. Hãy ghi chủ đề hoặc lời dặn cụ thể hơn, hoặc gửi kèm tài liệu."
            : "The AI could not tell what the exercise should be about. Write a clearer topic or instructions, or attach a source.",
        TYPE_FAILED: vi
            ? `AI đã soạn lại nhưng bài dạng này vẫn chưa qua kiểm tra tự động. Hãy đổi sang dạng ${typeNames || "khác"}, hoặc thử lại.`
            : `The AI tried again but this exercise type still failed the automatic checks. Switch to ${typeNames || "another type"}, or try again.`,
        UNSUITABLE: vi ? SOURCE_UNSUITABLE.message : "The source or request has content that is not suitable for learners (for example gambling, violence or adult content). Please choose another source.",
    }[reason];
    const error = { code: base.code, message, reason, suggested_types: types, suggested_topics: topics };
    return Object.assign(new AiActionError(422, { error }, e.message), { usage });
}

const EXAM_TYPES: readonly string[] = ["MCQ", "FILL_BLANK", "NUMERIC", "MATCH", "ORDER", "PASSAGE", "LISTENING", "WRITING"];
/**
 * G1: dạng đề viết AI tự soạn được kèm `aiGuide`, giá trị = số từ đề phải nói với học sinh (null: đề TOEIC thư không có số từ).
 * Dạng có hình (Movers, Flyers, A2 Key PICTURE_STORY, IELTS Academic Task 1, TOEIC câu tả ảnh) cần ảnh thật nên chưa có.
 * Mỗi khoá phải có trong `WRITING_RUBRICS` của writing-grade.ts (test kiểm; không import để khỏi vòng lặp module).
 */
export const WRITING_TASKS: Record<string, number | null> = {
    "CAMBRIDGE_A2_KEY/EMAIL": 25,
    "CAMBRIDGE_B1_PRELIMINARY/EMAIL": 100,
    "CAMBRIDGE_B1_PRELIMINARY/ARTICLE": 100,
    "CAMBRIDGE_B1_PRELIMINARY/STORY": 100,
    "IELTS_GENERAL/IELTS_TASK_1": 150,
    "IELTS_ACADEMIC/IELTS_TASK_2": 250,
    "IELTS_GENERAL/IELTS_TASK_2": 250,
    "TOEIC_SW/TOEIC_W_WRITTEN_REQUEST": null,
    "TOEIC_SW/TOEIC_W_OPINION_ESSAY": 300,
};
const writingTaskKey = (g: { rubric: string; task_type: string }) => `${g.rubric}/${g.task_type}`;
/**
 * TALK (nói tự do): dạng đề không cần tranh, kèm câu dẫn tiếng Anh và giây chuẩn bị/nói, cùng số với `PracticeTemplates` của moov-app.
 * DESCRIBE_PICTURE, TELL_STORY, TOEIC_S_DESCRIBE_PICTURE cần ảnh thật và lời tả tranh của giáo viên nên không có.
 * Mỗi khoá phải có trong `SPEAKING_RUBRICS` của speaking-grade.ts (test kiểm; không import để khỏi vòng lặp module).
 */
export const TALK_TASKS: Record<string, { lead: string; prep: number; talk: number }> = {
    ...Object.fromEntries(["CAMBRIDGE_PRE_A1_STARTERS", "CAMBRIDGE_A1_MOVERS"].map((r) => [`${r}/ANSWER_QUESTION`, { lead: "Read the question and say your answer.", prep: 0, talk: 20 }])),
    "CAMBRIDGE_A2_FLYERS/ANSWER_QUESTION": { lead: "Answer the question. Say as much as you can.", prep: 0, talk: 20 },
    "CAMBRIDGE_A2_KEY/ANSWER_QUESTION": { lead: "Answer the question about you in full sentences.", prep: 0, talk: 20 },
    "CAMBRIDGE_B1_PRELIMINARY/ANSWER_QUESTION": { lead: "Answer the question and add a reason or an example.", prep: 0, talk: 30 },
    ...Object.fromEntries(["CAMBRIDGE_PRE_A1_STARTERS", "CAMBRIDGE_A1_MOVERS", "CAMBRIDGE_A2_FLYERS"].map((r) => [`${r}/DISCUSSION`, { lead: "Say what you think and why.", prep: 0, talk: 30 }])),
    "CAMBRIDGE_A2_KEY/DISCUSSION": { lead: "Say what you think about the question below and explain why.", prep: 0, talk: 45 },
    "CAMBRIDGE_B1_PRELIMINARY/DISCUSSION": { lead: "Give your opinion on the question below and explain your reasons.", prep: 0, talk: 45 },
    "IELTS_ACADEMIC/IELTS_PART_1": { lead: "Answer the question about your own life and experience.", prep: 0, talk: 30 },
    "IELTS_ACADEMIC/IELTS_PART_2": { lead: "Talk about the topic on the card. Use the points to help you.", prep: 60, talk: 120 },
    "IELTS_ACADEMIC/IELTS_PART_3": { lead: "Discuss the question below. Give your view and support it with reasons and examples.", prep: 0, talk: 60 },
    "TOEIC_SW/TOEIC_S_RESPOND": { lead: "Answer the question below. Use the whole speaking time.", prep: 3, talk: 15 },
    "TOEIC_SW/TOEIC_S_RESPOND_WITH_INFO": { lead: "Use the information below to answer the question.", prep: 45, talk: 15 },
    "TOEIC_SW/TOEIC_S_OPINION": { lead: "State your opinion on the question below and support it with reasons or examples.", prep: 45, talk: 60 },
};
// "p" theo sau là số chỉ là phút khi dính liền ("1p30"): "ielts 6.5 p2" là phần 2. "the 80s" là thập niên. "1 phut 5 cau hoi": 5 là số câu, không phải giây.
const TALK_COUNTED = "(?:cau|y|hs|hoc|ban|em|cap|nhom|nguoi|lan|tu|doan|bai|part|phan|questions?|sentences?|words?|students?)\\b";
const TALK_TOKENS = new RegExp(
    `(?<![\\d.,])(?<!\\bthe )(\\d+(?:[.,]\\d+)?)\\s*(phut|min(?:ute)?s?|(?<=\\d)p|p(?!\\s*\\d)|giay|sec(?:ond)?s?|s)(?![a-z])(?:\\s*(?:va\\s|and\\s)?\\s*(\\d+)\\s*(?:giay|sec(?:ond)?s?|s)(?![a-z])|\\s*(\\d+)(?![a-z\\d]|\\s*(?:phut|min|p\\b|${TALK_COUNTED}))|\\s*(ruoi))?` +
        "|\\b(chuan bi|(?<!\\bnoi (?:ve |len )?)suy nghi|prep(?:are|aration)?|think)\\b|\\b(?:noi|tra loi|speak|talk|answer)\\b", "g");
/**
 * Giờ giáo viên gõ cho bài nói ("noi 1p30s, chuan bi 30 giay"). Đọc bằng code: để model đọc thì 2/6 lượt bỏ qua (đo thật 27/12).
 * Mỗi giờ đi với một chữ "chuẩn bị" hay "nói" chưa có giờ: chữ gần nhất đứng trước ("noi 1 phut chuan bi 30s"), không có thì chữ đứng sau ("30s chuan bi 1 phut noi"). Không có chữ nào thì là giờ nói.
 */
export function talkTimes(instructions: string | null | undefined): { prep?: number; talk?: number } {
    const text = plain(teacherInstructions(instructions)).replace(/\b[ap]\.\s?m\b\.?/g, " ");
    const tokens = [...text.matchAll(TALK_TOKENS)].map((m) => {
        const minutes = /^[pm]/.test(m[2] ?? "");
        const seconds = m[1] ? Math.round(Number(m[1].replace(",", ".")) * (minutes ? 60 : 1)) + (minutes ? (m[5] ? 30 : Number(m[3] ?? m[4] ?? 0)) : 0) : null;
        return { seconds, kind: m[6] ? ("prep" as const) : ("talk" as const), from: m.index, to: m.index + m[0].length, used: false };
    });
    const out: { prep?: number; talk?: number } = {};
    tokens.forEach((t, i) => {
        if (t.seconds === null) return;
        const free = (list: typeof tokens) => list.find((x) => x.seconds === null && !x.used);
        const word = free(tokens.slice(0, i).reverse()) ?? free(tokens.slice(i + 1));
        // Quá 3 phút mà không đứng cạnh chữ "nói": giờ của chủ đề ("noi ve viec tap the duc 30 phut moi ngay", "tiet hoc 45 phut").
        const gap = word ? text.slice(Math.min(word.to, t.to), Math.max(word.from, t.from)).trim() : "xa xa xa xa";
        if (t.seconds > 180 && gap.split(/\s+/).length > 3) return;
        if (word) word.used = true;
        if (word?.kind === "prep") out.prep ??= Math.min(180, t.seconds);
        else out.talk ??= Math.min(180, Math.max(5, t.seconds));
    });
    return out;
}
/**
 * Dạng đề của bài TALK: `talk_guide`, không có thì tên kỳ thi giáo viên gõ, rồi trình độ, rồi tuổi (form Studio không gửi tuổi: đoán theo "lớp N").
 * "pet", "ket", "b1" chỉ đọc ở `level` hoặc sau "trình độ", "thi": "my pet", "ket ban" là chủ đề.
 */
export function talkTask(input: Pick<ActivityGenerateRequestT, "talk_guide" | "level" | "topic" | "instructions" | "learner_age">): { rubric: string; task_type: string } {
    if (input.talk_guide) return input.talk_guide;
    const instructions = plain(teacherInstructions(input.instructions));
    const topic = plain(input.topic ?? "");
    const typed = `${plain(input.level ?? "")} ${instructions}`;
    const all = `${typed} ${topic}`;
    if (/\bielts\b/.test(all)) return { rubric: "IELTS_ACADEMIC", task_type: `IELTS_PART_${/\b(?:part|phan|p)\s*([123])\b/.exec(all)?.[1] ?? 2}` };
    if (/\btoeic\b/.test(all)) {
        // Đề ETS: câu 5–7 (phần 3) trả lời câu hỏi, câu 8–10 (phần 4) có trang thông tin, câu 11 (phần 5) nêu ý kiến.
        const [, q, part] = /\b(?:cau(?:\s+hoi)?(?:\s+so)?|questions?|q)\s*(\d+)(?!\d|\s*(?:s|giay|p|phut)\b)|\b(?:part|phan)\s*(\d)/.exec(all) ?? [];
        const n = part ? { 3: 5, 4: 8 }[part] ?? 11 : Number(q ?? 11);
        return { rubric: "TOEIC_SW", task_type: n >= 5 && n <= 7 ? "TOEIC_S_RESPOND" : n >= 8 && n <= 10 ? "TOEIC_S_RESPOND_WITH_INFO" : "TOEIC_S_OPINION" };
    }
    const level = `${plain(input.level ?? "")} ${[...instructions.matchAll(/\b(?:trinh do|level|cefr|(?:luyen |de |on )?thi)\s+(?:cambridge\s+)?(a1|a2|b1|b2|ket|pet)\b/g)].map((m) => m[1]).join(" ")}`;
    const grade = /\b(?:lop|grade)\s*(1[0-2]|[1-9])(?!\d)(?!\s*(?:hs|hoc sinh|em|ban)\b)/.exec(typed)?.[1];
    const age = input.learner_age ?? (grade ? Number(grade) + 5 : 13);
    // Trình độ ghi rõ thắng chữ gặp trong chủ đề hay lời dặn: "cho vai cau starter", "designing flyers for a school event".
    const cefr = /\b(?:pet|preliminary|[bc][12])\b/.test(level) ? "CAMBRIDGE_B1_PRELIMINARY" : /\b(?:ket|a2)\b/.test(level) ? (age < 12 || /\bflyers?\b/.test(typed) ? "CAMBRIDGE_A2_FLYERS" : "CAMBRIDGE_A2_KEY") : null;
    const young = (t: string) => (/\bstarters?\b|\bpre[- ]?a1\b/.test(t) ? "CAMBRIDGE_PRE_A1_STARTERS" : /\bmovers?\b/.test(t) ? "CAMBRIDGE_A1_MOVERS" : /\bflyers?\b/.test(t) ? "CAMBRIDGE_A2_FLYERS" : null);
    const exam = young(plain(input.level ?? "")) ?? cefr ?? young(instructions) ?? (/\ba1\b/.test(level) ? "CAMBRIDGE_A1_MOVERS" : null) ?? young(topic)
        ?? (age < 8 ? "CAMBRIDGE_PRE_A1_STARTERS" : age < 10 ? "CAMBRIDGE_A1_MOVERS" : age < 12 ? "CAMBRIDGE_A2_FLYERS" : age < 15 ? "CAMBRIDGE_A2_KEY" : "CAMBRIDGE_B1_PRELIMINARY");
    return { rubric: exam, task_type: /KEY|PRELIMINARY/.test(exam) ? "DISCUSSION" : "ANSWER_QUESTION" };
}
/**
 * "(e.g. …)", ", such as …" trong ý bắt buộc: ví dụ do model tự nghĩ, máy chấm sẽ đòi đúng các ví dụ đó (đo thật 24/12: 6/18 đề, đều là ngoặc
 * hoặc đuôi câu). Chỉ cắt ngoặc không lồng ngoặc, hoặc đuôi ý tới hết ý / tới ", and <động từ>" (yêu cầu thật sau ví dụ giữ lại).
 * shortcut: ví dụ giữa câu có dấu chấm ("such as Mr. Smith, about the trip") hay ngoặc lồng thì để nguyên (máy chấm đòi thêm ví dụ, không vỡ chữ); gặp nhiều thì cho model viết lại.
 */
const EXAMPLE_CLAUSE =
    /\s*\((?:e\.\s?g\.|(?:for (?:example|instance)|such as|like)(?![\p{L}]))[^()]*\)|,?\s+(?:such as|e\.\s?g\.|for (?:example|instance))(?![\p{L}])[^.;()]*?(?=,?\s+and\s+(?:explain|say|give|describe|suggest|tell|ask|state|mention|include|discuss)(?![\p{L}])|\.?\s*$)/giu;
const usedBlocks = (nodes: readonly GridNode[]): string[] => nodes.flatMap((n) => [n.type, ...usedBlocks(n.body ?? []), ...usedBlocks(n.then ?? []), ...usedBlocks(n.else ?? [])]);
/** Cụm tiếng Việt gõ có dấu hoặc bỏ dấu cả chữ; "nêu" khác "nếu", "nhạy" khác "nhảy" (dùng `plain` thì lẫn). */
const viWords = (source: string) => new RegExp(`(?<!\\p{L})(?:${source.replace(/\p{L}+/gu, (w) => (plain(w) === w ? w : `(?:${w}|${plain(w)})`))})(?!\\p{L})`, "iu");
const side = (one: string, other: string, en: string, enOther: string) =>
    viWords(`(?:rẽ|quay|quẹo|xoay)\\s+(?:sang\\s+)?(?:bên\\s+)?(?:${other}\\s*(?:,|/|-|và|hoặc|hay)?\\s*(?:(?:rẽ|quay)\\s+)?)?${one}|turn(?:ing|s)?\\s+(?:${enOther}\\s*(?:and|or|/|-)\\s*)?${en}`);
const GRID_TOPICS: [BlockType, RegExp][] = [
    ["TURN_LEFT", side("trái", "phải", "left", "right")],
    ["TURN_RIGHT", side("phải", "trái", "right", "left")],
    ["REPEAT", viWords("(?:vòng|lệnh|khối|cấu\\s+trúc)\\s+lặp(?!\\s+(?:trinh|rap|phuong))|lặp\\s+(?:lại|\\d+|n|nhiều\\s+lần|với\\s+số\\s+lần)|loops?|repeat(?:s|ing|ed)?")],
    ["JUMP", viWords("nhảy|jump(?:s|ing)?")],
    ["IF_OBSTACLE", viWords("nếu(?!\\s+(?:duoc|cach|ten|ra|len|cac|vi\\s+du|y\\s+nghia|quy\\s+tac|khai\\s+niem|dac\\s+diem|tac\\s+dung))|điều\\s+kiện|rẽ\\s+nhánh|conditions?|conditionals?|(?<!(?:check|see|know|tell|ask|decide)\\s+)if")],
];
/** "chưa học vòng lặp", "không dùng nhảy": không phải bài dạy khối đó; dừng ở "bằng", "mà", "nhờ" ("bớt khối không cần thiết bằng vòng lặp"). "đừng" chỉ nhận có dấu: bỏ dấu thì trùng "dùng". */
const NOT_TAUGHT = new RegExp(`(?:${viWords("không|chưa|no|not|don't|without").source}|(?<!\\p{L})đừng(?!\\p{L}))(?:(?!\\s${viWords("mà|nhờ|bằng|để|thì|nếu|but|with|using").source})[^,.;:\\n]){0,30}`, "giu");
/** Khối mà chủ đề (không đọc lời dặn: "không dùng vòng lặp") của bài CODE_GRID dạy: lời giải phải dùng tới. */
export function gridTopicBlocks(input: Pick<ActivityGenerateRequestT, "topic" | "objective">): BlockType[] {
    const t = `${input.topic ?? ""} . ${input.objective ?? ""}`.normalize("NFC").replace(NOT_TAUGHT, " ");
    return GRID_TOPICS.flatMap(([block, re]) => (re.test(t) ? [block] : []));
}
/** Đề nói vị trí trên/dưới: lật lưới là đề sai. */
const UP_DOWN = /(?<!\p{L})(?:trên(?!\s+(?:bản đồ|lưới|màn hình|đường))|dưới|(?<!cố )lên|xuống|hàng\s+(?:đầu|cuối|thứ|\d)|top|bottom|up|down|above|below|under|(?:first|second|third|last) row|row \d)(?!\p{L})/iu;
/** Đề có nói tới xu (không phải "không cần nhặt xu"); `\b` của JS coi "xuất phát" có chữ "xu". */
const MENTIONS_COINS = /(?<!(?:không|chưa|no|not|without|n't)\s(?![^.\n]{0,20}(?:quên|sót|bỏ|miss|forget|leave))[^.,;\n]{0,20})(?<!\p{L})(?:xu|coins?)(?!\p{L})/iu;
/** Giáo viên hay đề chỉ cho một chiều quay. */
const ONE_TURN_ONLY = /(?<!\p{L})(?:chỉ|chi|only)(?!\p{L}|\s+(?:huy|dẫn|dan|đường|duong)(?!\p{L}))[^.\n]{0,20}(?<!\p{L})(?:rẽ|re|quay|quẹo|queo|turns?)\s+(?:sang\s+|bên\s+|ben\s+)?(?:trái|trai|phải|phai|left|right)(?!\p{L})/iu;
/** Số từ đề đang ghi: "25 words", "**250** words", "about 100 words". */
const STATED_WORDS = /(?<!\d)(\d{2,4})(?!\d)(?=[^\n\d]{0,12}?\bwords?\b)/gi;
/** Số từ giáo viên gõ trong lời dặn: "viet 200 tu", "80 chữ", "150 words"; đề model viết còn in đậm ("**100** từ"). "30 từ vựng", "dựa trên 20 từ" không phải độ dài. */
const TEACHER_WORDS =
    /(?<!(?:dựa|dua) (?:trên|tren|vào|vao) )(?<!\d)(\d+)\**\s*(?:từ|tu|chữ|chu|words?)(?![\p{L}])(?!\s+(?:vựng|vung|mới(?! (?:được|đạt|đủ))|nối(?! tiếp)|cái|(?:đã|da) (?:học|hoc))(?![\p{L}]))/giu;
// Số từ là mức TỐI THIỂU chỉ khi có cụm rõ ràng đứng sát con số; mọi cách nói khác coi là trần như trước 27/12 ("có ít nhất một phép so sánh khoảng 100 từ").
const MIN_BEFORE =
    /(?<![\p{L}\d])(?:ít nhất|it nhat|tối thiểu|toi thieu|at least|minimum|(?:không|khong|ko|k|đừng)(?:\s+(?:được|duoc|dc|viết|viet))*\s+(?:dưới|duoi|(?:ít|it|ngắn|ngan) (?:hơn|hon))|(?:no|not) (?:less|fewer|shorter) than)(?:[\s:*]+(?:là|la|khoảng|khoang|phải|phai|viết|viet|about|around|of))*[\s:*]*$/iu;
// "trên", "hơn", "min" nhiều nghĩa ("gợi ý trên viết 100 từ", "không hơn 100 từ", bạn Min): chỉ nhận khi từ đầu ý tới đó toàn chữ vô hại ("viết đoạn văn trên 100 từ").
const OVER_BEFORE =
    /^\s*(?:(?:em|hãy|hay|phải|phai|yêu cầu|yeu cau|viết|viet|một|mot|đoạn|doan|bài|bai|văn|van|độ dài|do dai|nhiều|nhieu|dài|dai|write|an?|paragraph|essay|of)[\s:]+)*(?:trên|tren|hơn|hon|more than|over|min)[\s:*]*$/iu;
const PENALTY_AFTER = /^\s*(?:(?:thì|thi|sẽ|se|là|la)\s+)*(?:bị|bi|trừ|tru|không|khong)(?!\p{L})/iu;
const MIN_AFTER = /^\**\s*(?:trở lên|tro len|or more|(?:minimum|at least)(?!\s*[\p{L}\d]))/iu;
const LENGTH_BEFORE =
    /(?<!\p{L})(?:tối đa|toi da|không quá|khong qua|dưới|duoi|giới hạn|gioi han|viết|viet|up to|max(?:imum)?|no more than|at most|under|write)(?:\s+(?:khoảng|khoang|about))?[\s:*]*$/iu;
/** Độ dài nêu sau thay được độ dài nêu trước: hết khoảng ("80 từ đến 100 từ") hoặc nói về cả bài. */
const WHOLE_BEFORE = /^\s*(?:-|–|đến|den|tới|toi|to)\s*$|(?<!\p{L})(?:cả bài|ca bai|tổng|tong)(?!\p{L})/iu;
type Lengths = { min: number; max: number; whole: number };
// "mỗi đoạn ít nhất 50 từ", "mở bài ít nhất 30 từ", "đọc đoạn văn ít nhất 200 từ": mức của một phần hay của bài đọc, không phải của cả bài viết.
const PART_BEFORE = /(?<!\p{L})(?:(?:mỗi|moi|từng|tung|each|every|per)\s+(?:đoạn|doan|phần|phan|ý|câu|cau|paragraph|part|section|sentence)|(?:mở|mo|thân|than|kết|ket)\s+(?:bài|bai)|(?:dùng|dung|use|using|đọc|doc|read)(?!\p{L})(?!.*(?<!\p{L})(?:viết|viet|write)))(?!\p{L})/iu;
const PART_AFTER = /^\**\s*(?:(?:cho|trong|ở|for|in)\s+)?(?:mỗi|moi|từng|tung|each|every|per)\s+(?:đoạn|doan|phần|phan|ý|câu|cau|paragraph|part|section|sentence)(?!\p{L})/iu;
/** Độ dài nêu trong câu: `min` = mức tối thiểu lớn nhất, `max` = độ dài đầu tiên không phải tối thiểu (tối đa, khoảng, đúng; số sau thường là của phần nhỏ hay bài đọc), `whole` = mức tối thiểu của cả bài; 0 = không nêu. Dưới 20 chỉ tính khi ghi rõ là độ dài ("viết 15 từ", "khoảng 15 từ"): "dùng 5 từ trong bài" thì không (prod 27/12 ra trần 5 từ). */
function statedLengths(raw: string): Lengths {
    const text = raw.normalize("NFC");
    const out = { min: 0, max: 0, whole: 0 };
    let from = 0;
    for (const m of text.matchAll(TEACHER_WORDS)) {
        const before = text.slice(from, m.index).split(/[.,;\n]/).at(-1)!;
        from = m.index + m[0].length;
        const n = Number(m[1]);
        if (n < 20 && !LENGTH_BEFORE.test(before) && !(n >= 10 && /^[\s~]*(?:(?:khoảng|khoang|tầm|tam)\s+)?$/iu.test(before))) continue;
        const after = text.slice(from);
        if (MIN_BEFORE.test(before) || (OVER_BEFORE.test(before) && !PENALTY_AFTER.test(after)) || MIN_AFTER.test(after)) {
            out.min = Math.max(out.min, n);
            if (!PART_BEFORE.test(before) && !PART_AFTER.test(after)) out.whole = Math.max(out.whole, n);
        }
        else if (!out.max || WHOLE_BEFORE.test(before)) out.max = n;
    }
    return out;
}
// Dặn bài văn ba phần; "không cần mở bài, kết bài", "cho sẵn mở bài" thì không tính.
const THREE_PARTS =
    /(?<!(?:không|khong|ko|chưa|chua|khỏi|khoi|bỏ|bo|cho sẵn|cho san)\s+(?:(?:cần|can|phải|phai|viết|viet|có|co|làm|lam|đủ|du|phần|phan|yêu cầu|yeu cau)\s+){0,3})(?:mở|mo) (?:bài|bai)(?![\p{L}]).*(?:kết|ket) (?:bài|bai|luận|luan)(?![\p{L}])/isu;
/** Bỏ dòng chú thích của `starterCode` chép sẵn một câu lệnh của lời giải mà code cho sẵn chưa có ("# Gợi ý: arr.sort()", prod 27/12). */
export function hideSolution(starter: string, solution: string): string {
    const bare = (s: string) => s.replace(/\s+/g, "");
    const lines = starter.split("\n");
    const isComment = (l: string) => /^\s*(?:#|\/\/)/.test(l);
    const given = bare(lines.filter((l) => !isComment(l)).join("\n"));
    const secret = [...solution.split("\n"), ...(solution.match(/[\w.]+\([^()\n]*\)/g) ?? [])].map(bare)
        .filter((s) => s.length >= 6 && !given.includes(s) && !/^(?:return|break|continue|finally)[;:]?$/.test(s) && !/^(?:#|\/\/)|^(?:input|print|readline|console\.log|int|str|Number|String)\(/.test(s));
    return lines.filter((l) => {
        const text = isComment(l) ? bare(l) : "";
        return !text || !secret.some((s) => text.includes(s));
    }).join("\n");
}
// Số khối giáo viên (hoặc đề model viết) đặt ra: "tối đa 3 khối", "3 câu lệnh", "3-block", "Số khối tối đa: 3" (nhãn Studio), "max blocks: 3" (review 25/12).
// (?<!\d) và mỗi \s* thứ hai nằm trong nhóm tuỳ chọn: chuỗi dài toàn số và dấu cách không làm regex chạy hàng giây.
const BLOCK_LIMIT = /(?<!\d)\d+\s*(?:-\s*)?(?:(?:câu|cau)\s+)?(?:khối|khoi|lệnh|lenh|blocks?|commands?|instructions?)(?![\p{L}])|(?:khối|khoi|blocks?)\s*(?:tối đa|toi da|max(?:imum)?|limit)\s*(?:(?:là|la|[:=])\s*)?\d|max(?:imum)?\s*blocks?\s*(?:(?:là|la|[:=])\s*)?\d/iu;
/** Số khối tối đa giáo viên cho: "tối đa 5 khối", "không quá 5 câu lệnh", "at most 5 blocks", "Số khối tối đa: 5"; "ít nhất 5 khối" thì không. */
const TEACHER_MAX_BLOCKS = /(?:tối đa|toi da|không quá|khong qua|at most|up to|no more than|max(?:imum)?)(?:\s+(?:là|la|of))?\s*(\d{1,2})\s*(?:(?:câu|cau)\s+)?(?:khối|khoi|lệnh|lenh|blocks?|commands?)(?![\p{L}])|(?:khối|khoi|blocks?)\s*(?:tối đa|toi da|max(?:imum)?|limit)\s*(?:(?:là|la|[:=])\s*)?(\d{1,2})(?!\d)/iu;
/** Đề nêu hai phe ("…, while others think …"): chỉ hợp với câu hỏi "discuss both views". */
const TWO_VIEWS = /\b(?:while|whereas|but)\s+others\b|\bothers\s+(?:think|believe|argue|feel|say|claim|disagree)\b|\bother people\s+(?:think|believe|argue|feel|say)\b/i;
const BOTH_VIEWS = /\bboth\s+(?:(?:of\s+)?these\s+|the\s+)?(?:views|opinions|sides)\b/i;
/** Câu nêu độ dài theo khuôn từng đề; model quên thì server thêm (đo thật 24/12: làm lại vẫn quên). */
const lengthLine = (rubric: string, words: number) =>
    rubric === "CAMBRIDGE_A2_KEY" ? `Write ${words} words or more.` : rubric === "CAMBRIDGE_B1_PRELIMINARY" ? `Write about ${words} words.` : `Write at least ${words} words.`;
// Thư TOEIC (đề thật ETS): chỉ dẫn chỉ ghi loại + số việc ("ask TWO questions"), không ghi hỏi gì. Model tự viết thì liệt kê việc cụ thể (prod 25/12: 4/4; dặn prompt + lỗi mềm
// làm lại vẫn 3–8/16), có đề bảo trả lời người thứ ba → server chọn tổ hợp việc theo đề (cùng đề thì cùng tổ hợp ở mọi lượt), model chỉ viết thư, server dựng chỉ dẫn (`toeicRequestTask`).
export const TOEIC_REPLY_TASKS = [
    ["ask TWO questions", "make ONE suggestion"],
    ["ask TWO questions", "give ONE piece of information"],
    ["give TWO pieces of information", "ask ONE question"],
    ["make TWO suggestions", "ask ONE question"],
    ["give ONE piece of information", "make ONE request", "ask ONE question"],
] as const;
// Việc giáo viên dặn: "hỏi 2 câu và đưa 1 gợi ý". "2 yêu cầu" không đọc (thường chỉ số việc của đề).
const TOEIC_ASKED: [RegExp, (n: string, s: string) => string][] = [
    [/(?<!\p{L})(?:hỏi|hoi|ask) ([1-3]|one|two|three|một|mot|hai|ba) (?:câu|cau)(?!\p{L})|(?<!(?:trả lời|tra loi|answer|part)\s*)(?<![\p{L}\d])([1-3]|one|two|three|một|mot|hai|ba) (?:câu hỏi|cau hoi|questions?)(?!\p{L})/iu, (n, s) => `ask ${n} question${s}`],
    [/(?<![\p{L}\d])([1-3]|one|two|three|một|mot|hai|ba) (?:gợi ý|goi y|đề xuất|de xuat|suggestions?)(?!\p{L})/iu, (n, s) => `make ${n} suggestion${s}`],
    [/(?<![\p{L}\d])(?<!(?:ask for|hỏi|hoi)(?: thêm| them)? )([1-3]|one|two|three|một|mot|hai|ba) (?:thông tin|thong tin|pieces? of information)(?!\p{L})/iu, (n, s) => `give ${n} piece${s} of information`],
];
export const toeicReplyTasks = (input: ActivityGenerateRequestT): readonly string[] => {
    const asked = TOEIC_ASKED.flatMap(([re, task]) => {
        const n = re.exec(teacherInstructions(input.instructions))?.slice(1).find(Boolean)?.toLowerCase();
        return !n ? [] : ["1", "one", "một", "mot"].includes(n) ? [task("ONE", "")] : [task(["2", "two", "hai"].includes(n) ? "TWO" : "THREE", "s")];
    });
    // Dặn một việc thì ghép với tổ hợp có việc đó.
    const sets = asked.length > 1 ? [asked] : TOEIC_REPLY_TASKS.filter((tasks) => asked.every((task) => (tasks as readonly string[]).includes(task)));
    return sets[createHash("sha256").update(JSON.stringify([input.topic, input.objective, input.instructions])).digest()[0]! % sets.length] ?? asked;
};
const toeicRequestTask = (email: Record<string, string>, name: string, points: readonly string[]) => {
    const tasks = points.length > 1 ? `${points.slice(0, -1).join(", ")} and ${points.at(-1)}` : points[0];
    return `Directions: Read the e-mail below.\n\n**From:** ${email.from}\n**To:** ${email.to}\n**Subject:** ${email.subject}\n\n${email.body}\n\nDirections: Respond to the e-mail as if you are ${name}. In your e-mail, ${tasks}.\n\nYou have 10 minutes to read and answer the e-mail.`;
};
/** IELTS Task 2: server chọn kiểu câu hỏi (model tự chọn thì 7/8 đề "agree or disagree", có đề nêu hai quan điểm mà vẫn hỏi agree). */
export const IELTS_QUESTIONS = ["agree or disagree", "discuss both views and give your own opinion", "advantages and disadvantages", "causes and solutions"] as const;
// Kiểu câu hỏi giáo viên dặn: tên dạng trong lời dặn, kiểu gửi model, chữ đề phải có. Chỉ nhận tên dạng đầy đủ: giáo viên hay dán cả đề vào chủ đề, chữ lẻ ("both parents", "traffic problems") không phải tên dạng.
const IELTS_ASKED: [RegExp, string, RegExp][] = [
    [/\bagree[\s/&-]+(?:(?:or|and)\s+)?disagree|to what extent do you/iu, IELTS_QUESTIONS[0], /agree|do you think/i],
    [/\bboth\s+(?:of\s+)?(?:these\s+|the\s+)?(?:views|sides|opinions|perspectives)\b|\bdiscussion essay\b|(?:dạng|dang|đề|de) discuss(?:ion)?\b|(?<!\p{L})(?:hai|2) (?:quan điểm|quan diem|ý kiến|y kien|luồng|luong|phía|phia|phe|chiều|chieu)(?!\p{L})/iu, IELTS_QUESTIONS[1], /\b(?:both|two)\s+(?:of\s+)?(?:these\s+|the\s+)?(?:views|sides|opinions|perspectives|points of view)\b/i],
    [/advantage|outweigh|\bpros\b|(?<!\p{L})(?:(?:ưu|uu)(?: điểm| diem)?[\s,/-]+(?:(?:và|va) )?(?:nhược|nhuoc|khuyết|khuyet)|lợi(?: ích)?[\s,/-]+(?:và )?(?:tác )?hại|loi ich[\s,/-]+(?:va )?tac hai)(?!\p{L})/iu, IELTS_QUESTIONS[2], /advantage|benefit|drawback|outweigh|\bpros\b/i],
    [/\bcauses? (?:of|and)\b|\bproblems?(?: and |[\s/&-]+)solutions?\b|(?<!\p{L})(?:nguyên nhân|nguyen nhan|giải pháp|giai phap)(?!\p{L})/iu, IELTS_QUESTIONS[3], /\b(?:caused?|causes|reasons?(?! for your)|why|factors|solutions?|solved?|measures|address(?:ed)?|tackled?|can be done)\b/i],
    [/(?<!(?:task|part)[\s-]*)(?<![\p{L}\d])(?:(?:two|double|2)[\s-]?(?:part|(?:direct )?questions?)|(?:hai|2) (?:câu hỏi|cau hoi))(?!\p{L})/iu, "two direct questions about one situation (two-part question)", /\?[^?]+\?/],
    [/\bopinion essay\b|(?:dạng|dang) (?:opinion|đồng ý|dong y)(?!\p{L})/iu, IELTS_QUESTIONS[0], /agree|do you think/i],
];
// "không ra dạng agree or disagree nữa": không phải dạng giáo viên muốn. Chữ gõ không dấu "dung dang" thường là "dùng dạng".
const REFUSED = /(?<!\p{L})(?:không|khong|ko|đừng|dung (?:ra|cho|lam|viet)|tránh|tranh(?! luan)|trừ|not|don['’]?t|avoid|except)(?!\p{L})[^.,;:\n]*$/iu;
/** Lời dặn (rồi tới chủ đề) nêu dạng nào thì dùng dạng đó, không rõ thì bốc ngẫu nhiên: bốc cả khi giáo viên đã dặn thì 6/14 đề ra sai dạng dù prompt bảo ưu tiên lời dặn (prod 27/12). */
const askedIeltsQuestion = (input: Pick<ActivityGenerateRequestT, "instructions" | "topic">) =>
    [teacherInstructions(input.instructions), (input.topic ?? "").normalize("NFC")]
        .map((s) => IELTS_ASKED.find(([re]) => { const m = re.exec(s); return m && !REFUSED.test(s.slice(0, m.index)); }))
        .find(Boolean);
/** Luật input không diễn được bằng schema. Chặn trước khi gọi LLM để khỏi tốn tiền. */
export function validateActivityInput(input: ActivityGenerateRequestT): ApiError | null {
    if (!(SUPPORTED_TYPES as readonly string[]).includes(input.requested_type)) {
        return { code: "ACTIVITY_TYPE_NOT_SUPPORTED", message: `Chưa hỗ trợ loại ${input.requested_type}. Hiện có: ${SUPPORTED_TYPES.join(", ")}.` };
    }
    if (input.lesson_kind === "STANDARD" && input.section != null) {
        return { code: "INVALID_REQUEST", message: "section phải là null khi lesson_kind là STANDARD." };
    }
    const guide = input.writing_guide;
    if (guide) {
        if (input.requested_type !== "WRITING") return { code: "INVALID_REQUEST", message: "writing_guide chỉ dùng với requested_type WRITING." };
        if (!Object.hasOwn(WRITING_TASKS, writingTaskKey(guide))) {
            return {
                code: "INVALID_REQUEST",
                message: `AI chưa soạn được dạng đề ${writingTaskKey(guide).slice(0, 100)}. Soạn được: ${Object.keys(WRITING_TASKS).join(", ")}. Dạng đề có hình cần ảnh thật: giáo viên tự chọn ảnh và tả tranh.`,
            };
        }
        if (!/^en(?![a-z])/i.test(input.content_language)) return { code: "INVALID_REQUEST", message: "writing_guide là đề thi tiếng Anh: content_language phải là en." };
    }
    const talk = input.talk_guide;
    if (talk && input.requested_type !== "TALK") return { code: "INVALID_REQUEST", message: "talk_guide chỉ dùng với requested_type TALK." };
    if (talk && !Object.hasOwn(TALK_TASKS, writingTaskKey(talk))) {
        return {
            code: "INVALID_REQUEST",
            message: `AI chưa soạn được dạng đề nói ${writingTaskKey(talk).slice(0, 100)}. Soạn được: ${Object.keys(TALK_TASKS).join(", ")}. Dạng đề có tranh cần ảnh thật: giáo viên tự chọn ảnh và tả tranh.`,
        };
    }
    if (input.requested_type === "TALK" && !/^en(?![a-z])/i.test(input.content_language)) {
        return { code: "INVALID_REQUEST", message: "Bài nói tự do (TALK) là đề nói tiếng Anh, máy chấm nói chỉ chấm tiếng Anh: content_language phải là en." };
    }
    // Đề thi chỉ gồm các loại moov-app cho vào đề (`allowedFor`, BE 12/12 mục 7): bài lập trình, dự án khối, thẻ, trang lý thuyết, hội thoại,
    // đọc to chỉ ở bài học STANDARD.
    if (input.lesson_kind === "EXAM" && !EXAM_TYPES.includes(input.requested_type)) {
        return { code: "ACTIVITY_TYPE_NOT_SUPPORTED", message: `${input.requested_type} chỉ dùng trong bài học STANDARD. Đề thi (EXAM) gồm: ${EXAM_TYPES.join(", ")}.` };
    }
    if (![input.topic, input.instructions, input.source?.text].some((s) => s?.trim())) {
        return { code: "INVALID_REQUEST", message: "Cần ít nhất một trong topic, instructions hoặc source.text." };
    }
    return null;
}

/**
 * Văn bản GV dán vào có thể chứa SĐT/email (bất biến PII, plan §5.4). Cùng cách che với report-draft.
 * `maskPii` (chat nhiều nước) bắt nhầm cả dãy số của bài học: "Đếm cách 5: 0 5 10 15 20 25" trùng dạng SĐT VN, "98 765 432" trùng dạng
 * SĐT Singapore → model mất số cần dạy. Các luồng Moov App dùng `scrub` (soạn bài, dàn bài, gợi ý, Buddy, tra từ, dịch bài tập…) giữ lại số đó;
 * chat, `texts/translate`, `content/translate` và sinh cả khoá vẫn gọi `maskPii` thường.
 */
export function scrub(s: string | null | undefined): string | null {
    if (!s) return s ?? null;
    return maskPii(s, new Map(), { keepPhone: lessonNumber }).masked.replace(/<(PHONE|EMAIL)_\d+>/g, (_m, k: string) => (k === "PHONE" ? "[phone]" : "[email]"));
}

/**
 * Số của bài học mà `maskPii` tưởng là SĐT: dãy có nhóm ngắn hơn 3 chữ số sau nhóm đầu ("0 5 10 15", "54 63 72 81 90"), hoặc số chia nhóm
 * nghìn ("98 765 432") mà không phải SĐT VN đủ số. Vẫn che: SĐT viết liền, nhóm đầu "0x…" (đầu số trong nước: "0909.68.68.68", "09 12 34 56 78";
 * nhánh ID/MY của regex còn nuốt cả số đứng sau như "0812-3456-7890\n1"), có "+" hay ngoặc.
 * shortcut: số bài học viết liền 8 chữ số ("98765432") hay các số 4 chữ số đứng cạnh nhau ("6000 7000 8000") vẫn bị che (trùng hẳn dạng SĐT
 * Singapore); SĐT dạng hiếm "84 91 234 56 78", "91 23 45 67" lọt qua; dãy đếm dính sát SĐT ("6 7 8 9 0912 345 678") lọt
 * vài số cuối. Gặp thật thì thêm luật theo dạng đó.
 */
function lessonNumber(value: string): boolean {
    if (/[+()]/.test(value)) return false;
    const [first = "", ...rest] = value.trim().split(/[\s.-]+/);
    if (!rest.length || (first.length > 1 && first.startsWith("0"))) return false;
    if (rest.some((g) => g.length < 3)) return true;
    return first.length <= 3 && rest.every((g) => g.length === 3) && !VN_PHONE_DIGITS.test(first + rest.join(""));
}

// Dòng giấy tờ cá nhân trong CV, đơn từ, hoá đơn: nhãn + giá trị. Test file lạ 2026-11-30: CV người thật → bài hỏi địa chỉ nhà,
// ngày sinh; che bằng "[personal]" thì model lại hỏi đúng chỗ bị che → bỏ hẳn cả nhãn lẫn giá trị.
const PERSONAL_FIELD =
    /(?<![\p{L}])(home address|address|địa chỉ|date of birth|dob|ngày sinh|id card|id number|cccd|cmnd|passport|hộ chiếu|bank account|account number|số tài khoản|stk|phone|tel|điện thoại|sđt|e-?mail)\s*[:：]\s*[^\n.;|]+[.;]?/giu;
/** Tài liệu nguồn: như scrub, rồi bỏ các dòng giấy tờ cá nhân. Không dùng cho bản dịch (phải giữ nguyên chữ). */
export function scrubSource(s: string | null | undefined): string | null {
    return scrub(s)?.replace(PERSONAL_FIELD, "") ?? null;
}

/** Tên ngôn ngữ tiếng Anh từ mã ISO ("en" → "English") để nhắc model ở câu lệnh cuối. */
export const languageName = (code: string) => {
    // Tên hiển thị của "zh" chỉ là "Chinese": model có lúc viết phồn thể.
    if (code.toLowerCase() === "zh") return "Simplified Chinese";
    try {
        return new Intl.DisplayNames(["en"], { type: "language" }).of(code) ?? code;
    } catch {
        return code;
    }
};

// Prompt = phần chung + mục "## <TYPE>" của đúng loại được yêu cầu: model chỉ thấy khuôn 1 loại, khỏi lẫn trường giữa 11 loại.
const [PROMPT_COMMON = "", ...PROMPT_SECTIONS] = ACTIVITY_GENERATE_PROMPT.split(/^(?=## [A-Z_]+$)/m);
export const TYPE_PROMPTS = new Map(PROMPT_SECTIONS.map((s) => [s.slice(3, s.indexOf("\n")).trim(), s.trim()]));

/** Cả bài (kể cả tiêu đề, lời giải, lời dặn) viết theo ngôn ngữ của khoá (`content_language`), nhắc ở câu lệnh cuối vì model hay quên luật nằm giữa prompt dài. */
function languageLine(type: string, content: string): string {
    if (type === "CONTENT") return `the title, the explanations, the words and examples being learned all in ${content}`;
    if (type === "SPEAKING") return `the sentences, the title and the instruction all in ${content}`;
    if (type === "TALK") return `the question and the title in ${content}`;
    if (type === "WRITING" || type === "CODE_GRID") return `the task and the title in ${content}`;
    if (type === "FLASHCARD") return `the title, both sides of every card and the examples in ${content} (the back explains the front in simple ${content} words, never a translation into another language)`;
    if (type === "MATCH") return `the title, both sides of every pair and the explanation in ${content} (never a translation into another language)`;
    if (type === "LISTENING") return `the title, the script, the questions and the explanation in ${content}`;
    return `the title, the explanation and what the learner reads and answers in ${content}`;
}

// Chữ hay gặp ở tiểu học mang dấu hỏi / dấu ngã: model ít khi tự nghĩ ra (đo 09/12: bài "phân biệt dấu hỏi, dấu ngã" ra "Mẹ đi chợ", ô "ra").
// Chỉ danh từ, động từ, tính từ cụ thể: hư từ ("mỗi", "bảo", "hãy") thì model nhét gượng ("Mỗi đều có một màu sắc riêng").
const TONE_WORDS: Record<string, string[]> = {
    "\u0309": "nghỉ kể thổi hỏi nhỏ ngủ mở sửa rửa cửa cỏ chổi củ ổi tủ bảng thỏ hổ giỏi hiểu chảy quả thả mỏi biển".split(" "),
    "\u0303": "vẽ nghĩ ngã sữa gỗ mũ cũ giữ dễ rõ ngõ bão mũi vững chữ ngỗng võng muỗi nhãn lưỡi đũa bãi".split(" "),
};
/** Bắt đầu ở vị trí ngẫu nhiên để các bài trong một job không cùng chọn mấy chữ đầu. */
const rotated = <T>(words: readonly T[]): T[] => {
    const k = Math.floor(Math.random() * words.length);
    return [...words.slice(k), ...words.slice(0, k)];
};
/**
 * Lời dặn cắt thành từng vế, bỏ dấu. Mỗi mẫu dưới đây phải khớp CẢ vế: "không cho sẵn khung từ", "kết hợp từ vựng", "từ trái nghĩa với từ cho sẵn" không khớp thì
 * chạy như khi không dặn. Tìm cụm ở giữa câu rồi loại trừ từng cách nói phủ định thì sửa 2 vòng vẫn lọt (review 27/12, 28/12).
 * Đổi "dùng" trước khi bỏ dấu vì "đừng" cũng thành "dung"; vế mở đầu bằng "dung" thì không khớp.
 */
const requestClauses = (instructions: string | null | undefined): string[] =>
    plain(teacherInstructions(instructions).normalize("NFC").replace(/(?<!\p{L})dùng(?!\p{L})/giu, "use"))
        .split(/[.,;:!\n()+]|\s-\s(?!sai|false)|\sva\s(?=\d)/u).map((x) => x.replace(/\s+/g, " ").trim()).filter(Boolean);
// Từ đệm phải không ghép được từ hai từ đệm khác ("cau hoi" bên cạnh "cau", "hoi"): lặp lại vài chục lần là regex treo cả server (review 28/12).
const ASKED_BOX = /^(?:(?:hay|nho|phai|can|please|tu|\d+ (?:o|cho) trong|bai|co|cho|them|kem|voi|use|su dung|with|add|include|give|provide|a|the|dien|chon|choose|complete the sentences with|fill in the (?:blanks|gaps) with|(?:choose|pick|select) the (?:correct |right )?words?) )*(?:khung tu|hop tu|word ?(?:bank|box)|(?:cac )?tu (?:cho|co|goi y) (?:san|truoc)|(?:cho |co )?(?:san|truoc) (?:(?:\d+|cac|mot so) )?(?:khung |hop )?tu|(?:cac )?tu (?:thich hop )?trong (?:khung|hop)|words? (?:in|from) (?:the|a) box|from (?:the|a) box)(?: (?:trong (?:khung|hop)(?: tu)?|de (?:hoc sinh |hs )?(?:chon|dien)(?: (?:tu|vao (?:cho|o) trong))?|o (?:dau|cuoi|tren|duoi)(?: bai)?|nhe|goi y|cho san|sau|cho (?:hoc sinh|hs)(?: chon)?|dien vao cho trong))*$/u;
// Bài chia động từ, tìm từ trái nghĩa, dịch (dặn trong lời giáo viên, hoặc từ gốc trong ngoặc cạnh ô): ô không phải từ cho sẵn, in ra khung là in luôn đáp án (review 27/12).
const CHANGES_FORM = /(?<!\p{L})(?:chia|dang (?:dung|cua|tu|dong tu|khac|v|ing)|(?:dung|doi|bien) dang|(?:dung|cac) thi|hien tai|tuong lai|tu goc|ngoac|nguyen mau|qua khu|so nhieu|trai nghia|dong nghia|tieng viet|dich|sap xep|xao|opposites?|synonyms?|antonyms?|translate|unscramble|rearrange|forms?|tense|past|plural|brackets?|base verbs?)(?!\p{L})/u;
// Chỉ xét ở vế khác vế dặn khung ("cho sẵn từ, đổi sang danh từ", "cho sẵn từ, thêm s/es"): "thêm khung từ" vẫn là dặn khung. Nhận nhầm thì chỉ không thêm khung.
const OTHER_CHANGE = /(?<!\p{L})(?:doi|chuyen|bien|them|danh tu|tinh tu|trang tu|dong tu|hoan thanh|tiep dien|so sanh|bi dong|rut gon|nghia|nguoc|change|turn|add)(?!\p{L})/u;
const OWN_BOX = /^[^{}\n]*(?:word ?(?:bank|box)|(?<!\p{L})box|từ cho sẵn|khung từ)[^{}\n]*[/|,][^{}\n]*$/imu;
/** Giáo viên dặn cho sẵn khung từ mà model quên (prod 27/12: 6/8 bài): thêm khung sau mọi bước kiểm (các bước đó còn bỏ câu, điền sẵn ô). Bài luyện dấu, âm đầu, vần, điền chữ còn thiếu thì thôi: khung in sẵn đúng cái em phải chọn. */
export function askedWordBox(c: C, input: ActivityGenerateRequestT): C {
    const asked = requestClauses(input.instructions);
    const text = String(c.text);
    if (!asked.some((x) => ASKED_BOX.test(x)) || asked.some((x) => CHANGES_FORM.test(x) || (!ASKED_BOX.test(x) && OTHER_CHANGE.test(x))) || wordFormLesson(input) || gapLesson(input) || proofreads(input) || letterLesson(input) || /\}\}\s*\(/.test(text) || OWN_BOX.test(text) || practisedTones(input).length || lessonRhymes(input).length) return c;
    const flat = (t: string) => ` ${t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
    const shown = (where: string) => (c.blanks as { answers: string[] }[]).every((b) => flat(where).includes(flat(b.answers[0]!)));
    const typed = teacherInstructions(input.instructions);
    // "từ cho sẵn: go, play" mà đáp án là "goes", "plays": khung in đáp án là in luôn dạng đã chia (chạy thật 28/12).
    if (shown(text) || (/(?:sẵn|san|trước|truoc|từ|tu|sau|box|bank)\s*:/iu.test(typed) && !shown(typed))) return c;
    return withWordBox(c, input.content_language) ?? c;
}
/** Kho chữ cho bài điền luyện vần ("Vần ao, au" → { ao: […], au: […] }); điều kiện như `toneWords`. */
function rhymeWords(input: ActivityGenerateRequestT): Record<string, string[]> | undefined {
    if (input.requested_type !== "FILL_BLANK" || scrubSource(input.source?.text)?.trim() || practisedTones(input).length) return undefined;
    const banks = lessonRhymes(input).flatMap((r) => (RHYME_WORDS.has(r) ? [[r, rotated(RHYME_WORDS.get(r)!)] as const] : []));
    return banks.length ? Object.fromEntries(banks) : undefined;
}
/** Kho thành ngữ, tục ngữ, từ láy, từ ghép theo chủ đề của bài Tiếng Việt; có tài liệu thì ví dụ lấy từ tài liệu nên không gửi. */
export function wordBank(input: ActivityGenerateRequestT): Record<string, string[] | Record<string, string>> | undefined {
    if (input.content_language !== "vi" || scrubSource(input.source?.text)?.trim()) return undefined;
    // Chỉ đọc chủ đề: mục tiêu là của cả bài học, gửi kèm cả bài đọc; lời dặn có "tu lay vi du" (tự lấy ví dụ), "không dùng thành ngữ" (review 27/12).
    const t = (input.topic?.trim() || input.objective || "").normalize("NFC");
    if (/tieng (?:anh|phap|nhat|trung|han)|english|idiom/.test(plain(`${t} ${input.subject ?? ""}`))) return undefined;
    // Có dấu thì phải đúng dấu: "học sinh tự lấy ví dụ", "hoàn thành ngữ liệu" không phải bài từ láy, thành ngữ.
    const about = (re: string) => new RegExp(`(?<!\\p{L})(?<!(?:hoàn|hoan|hình|hinh) )(?:${re})(?!\\p{L})`, "iu").test(t);
    const idioms = about("(?:thành|thanh|tục|tuc) (?:ngữ|ngu)");
    // Cặp câu → nghĩa, không nối thành một chuỗi: model chép luôn cả nghĩa vào lựa chọn (đo 27/12).
    const say = (list: [string, string][]) => Object.fromEntries(rotated(list));
    // Không xoay thì bài nối nào cũng "lung linh, lao xao, xinh xinh" (đo 27/12: 12/12).
    const turned = (kinds: Record<string, string[]>) => Object.fromEntries(Object.entries(kinds).map(([kind, list]) => [kind, rotated(list)]));
    const bank = {
        // Bài về một loại vẫn cần loại kia: để hỏi phân biệt và để model không gọi nhầm tên.
        ...(idioms ? { "thành ngữ": say(THANH_NGU), "tục ngữ": say(TUC_NGU) } : {}),
        ...(about("(?:từ|tu) (?:láy|lay)") ? turned(TU_LAY) : {}),
        ...(about("(?:từ|tu) (?:láy|lay|ghép|ghep)") ? turned(TU_GHEP) : {}),
    };
    return Object.keys(bank).length ? bank : undefined;
}
const RHYME = String.raw`(?:[aăâeêioôơuưy]{1,3}(?:ch|nh|ng|[cmnpt])|[aăâeêioôơuưy]{2,3})`;
const RHYME_PAIR = new RegExp(String.raw`(?<!\p{L})(?:vần|${RHYME}(?:\s*[/,–-]\s*|\s+(?:(?:hay|hoặc|hoac|và|va)\s+)?)${RHYME})(?!\p{L})`, "u");
/**
 * Âm đầu mà bài được dùng kho cụm từ. Chính chủ đề phải nêu âm (mục tiêu là của cả bài học, gửi kèm cả bài đọc hiểu: ô "gáy", "vàng" bị thay hết), không tài liệu,
 * và bài không luyện thêm dấu hỏi/ngã hay vần (ô luyện dấu, vần bị coi là ô lạc) (review 27/12).
 */
export function bankInitials(input: LessonText & Pick<ActivityGenerateRequestT, "source">): string[] {
    const topic = input.topic?.trim() || input.objective;
    if (scrubSource(input.source?.text)?.trim() || practisedTones(input).length || !vietnameseLesson(input) || RHYME_PAIR.test((topic ?? "").normalize("NFC").toLowerCase())) return [];
    const initials = lessonInitials({ ...input, topic, objective: null, instructions: null });
    return initialPhrases(initials) ? initials : [];
}
/** Kho cụm từ cho bài phân biệt âm đầu (mọi dạng bài): cụm viết đúng → các cách viết sai âm đầu do code đổi (model tự đổi thì ra "sai lúa", "trái chim"). */
function spellingBank(input: ActivityGenerateRequestT): Record<string, Record<string, string[]>> | undefined {
    const bank = initialPhrases(bankInitials(input));
    return bank && Object.fromEntries(Object.entries(bank).map(([x, list]) => [x, Object.fromEntries(rotated(list).map((p) => [p, Object.keys(bank).filter((y) => y !== x).map((y) => misspell(p, x, y))]))]));
}
/**
 * Ô chỉ để trống âm đầu mà cả cụm của kho nằm trong câu ("quả {{1}}oài"): đáp án chắc đúng, không hỏi lại model (model nghi oan "viên {{1}}ẹo" → bỏ câu hoặc 422, đo 27/12).
 * Chỉ tiếng khớp thì chưa đủ: "Mẹ nấu {{1}}ôi" là xôi hay sôi đều được.
 */
export function bankedBlanks(text: string, blanks: readonly { answers: readonly string[] }[], initials: readonly string[]): Set<number> {
    const bank = initialPhrases(initials) ?? {};
    const word = (s: string) => s.normalize("NFC").toLowerCase();
    return new Set(blanks.flatMap((b, i) => {
        const x = word(b.answers[0] ?? "");
        const m = new RegExp(`([^{}]*)\\{\\{${i + 1}\\}\\}(\\p{L}+)([^{}]*)`, "u").exec(text.normalize("NFC"));
        if (!m || !bank[x] || /\p{L}$/u.test(m[1]!)) return [];
        const syllable = x + word(m[2]!);
        // Dấu "\n" đánh chỗ ô: "một {{1}}inh sinh nhật" không phải cụm "sinh nhật".
        const around = ` ${word(m[1]!)}\n${syllable}${word(m[3]!)} `;
        const known = bank[x].some((p) => {
            const parts = word(p).split(" ");
            return parts.some((s, k) => s === syllable && new RegExp(`(?<!\\p{L})${parts.map((t, j) => (j === k ? `\n${t}` : t)).join(" ")}(?!\\p{L})`, "u").test(around));
        });
        return known ? [i + 1] : [];
    }));
}
const RULE_PAIRS = [["c", "k", "i, y, e, ê"], ["g", "gh", "i, e, ê"], ["ng", "ngh", "i, e, ê"]] as const;
/** Luật c/k, g/gh, ng/ngh. Code viết sẵn vì model hay nói ngược ("g đứng trước e, ê, i"; 3/24 lời giải, đo 27/12); các cặp âm khác (s/x, tr/ch…) không có luật. */
export function spellingRule(initials: readonly string[]): string | null {
    const pair = RULE_PAIRS.find((p) => initials.length === 2 && initials.every((x) => p[0] === x || p[1] === x));
    return pair ? `Quy tắc: viết ${pair[1]} trước ${pair[2]}; viết ${pair[0]} trước các chữ còn lại.` : null;
}
const RULE_CLAIM = /(?<!\p{L})(ngh|ng|gh|g|k|c)\s+(?:(?:luôn|thường|được|dùng|đi|đứng|viết)\s+){0,3}trước\s+(?:(?:các|nguyên|âm|chữ|cái|là)\s+){0,4}([aăâeêioôơuưy](?:(?:\s*,\s*(?:và\s+|hay\s+|hoặc\s+)?|\s+(?:và|hay|hoặc)\s+)[aăâeêioôơuưy](?!\p{L}))*)(?!\p{L})/gu;
// "Lỗi hay gặp: viết ng trước e" và "âm c đứng trước i, e, ê thì dùng chữ k" (chữ kia đứng sau trong cùng câu): câu nói về lỗi, về cách đổi chữ, không phải luật ngược.
const NOT_CLAIM = /(?<!\p{L})(?:viết (?:là|bằng|thành)|thành|đổi|thêm|ghép|đọc|sai|nhầm|lỗi|đừng|tránh|không|chưa)(?!\p{L})/u;
const ruleClaims = (text: string) => text.normalize("NFC").toLowerCase().replace(/["'“”‘’*_]/g, "").split(/(?<=[.!?;\n])/).filter((x) => !NOT_CLAIM.test(x)).flatMap((x) =>
    [...x.matchAll(RULE_CLAIM)].filter((m) => {
        const pair = RULE_PAIRS.find((p) => p[0] === m[1] || p[1] === m[1])!;
        const other = pair[0] === m[1] ? pair[1] : pair[0];
        return !new RegExp(String.raw`(?<!\p{L})${other}(?!\p{L})(?!\s+(?:\p{L}+\s+){0,3}trước)`, "u").test(x.slice(m.index + m[0].length));
    }));
/** "Viết ng trước e (nghe)" (đo 27/12: 2/3 lời giải bài g/gh/ng/ngh): câu nêu luật ngược; null khi không có. "g trước i" có thể nói về âm gi. */
export function wrongSpellingRule(text: string): string | null {
    return ruleClaims(text).find(([, x, vowels]) => vowels!.match(/(?<!\p{L})\p{L}(?!\p{L})/gu)!.some((v) => /[ieêy]/.test(v) !== ["k", "gh", "ngh"].includes(x!) && !(x === "g" && v === "i")))?.[0] ?? null;
}
/** Luật của mọi cặp chữ có trong `letters`; null khi có chữ không thuộc cặp nào. */
function spellingRules(letters: readonly string[]): string | null {
    const pairs = RULE_PAIRS.filter((p) => letters.includes(p[0]) || letters.includes(p[1]));
    if (!pairs.length || letters.some((x) => !pairs.some((p) => p[0] === x || p[1] === x))) return null;
    return pairs.map((p, i) => (i ? spellingRule([p[0], p[1]])!.replace("Quy tắc: viết", "Viết") : spellingRule([p[0], p[1]])!)).join(" ");
}
/** Lời giải nêu luật ngược → luật đúng của các chữ nó nhắc. */
export const fixSpellingRule = (explanation: string) => (wrongSpellingRule(explanation) && spellingRules(ruleClaims(explanation).map((m) => m[1]!))) || explanation;
const ruleLetters = (input: ActivityGenerateRequestT) => topicLetters(input.topic?.trim() || (input.objective ?? ""));
const ruleLesson = (input: ActivityGenerateRequestT) => input.content_language === "vi" && vietnameseLesson(input) && !input.source?.text?.trim() && ruleLetters(input).size > 0;
const plainQuestion = (question: string) => question.replaceAll("**", "").normalize("NFC").toLowerCase();
/** Âm đầu đang luyện trong đáp án ("viên kẹo" → k). */
const practised = (input: ActivityGenerateRequestT, key: string) => initialOf(key.split(/\s+/).find((w) => ruleLetters(input).has(initialOf(w))) ?? "");
/** Cặp chữ có luật (ng/ngh…) của đáp án đúng, khi bài nói về nhiều cặp hay một chữ ("Âm ngh", "g, gh, ng, ngh") nên `bankInitials` không nhận. Chỉ khi code biết đáp án viết đúng. */
function rulePair(input: ActivityGenerateRequestT, question: string, options: { text: string; correct: boolean }[]): string[] {
    const key = options.find((o) => o.correct)?.text.normalize("NFC").trim() ?? "";
    if (!ruleLesson(input) || !knownSpelling(key) || !ASKS_RIGHT.test(plainQuestion(question))) return [];
    const x = practised(input, key);
    const pair = RULE_PAIRS.find((p) => p[0] === x || p[1] === x);
    return pair ? [pair[0], pair[1]] : [];
}
/** Tiếng viết sai luật c/k/q, g/gh, ng/ngh: "cính", "gế", "ngỉ", "kà", "qá". "gi" (gì, giếng) là phụ âm khác. */
const breaksRule = (text: string) =>
    (text.normalize("NFD").toLowerCase().replace(/\p{M}/gu, "").match(/\p{L}+/gu) ?? []).some((w) => /^(?:c|ng)[iey]|^g[ey]|^(?:k|gh|ngh)[aou]|^q(?!u)/.test(w));
const ASKS_WRONG = /(?<!\p{L})(?:sai|không|chưa|chẳng|nhầm|lỗi|sửa|hỏng|trừ)(?!\p{L})/u;
// Khớp từ đầu tới cuối câu hỏi: "Bé ___ ngơi. Từ nào viết đúng chính tả?", "Chỉ con vật: từ nào…" còn điều kiện khác nên code không chắc.
const ASKS_WORD = String.raw`^[^\p{L}]*(?:(?:em )?(?:hãy )?(?:chọn|tìm) )?(?:trong (?:các|những) (?:từ|tiếng)(?: (?:sau|dưới))?(?: đây)?,? )?(?:từ|tiếng) (?:nào )?(?:(?:sau|dưới) đây )?(?:được )?`;
const ASKS_RIGHT = new RegExp(String.raw`${ASKS_WORD}viết đúng(?: quy tắc)?(?: chính tả)?(?: theo quy tắc (?:chính tả|đã học))?[^\p{L}]*$`, "u");
const ASKS_INITIAL = new RegExp(String.raw`${ASKS_WORD}(?:viết|có|bắt đầu|mở đầu)(?: bằng| với)? (?:(?:phụ|âm|chữ|đầu) )*["“]?(ngh|gh|ng|g|k|c)["”]?[^\p{L}]*$`, "u");
/** "...éo" chọn c, k hay q: phần sau chỗ trống; null khi không phải câu đó, hay là tên riêng, từ mượn ("Bắc ...ạn", "...on Tum", "...araoke") không theo luật. */
function gapRest(input: ActivityGenerateRequestT, question: string, options: { text: string; correct: boolean }[]): string | null {
    const asked = question.replaceAll("**", "").normalize("NFC");
    const gaps = [...asked.matchAll(/(?<![\p{L},._…])(?:\.{2,}|_+|…)(\p{L}+)(?![-\p{L}])/gu)];
    if (gaps.length !== 1 || options.filter((o) => o.correct).length !== 1 || !options.every((o) => /^[ckq]$/i.test(o.text.trim())) || !ruleLesson(input) || ASKS_WRONG.test(asked.toLowerCase())) return null;
    const { index, 0: gap, 1: rest = "" } = gaps[0]!;
    if (/\p{Lu}\p{L}*\s+["“]?$/u.test(asked.slice(0, index)) || /^\s+\p{Lu}/u.test(asked.slice(index + gap.length)) || !VI_RHYME.test(toneless(rest.toLowerCase()))) return null;
    return rest.toLowerCase();
}
/**
 * Bài c/k/q, g/gh, ng/ngh mà code chắc cả câu thì khỏi hỏi lại model (đo 27/12: 5/26 bài bị nghi mãi → 422). Không chắc thì để nguyên cho lượt kiểm của model:
 * đáp án lạ có thể là chữ viết sai ("cuyển sách", "nghĩ ngơi"), "cu" với "qu" không có luật.
 * - "Từ nào viết đúng chính tả?": đáp án phải là từ code biết; lựa chọn không trái luật ("ki", "nghi ngơi") thay bằng cách viết sai của chính đáp án.
 * - "Từ nào viết bằng âm ngh?": đáp án có âm đó, các lựa chọn khác không có chữ đó ở bất cứ đâu ("học" cũng có chữ c).
 * - "...éo": chọn c, k hay q.
 */
function ruleSpelled(input: ActivityGenerateRequestT, question: string, options: { id?: string; text: string; correct: boolean }[]): boolean {
    const right = options.filter((o) => o.correct);
    const q = plainQuestion(question);
    if (right.length !== 1 || !ruleLesson(input) || ASKS_WRONG.test(q)) return false;
    const key = right[0]!.text.normalize("NFC").trim();
    const rest = gapRest(input, question, options);
    if (rest) return options.every((o) => breaksRule(o.text.trim() + rest) !== o.correct);
    if (breaksRule(key)) return false;
    const letter = ASKS_INITIAL.exec(q)?.[1];
    if (letter) return key.toLowerCase().split(/\s+/).some((w) => initialOf(w) === letter) && options.every((o) => o.correct || !o.text.normalize("NFC").toLowerCase().includes(letter));
    if (!ASKS_RIGHT.test(q) || !knownSpelling(key) || /(?:^|\s)[cq]u/iu.test(unmark(key))) return false;
    const x = practised(input, key);
    const wrong = ({ c: ["k", "q"], k: ["c", "q"], g: ["gh"], gh: ["g"], ng: ["ngh"], ngh: ["ng"] }[x] ?? []).map((y) => misspell(key, x, y));
    const sure = options.filter((o) => !o.correct && breaksRule(o.text));
    const spare = wrong.filter((w) => breaksRule(w) && !sure.some((o) => o.text.toLowerCase() === w.toLowerCase()));
    // Bỏ lựa chọn không chắc mà còn 2 thì em đoán mò cũng trúng: để nguyên cho lượt kiểm của model.
    if (Math.min(options.length, 1 + sure.length + spare.length) < Math.min(options.length, 3)) return false;
    for (const o of options) if (!o.correct && !sure.includes(o) && spare.length) sure.push(Object.assign(o, { text: spare.shift()! }));
    if (!sure.length || (sure.length < options.length - 1 && requestedCount("MCQ", input.instructions))) return false;
    options.splice(0, options.length, ...options.filter((o) => o.correct || sure.includes(o)).map((o, i) => ({ ...o, id: "abcdefgh"[i]! })));
    return true;
}
/**
 * Câu "từ nào viết đúng chính tả?": lựa chọn sai mà kho biết là viết đúng ("kẻ vở", đo 27/12: 1/24 câu có hai đáp án đúng) → đổi thành cách viết sai của chính nó,
 * lời giải viết lại cho khớp; cặp âm có luật thì lời giải nào cũng do code viết. Trả null khi giữ lời giải của model.
 */
export function fixSpellingOptions(question: string, options: { text: string; correct: boolean }[], initials: readonly string[]): string | null {
    const bank = Object.entries(initialPhrases(initials) ?? {});
    const q = question.replace(/[*_]/g, "").normalize("NFC").toLowerCase();
    if (!bank.length || !/viết đúng|đúng chính tả|cách viết nào đúng/u.test(q) || ASKS_WRONG.test(q)) return null;
    const right = options.filter((o) => o.correct);
    const known = (text: string) => bank.find(([, list]) => list.some((p) => p.toLowerCase() === text.normalize("NFC").toLowerCase().trim()))?.[0];
    // Đáp án "nghĩ ngơi" mà có lựa chọn "nghỉ ngơi" đúng trong kho: đáp án bị đánh dấu nhầm, để lượt kiểm của model sửa.
    const tail = (text: string) => text.normalize("NFC").trim().split(/\s+/).map((w) => unmark(w.slice(/^qu/iu.test(w) ? 1 : initialOf(w).length))).join(" ").toLowerCase();
    if (options.some((o) => !o.correct && right.some((r) => tail(r.text) === tail(o.text) && !known(r.text) && known(o.text)))) return null;
    const wrongForms = (text: string, x: string) => initials.filter((y) => y !== x).map((y) => misspell(text.trim(), x, y));
    let changed = false;
    for (const o of options.filter((o) => !o.correct)) {
        const x = known(o.text);
        const next = x && wrongForms(o.text, x).find((w) => !options.some((p) => p.text.toLowerCase() === w.toLowerCase()));
        if (!next) continue;
        o.text = next;
        changed = true;
    }
    const rule = spellingRule(initials);
    return changed || rule ? `Viết đúng: ${right.map((o) => `"${o.text}"`).join(", ")}. ${rule ?? "Các từ còn lại viết sai âm đầu."}` : null;
}
/** Thêm cụm từ của kho, mỗi dòng một ô ("quyển {{4}}ách"), cho đủ `count` ô khi lượt kiểm nghĩa đã bỏ câu; âm nào ít ô hơn thì thêm trước. */
export function refillLetters(c: { text: string; blanks: { answers: string[]; caseSensitive: boolean }[] }, initials: readonly string[], count: number): typeof c {
    const bank = Object.entries(initialPhrases(initials) ?? {}).map(([x, list]) => [x, rotated(list)] as const);
    const out = { ...c, blanks: [...c.blanks] };
    while (out.blanks.length < count) {
        const used = (x: string) => out.blanks.filter((b) => b.answers[0]?.toLowerCase() === x).length;
        const next = [...bank].sort(([a], [b]) => used(a) - used(b)).flatMap(([x, list]) => list.map((p) => ({ x, parts: p.split(" ") })))
            // "giếng" là gi + iêng: để trống "gi" thì còn "ếng", trông lạ với trẻ.
            .map((p) => ({ ...p, at: p.parts.findIndex((s) => s.toLowerCase().startsWith(p.x) && !/^gi[êế]/iu.test(s) && initialOf(s) === p.x) }))
            .find(({ x, parts, at }) => at >= 0 && !out.text.toLowerCase().includes(parts[at]!.slice(x.length).toLowerCase()));
        const line = next?.parts.map((s, i) => (i === next.at ? `{{${out.blanks.length + 1}}}${s.slice(next.x.length)}` : s)).join(" ");
        // 1000: trần `text` của hợp đồng.
        if (!next || !line || out.text.length + line.length >= 1000) break;
        out.text = `${out.text.trim()}\n${line}`.trim();
        out.blanks.push({ answers: [next.parts[next.at]!.slice(0, next.x.length)], caseSensitive: false });
    }
    return out;
}
/** "Bảng nhân 5", "bang nhan 5" → 5; bài gộp nhiều bảng ("bảng nhân 2, 3") → null. */
function timesTable(topic: string): number | null {
    const found = topic.match(/b[ảa]ng\s+nh[âa]n(?!\p{L})/giu) ?? [];
    const alone = /b[ảa]ng\s+nh[âa]n\s+(?:số\s+)?([2-9])(?!\d|\s*(?:[,;&+/.–-]|và|va|với|voi|hay|hoặc|hoac|đến|den|tới|toi)?\s*(?:(?:số|so|bảng|bang)\s+)?\d)/iu.exec(topic);
    return found.length === 1 && alone ? Number(alone[1]) : null;
}

/** Kho chữ cho bài điền luyện dấu hỏi/ngã. */
function toneWords(input: ActivityGenerateRequestT): Record<string, string[]> | undefined {
    // Có tài liệu thì đáp án phải lấy từ tài liệu, không gửi kho chữ.
    if ((input.requested_type !== "FILL_BLANK" && input.requested_type !== "CONTENT") || input.content_language !== "vi" || scrubSource(input.source?.text)?.trim()) return undefined;
    // Bài lý thuyết chỉ xét chủ đề, và phải nêu đúng hai dấu hỏi, ngã: "Tập đọc: Cây bàng" dặn "viết đúng dấu hỏi, dấu ngã", "Bài 6: O o, dấu hỏi",
    // "Khi nào dùng dấu hỏi?" là bài khác (review 27/12).
    const theory = input.requested_type === "CONTENT";
    const marks = practisedTones(theory ? { topic: input.topic?.trim() || input.objective } : input);
    if (theory && (marks.length !== 2 || !marks.every((m) => m in TONE_WORDS))) return undefined;
    const banks = Object.entries(TONE_WORDS).filter(([mark]) => marks.includes(mark));
    if (!banks.length) return undefined;
    return Object.fromEntries(banks.map(([mark, words]) => [mark === "\u0309" ? "dấu hỏi" : "dấu ngã", rotated(words)]));
}

// Dòng lời băng nghe kiểu đề Cambridge: nhãn người nói ở đầu dòng ("Fch No, a lizard.", "M: What's your name?"); chữ cái sau nhãn nên "F = ma" không tính.
const SCRIPT_LINE = /^[ \t]*(?:M|F|Mch|Fch|Mad|Fad|R):?[ \t]+\p{L}/gmu;
// M/F/R một chữ còn là tên điểm, đại lượng ("M là trung điểm AB", "R: điện trở"): phải có nhãn trẻ em/người lớn của Cambridge hoặc dòng "PAUSE".
const SCRIPT_MARK = /^[ \t]*(?:Mch|Fch|Mad|Fad):?[ \t]+\p{L}|^[ \t]*PAUSE\b/mu;
/** Nguồn có lời băng nghe (≥ 6 dòng, ≥ 2 nhãn): luật trong system chỉ ăn một phần (đề Starters 25/12: 14/15 → 9/15 câu hỏi
 *  về băng không kèm lời thoại) nên nhắc thêm ở lượt user, như câu nhắc ngôn ngữ của chấm viết. */
export function listeningScriptRule(source: string | null | undefined): string | null {
    const text = source ?? "";
    const labels = [...text.matchAll(SCRIPT_LINE)].map((m) => /[A-Za-z]+/.exec(m[0])![0]);
    if (labels.length < 6 || new Set(labels).size < 2 || !SCRIPT_MARK.test(text)) return null;
    return 'source_text contains a listening script (lines starting with "M", "F", "Fch", "Mch", "R"…) and may contain the test\'s own questions and answer key. The learner never hears the audio or sees the key: if the activity asks about what someone in the script says, has, likes or does (a name, number, colour, animal…), put the script lines with the answer inside the question or text (say "Read": there is no audio), each line starting with a name or role the learner understands ("Kim:", "Mum:", "Boy:", "Man:"), never a script label ("Fch", "Mch", "M", "F", "R"); otherwise practise the words and sentence patterns used there.';
}

// Lời dặn của đề thi/sách có tranh ("Look and read", "Listen and colour", "Quan sát tranh"): tranh vẽ vector (đề Cambridge) không thành ảnh tài liệu.
const PICTURE_TASK = /\b(?:look\s+at\s+the\s+(?:picture|pictures|photo|photos)|look\s+and\s+(?:read|write|tick|answer)|listen\s+and\s+(?:look|draw|colour|color|tick)|draw\s+lines|colour\s+the|color\s+the)\b|(?<!\p{L})(?:quan sát|nhìn)\s+(?:vào\s+)?(?:các\s+)?(?:bức\s+)?(?:tranh|hình)(?=\s*(?:[.,!?:;]|$)|\s+\d|\s+(?:vẽ|bên|dưới|trên|này|sau|em|có|ta|thấy|và|rồi|trả|kể|nói|viết|điền|chọn)(?!\p{L}))/gimu;
/** Nguồn nhắc ≥ 2 lần việc nhìn tranh: luật "tranh đã mất" trong system không giữ được (đề Starters 25/12: "Look at the man in the living room.
 *  Does he have black hair and glasses?", "The cat is sleeping under an {{1}}" lấy từ phiếu đáp án) nên nhắc ở lượt user. Có ảnh tài liệu thì chỉ
 *  ảnh được liệt kê còn (đề Cambridge ?images=1 chỉ ra ảnh raster trang 23–24; một ảnh bìa không được tắt câu nhắc). */
export function lostPicturesRule(source: string | null | undefined, hasImages: boolean): string | null {
    if (((source ?? "").normalize("NFC").match(PICTURE_TASK)?.length ?? 0) < 2) return null;
    const lost = hasImages ? "only the pictures listed in available_images survive, the others were lost when the file became text" : "they were lost when the file became text";
    return `source_text comes from pages with pictures the learner cannot see (${lost}). Never ask what a lost picture shows (who is doing what, where something is, its colour, yes/no about the picture) and never use answer-key lines about a picture as facts; use only facts the words of the source state, or practise the words and sentence patterns.`;
}

// Dạng không có chỗ cho bài đọc nên hay hỏi về truyện học sinh không thấy. DIALOGUE không kiểm: lựa chọn khác không ăn nhập nên em vẫn chọn đúng (đo 26/12: báo 3 bài, nhầm cả 3).
const STORY_FIX: Record<string, string> = {
    MCQ: "put the two to five lines of the story or dialogue that give the answer at the start of the question, then ask about them; or ask about a word or a grammar point with a sentence that needs no story",
    FILL_BLANK: "blank only words that the sentence itself, grammar or everyday knowledge decides, and write the facts of the story (who, where, what they did) as plain text",
    MATCH: "match four to six useful words with their meanings, or halves of sentences that fit only one way, never people with facts about them and never yes/no questions with replies that fit several of them",
    ORDER: "put the words of one sentence in order, or steps whose order everybody knows, never the events of a story; for a daily routine write a clock time in every item, each later than the one before",
};
/** Môn ngôn ngữ có tài liệu: học sinh không thấy truyện/hội thoại trong đó. Môn khác không áp dụng: hỏi kiến thức vừa dạy trong bài là đúng (bài lập trình: báo nhầm 20/132). */
export const needsStoryCheck = (input: Pick<ActivityGenerateRequestT, "subject" | "requested_type" | "source">) =>
    input.requested_type in STORY_FIX && !!input.source?.text?.trim() && subjectKind(input.subject) === "language";

/** Lời dặn đã bỏ phần job nối thêm: tên bài trước ("Thơ lục bát") không biến bài "Từ láy" thành bài luật thơ. */
const lessonPoemRules = (input: { topic?: string | null; objective?: string | null; instructions?: string | null; learner_age?: number | null }) =>
    poemRules(input.learner_age, input.topic, input.objective, teacherInstructions(input.instructions));

/**
 * Bài điền tiếng Anh luyện dạng của từ (thì, từ loại, so sánh, câu điều kiện). Giáo viên chỉ gõ "present simple" thì model không ghi từ gốc: "Right now, she
 * {{2}} a new song." điền "is singing", "is learning" đều đúng mà máy chỉ nhận "is playing" (đo 27/12: 14/36 bài; có dặn "chia động từ trong ngoặc" thì không).
 */
const WORD_FORM = new RegExp(`\\b(?:${[
    "(?:present|past|future) (?:simple|continuous|progressive|perfect|tense)|(?:simple|continuous|perfect) (?:present|past|future)|tenses|verb tense|be going to|irregular verbs?|past participles?|gerunds?|infinitives?|v-?ing|to-?v|verb to be|subject[- ]verb agreement",
    "word ?-?forms?|word ?-?formation|verb ?-?forms?|parts? of speech|suffix(?:es)?|prefix(?:es)?|adverbs of manner|plurals?|comparatives?|superlatives?|comparisons?|conditionals?|wish (?:sentences?|clauses?|structures?)|if only",
    "passive (?:voice|sentences?|forms?|structures?)|reported speech",
].join("|")})\\b|^(?:be )?(?:going to|used to|passive)$`);
const VI_FORMS = "(?:hiện tại|quá khứ|tương lai) (?:đơn|tiếp diễn|hoàn thành|gần)|thì (?:hiện tại|quá khứ|tương lai)|các thì(?: (?:trong|của|cơ bản|tiếng)|$)|chia (?:thì|động từ)|động từ bất quy tắc|từ loại|cấu tạo từ|tiền tố|hậu tố|dạng (?:đúng )?của (?:động )?từ|dạng từ(?! học| lớp)|(?:danh từ )?số nhiều|trạng từ chỉ cách thức|so sánh (?:hơn|nhất|bằng)|câu điều kiện|(?:câu|mệnh đề|cấu trúc) wish|câu (?:điều )?ước|(?:câu|thể) bị động|(?:câu|lời nói) (?:tường thuật|gián tiếp)";
// Chữ có dấu thì dò có dấu: bỏ dấu thì "đang từ lớp 6", "các thí sinh", "đang tự học" trùng "dạng từ", "các thì" (review 27/12).
const VI_FORM = new RegExp(`(?<!\\p{L})(?:${VI_FORMS})(?!\\p{L})`, "u");
const VI_FORM_PLAIN = new RegExp(`\\b(?:${plain(VI_FORMS)})(?!\\w)`);
/** Chủ đề luyện từ không đổi dạng, chỉ nhắc tên thì ("since and for with the present perfect"): ghi từ gốc thì thành bài chia động từ (đo 27/12: "{{1}} (be)" → "am never"). */
const FIXED_WORD = /\b(?:adverbs? of (?:frequency|time|place|degree)|since|already|yet|prepositions?|gioi tu|linking|conjunctions?|lien tu|relative pronouns?|dai tu quan he)\b/;
const wordFormLesson = (input: ActivityGenerateRequestT) => input.requested_type === "FILL_BLANK" && /\b(?:english|tieng anh|anh van|anh ngu)\b/.test(plain(input.subject ?? "")) && !FIXED_WORD.test(plain(input.topic ?? ""))
    && [input.topic, input.objective, teacherInstructions(input.instructions)].some((x) => {
        const text = (x ?? "").normalize("NFC").trim().toLowerCase();
        return WORD_FORM.test(plain(text)) || (plain(text) === text ? VI_FORM_PLAIN : VI_FORM).test(text);
    });

const articleLesson = (input: ActivityGenerateRequestT) => input.requested_type === "FILL_BLANK" && input.content_language === "en" && subjectKind(input.subject) === "language" && ARTICLES.test(plain(`${input.topic?.trim() || (input.objective ?? "")} ${teacherInstructions(input.instructions)}`));
/** Bài điền tiếng Anh "điền chữ cái còn thiếu": server in từ khuyết chữ sau mỗi ô (letter-gaps.ts). */
const gapLesson = (input: ActivityGenerateRequestT) => input.requested_type === "FILL_BLANK" && input.content_language === "en" && subjectKind(input.subject) === "language" && letterGapLesson(input, teacherInstructions(input.instructions));
/** Bài điền tiếng Anh "sửa chữ viết hoa, dấu câu": mỗi dòng một câu sai, ô đứng sau câu (proofreading.ts). */
const proofreads = (input: ActivityGenerateRequestT) => input.requested_type === "FILL_BLANK" && input.content_language === "en" && subjectKind(input.subject) === "language" && proofLesson(input.topic?.trim() || (input.objective ?? ""), teacherInstructions(input.instructions));

/** Bài về vận tốc, chuyển động hỏi "bao nhiêu giờ", đáp số 1,5 giờ là đúng: không dặn. */
const MOTION = /vận tốc|quãng đường|chuyển động|tốc độ|vật l[íý]|\b(?:van toc|quang duong|chuyen dong|vat l[iy]|speed|velocity|distance|motion|physics|projectile|acceleration)\b/iu;
/** Ô đáp số không ghi được "9 giờ 55 phút": model làm tròn hay bắt đếm phút từ nửa đêm (đo 27/12: 6/20 bài; có câu này 1/60). */
const clockAnswerNote = (input: ActivityGenerateRequestT): string =>
    input.requested_type === "NUMERIC" && /đồng hồ|(?<!\p{L})giờ(?!\p{L})|thời gian|\b(?:dong ho|gio|thoi gian|clock|time|hours?)\b/iu.test(`${input.topic ?? ""} ${input.objective ?? ""}`.normalize("NFC"))
        && !MOTION.test(`${input.subject ?? ""} ${input.topic ?? ""} ${input.objective ?? ""}`.normalize("NFC"))
        ? `The learner types one number, and a time such as 9:55 is two. ${input.content_language === "vi" ? 'Ask "mấy giờ" only when the answer is a whole hour. For any other time, give the right hour in the question and ask only for the minutes (0 to 59), with unit "phút": "Phim kết thúc lúc 9 giờ bao nhiêu phút?" (answer 55).' : 'Ask "what time" only when the answer is a whole hour. For any other time, give the right hour in the question and ask only for the minutes (0 to 59), with unit "minutes": "The film ends at 9 o\'clock and how many minutes?" (answer 55).'} Asking how many minutes something lasts is fine too. Never ask how many minutes before an hour something starts or ends, for minutes counted from midnight, a decimal hour such as 9.5, or a time written as one number.\n`
        : "";
export function buildActivityMessages(input: ActivityGenerateRequestT, alreadyWritten: string[] = []): LlmMessage[] {
    const labels = mediaLabels(input.available_media, input.source?.text);
    // writing_guide chỉ có dạng đề không hình; máy chấm chỉ đọc chữ của đề.
    const talk = input.requested_type === "TALK" ? talkTask(input) : null;
    const images = input.writing_guide ? null : imagesForModel(input.requested_type, labels);
    const data = {
        requested_type: input.requested_type,
        lesson_kind: input.lesson_kind,
        subject: input.subject,
        level: input.level,
        learner_age: input.learner_age,
        instruction_language: input.instruction_language,
        content_language: input.content_language,
        topic: scrub(input.topic),
        objective: scrub(input.objective),
        instructions: scrub(input.instructions),
        source_text: sourceWithImages(scrubSource(input.source?.text), images ? labels : []),
        // Mô tả do model vision đọc file giáo viên: có thể dính SĐT/email trên ảnh chụp (bất biến PII).
        available_images: images?.data.map((d) => ({ ...d, shows: scrubSource(d.shows) })),
        already_written: alreadyWritten.length ? alreadyWritten : undefined,
        difficulty: input.difficulty ?? undefined,
        avoid: input.avoid?.length ? input.avoid.map((q) => scrub(q)) : undefined,
        tone_words: toneWords(input),
        rhyme_words: rhymeWords(input),
        word_bank: wordBank(input),
        spelling_bank: spellingBank(input),
        writing_guide: input.writing_guide
            ? {
                  exam: input.writing_guide.rubric,
                  task_type: input.writing_guide.task_type,
                  length_words: WRITING_TASKS[writingTaskKey(input.writing_guide)],
                  question: input.writing_guide.task_type === "IELTS_TASK_2" ? (askedIeltsQuestion(input)?.[1] ?? IELTS_QUESTIONS[Math.floor(Math.random() * IELTS_QUESTIONS.length)]) : undefined,
                  reply_tasks: input.writing_guide.task_type === "TOEIC_W_WRITTEN_REQUEST" ? toeicReplyTasks(input) : undefined,
              }
            : undefined,
        talk_guide: talk ? { exam: talk.rubric, task_type: talk.task_type, talk_seconds: talkTimes(input.instructions).talk ?? TALK_TASKS[writingTaskKey(talk)]!.talk } : undefined,
    };
    const languages = languageLine(input.requested_type, languageName(input.content_language));
    // Bài nghe: học sinh nghe chính lời băng, câu nhắc "chép lời thoại vào câu hỏi, nói Read" làm hỏng bài (review 26/12).
    const script = input.requested_type === "LISTENING" ? null : listeningScriptRule(data.source_text) ?? (needsStoryCheck(input)
        ? `The learner has not read source_text and will not see it. Never ask what the people of a story or dialogue in it did, said, have, like or are called unless the activity itself shows those lines: ${STORY_FIX[input.requested_type]}. When the topic is about the story itself, practise its words and sentence patterns.`
        : null);
    // Nhắc ở lượt user: để trong system thì model vẫn viết 1–2 câu, chừa ô ở chữ không mang vần (đo 26/12). Vần ít chữ thì chọn ít, không ép đủ 4.
    const bankWords = Object.values(data.rhyme_words ?? {}).flat().length;
    const rhymes = bankWords
        ? `This lesson practises the rhymes ${lessonRhymes(input).map((r) => `"${r}"`).join(", ")}. Unless the teacher's instructions ask for other words, another number or another form, choose ${Math.min(4, bankWords)} different words from rhyme_words, covering as many of the rhymes as possible, then write one short, natural sentence for each word in which only that word fits, and blank exactly that word. Write no sentence without a blank.`
        : null;
    const poem = lessonPoemRules(input);
    // Model hay bịa câu thơ làm ví dụ ("Trăng sáng ngồi bên hiên") rồi phân tích vần sai.
    const verse = poem && `${poem}\nEverything this activity says about rhyme, tone, lines or syllables must agree with these rules. Show a pattern by line numbers ("dòng 1 vần với dòng 4") or letters (a b b a). Quote no line of verse except the ones above, in source_text or in the teacher's instructions, and make none up unless the teacher asks for verse.`;
    const idioms = !!data.word_bank?.["thành ngữ"];
    const bank = data.word_bank
        ? `word_bank holds correct examples, sorted by kind (${Object.keys(data.word_bank).map((k) => `"${k}"`).join(", ")}). Take the examples and the options of this activity from it, preferring those that fit the topic, copied exactly, and call each one by the kind it is listed under: a "tục ngữ" is a whole sentence and is never called "thành ngữ". Do not write one from memory.${input.requested_type === "ORDER" && idioms ? " The items to put in order are the words or parts of one phrase of word_bank." : ""}${
              // Vế phải của MATCH không được trùng: hai từ cùng loại "từ láy âm đầu" thì cả bài hỏng (1/4 lượt, đo 27/12).
              input.requested_type !== "MATCH" || idioms ? "" : data.word_bank["từ láy âm đầu"] ? " When you pair words with their kind, take exactly one word of each kind; for more pairs, pair words with their short meanings instead." : " Pair each word with its short meaning, not with its kind."
          } Never mention word_bank.`
        : null;
    const letters = Object.keys(data.spelling_bank ?? {}).map((x) => `"${x}"`).join(", ");
    const spelling = letters
        ? `This lesson practises telling ${letters} apart at the start of a word, and nothing else (no tone marks, no other letters). spelling_bank holds, for each letter, correctly spelled phrases and their misspellings. Take every word you test from it and keep it inside its phrase. ${
              input.requested_type === "FILL_BLANK"
                  ? `Unless the teacher's instructions ask for another number or another form, choose 4 different phrases covering all of ${letters}, put each in one short, natural sentence of its own, and blank only the practised letter of the phrase: "Bé đọc quyển {{1}}ách.", answer "s".`
                  : input.requested_type === "ORDER"
                    ? "The items to put in order are the words of one short, natural sentence that contains a phrase for each letter; no word appears twice."
                    : input.requested_type === "MATCH"
                      ? "Pair each phrase with its short meaning."
                      : input.requested_type === "CONTENT"
                        ? soundFacts(bankInitials(input))
                        : "A misspelled option is one of the misspellings listed there, copied exactly; a correct option is one of the phrases."
          }${spellingRule(bankInitials(input)) ? " The rule: k is written before i, y, e, ê; gh and ngh before i, e, ê; c, g and ng before every other letter. State no other rule." : ""} Invent no word. Never mention spelling_bank.`
        : null;
    // Bài lý thuyết dấu hỏi/ngã: model tả ngược giọng, nói dấu hỏi "thường ở cuối câu hỏi", bịa chữ "cõ" (đo 27/12).
    const tones = input.requested_type === "CONTENT" && data.tone_words ? `${TONE_FACTS} Take every example word from tone_words. Never mention tone_words.` : null;
    // Bảng nhân: thẻ hay viết 1 × 5, 2 × 5… và ví dụ sai ("Bốn ngày có tất cả 24 giờ", "xe đạp 5 chỗ ngồi" — đo 27/12).
    const table = input.content_language === "vi" ? timesTable((input.topic ?? "").normalize("NFC")) : null;
    const times = table
        ? `The multiplication table of ${table} is ${table} × 1, ${table} × 2, ${table} × 3 … ${table} × 10: ${table} always comes first, and ${table} × 3 is ${table} + ${table} + ${table} ("${table} được lấy 3 lần").${
              input.requested_type === "FLASHCARD" || input.requested_type === "CONTENT"
                  ? ` A real-life example says how many groups there are, that each group has ${table}, and the total, with things that are put in groups ("Có 3 túi kẹo, mỗi túi ${table} cái, tất cả có ${table * 3} cái kẹo"), and its calculation writes ${table} first, then the number of groups; never with body parts, wheels, hours, days or other things whose number is fixed.`
                  : ""
          }`
        : null;
    // "hội thoại 10 câu, 4 câu hỏi": model lẫn hai số, viết 10 câu hỏi (27/12, 1/3 lượt).
    const questions = input.requested_type === "LISTENING" ? requestedCount("LISTENING", input.instructions) : null;
    const counts = questions && `Write exactly ${questions} ${questions === 1 ? "question" : "questions"}. The number of script lines, minutes or speakers is a different number.`;
    const trueFalse = (input.requested_type === "PASSAGE" || input.requested_type === "LISTENING") && trueFalseOnly(input.instructions) && "When you write true/false statements, use only TRUE and FALSE as TFNG answers, never NOT_GIVEN.";
    // Dặn 250 từ thì model viết 196–214, dặn 300 thì 191–234 (đo 28/12): chia sẵn thành đoạn cho dễ đủ.
    const size = passageWords(input);
    const parts = size && Math.max(1, Math.round(size.aim / 60));
    const each = size && parts && Math.round((size.aim * 1.04) / parts);
    const length = size && parts && each && `The teacher set the length: the whole passage has ${size.min} to ${size.max} words${input.content_language.startsWith("vi") ? " (every syllable between two spaces is one word)" : ""}. Write ${parts === 1 ? "one paragraph" : `all ${parts} paragraphs`} of about ${each} words${parts === 1 ? "" : " each"}, about ${Math.max(3, Math.round(each / 10.5))} sentences per paragraph.`;
    // Chủ đề "lost bag": đề kể bạn mất cặp rồi bắt em tả cái cặp, nói nó ở đâu (prod 28/12: 2/2).
    const email = input.writing_guide && writingTaskKey(input.writing_guide) === "CAMBRIDGE_A2_KEY/EMAIL" && "The learner can only write about what the learner knows: the learner's own things, plans, feelings and opinions, or questions to the friend. When the topic is something that goes wrong (something lost, broken or late, being ill), it happened to the learner, and the friend asks about it or can help, unless the topic or the teacher says it happened to the friend. Never ask the learner to tell the friend facts about the friend's own things or life.";
    const copied = sentenceSource(input) && "The teacher wants sentences that are already in source_text: copy each one word for word (part of a longer sentence is fine when it is a complete sentence by itself), choosing ones of at most 200 characters, with no symbols or links, that suit the learner. The only change allowed: write numbers as words.";
    const gaps = gapLesson(input) ? LETTER_GAP_RULE : proofreads(input) ? PROOF_RULE : null;
    const forms = !gaps && wordFormLesson(input)
        ? 'This lesson drills the form of a word, and several words would fit a bare gap. Right after every gap that takes a changed form of a word, write the base word in brackets, for example "She {{1}} (go) to school by bus." (answer "goes"), "My house is {{2}} (big) than yours.", "Her {{3}} (decide) surprised us." Never join the base word to the gap ("decide{{3}}"). No brackets after a gap for a word that never changes form ("since", "already", "than", "who", "often"), or when the learner rewrites a sentence that is printed in full just above the gap.'
        : null;
    // Có tài liệu thì theo tài liệu; bài đã có kho âm đầu thì lời dặn của kho nêu luật rồi.
    const facts = spelling || data.source_text?.trim() || !vietnameseLesson(input) || input.content_language !== "vi" ? null : topicFacts(input.topic?.trim() || (input.objective ?? ""));
    // "Match people with hobbies": model cho cả 4–5 người cùng nói, giọng đọc chỉ có hai (prod 27/12: 3/5 lượt 422).
    const cast = input.requested_type === "LISTENING" ? "Only one or two people speak in the script (with two: one female voice, one male voice). When the task is about more people, such as matching people with hobbies, these speakers talk about the others by name; the others never speak." : null;
    const notes = [script, cast, lostPicturesRule(data.source_text, !!images), rhymes, verse, bank, spelling, tones, times, forms, gaps, facts, counts, trueFalse, length, email, copied].filter(Boolean).join("\n");
    return [
        { role: "system", content: `${PROMPT_COMMON.trim()}\n\n${TYPE_PROMPTS.get(input.requested_type) ?? ""}${blockNamesPrompt(input.requested_type, input.content_language)}` },
        {
            role: "user",
            content: `<data type="activity_input">${JSON.stringify(data).replace(/</g, "\\u003c")}</data>\n${images ? `${images.rule}\n` : ""}${notes ? `${notes}\n` : ""}${clockAnswerNote(input)}Write one ${input.requested_type} activity: ${languages}. ${topicReadNote(input.topic, "write the activity")}Return only the JSON object.`,
        },
    ];
}

// ---- Kiểm tra output model, dựng content đúng hợp đồng (trang 4–6, 10) ----

const MASKED = /\[(phone|email|personal)\]/i;

export function obj(v: unknown, field: string): Record<string, unknown> {
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${field} must be an object`);
    return v as Record<string, unknown>;
}

export function str(v: unknown, field: string, max: number): string {
    if (typeof v !== "string" || !v.trim()) throw new Error(`${field} must be a non-empty string`);
    const s = v.trim();
    if (s.length > max) throw new Error(`${field} exceeds ${max} characters`);
    if (MASKED.test(s)) throw new Error(`${field} copies a removed contact placeholder`);
    return s;
}

function list(v: unknown, field: string, min: number, max: number): unknown[] {
    if (!Array.isArray(v) || v.length < min || v.length > max) throw new Error(`${field} must have ${min}-${max} entries`);
    return v;
}

// NFKC như moov-app (ActivityCodec): "x²" và "x2", chữ full-width là trùng.
const choiceKey = (s: string, caseSensitive = false) => (caseSensitive ? s : s.toLowerCase()).normalize("NFKC").replace(/\s+/g, " ");
/**
 * Lựa chọn của MCQ, PASSAGE, LISTENING: từ 27/12 app phân biệt chữ hoa ("AABB"/"AaBb", "CO"/"Co", "hà nội"/"Hà Nội" là các lựa chọn khác nhau; DIALOGUE thì không).
 * Chỉ khác chữ hoa đầu ("Yellow"/"yellow") thì với học sinh vẫn là một, trừ kiểu gen, giao tử, phép lai, đơn vị ("Aabb"/"aabb", "Ab"/"ab", "Mg"/"mg") và câu hỏi về viết hoa.
 */
const optionKey = (s: string, question: string, symbols: boolean) =>
    choiceKey(s, !/^\p{Lu}[^\p{Lu}]*$/u.test(s) || s.split(/[^\p{L}]+/u).every((t) => /^(?:([a-z])\1)*$/i.test(t) || (symbols && /^[a-z]{1,2}$/i.test(t))) || /viết hoa|chữ hoa|viết đúng|chính tả|capital|spell|(?:written|write) correctly|correctly written/iu.test(question));
/**
 * Mặc định không phân biệt hoa/thường ("Yellow"/"yellow" là cùng một lựa chọn với người học).
 * ORDER thì phân biệt: xếp câu "The cat … the sofa" cần cả "The" lẫn "the" (eval live 2026-11-23).
 */
export function unique(values: string[], field: string, caseSensitive = false, key?: (v: string) => string): void {
    const message = repeats(values, field, caseSensitive, key);
    if (message) throw new Error(message);
}

/** Lỗi "không được trùng" nêu giá trị trùng (cắt 80 ký tự) cho lượt làm lại; null khi không trùng.
 *  Chỉ báo "must not repeat" thì model trả lại y nguyên ba phép trừ cùng "11" (Stage 1 24/12). */
function repeats(values: string[], field: string, caseSensitive = false, key?: (v: string) => string): string | null {
    const keys = values.map(key ?? ((v) => choiceKey(v, caseSensitive)));
    const repeated = [...new Set(keys.filter((k, i) => keys.indexOf(k) !== i))].map((k) => JSON.stringify(values[keys.indexOf(k)]!.slice(0, 80)));
    // Không có `key` (DIALOGUE, MATCH, ORDER) thì app so không phân biệt hoa thường: kiểu gen "AABB", "AaBb", chất "CO", "Co" bị coi là một (đo 27/12). Không nói rõ thì model viết lại y cũ.
    const byCase = !caseSensitive && repeated.some((r) => !r.includes(" ")) && new Set(values.map((v) => choiceKey(v, true))).size === values.length;
    return repeated.length ? `${field} must not repeat (repeated: ${repeated.join(", ")})${byCase && key ? "; two options that differ only in the capital first letter are the same answer to a learner" : byCase ? '; the app ignores capital letters, so "AABB" and "AaBb" count as the same text: ask for something whose answers differ in more than capitals, such as a number, a ratio or a description in words' : ""}` : null;
}

const BARE_NUMBER = /^[\s$]*[-−]?(?:\d+(?:[.,]\d+)*(?:\s*\/\s*\d+)?|\\[dt]?frac\{\d+\}\{\d+\})[\s$]*$/;
/** Lời nhắn khi hai cặp cùng một giá trị (null = cặp không phải số). */
function sameValue(values: (number | null)[]): string | null {
    const same = values.flatMap((v, i) => (v === null ? [] : values.slice(0, i).some((w) => w !== null && Math.abs(v - w) < 1e-9) ? [i + 1] : []));
    return same.length ? `pair ${same.join(", ")} has the same value as an earlier pair, so its items fit that pair too` : null;
}
const CALC = /^(\D*?)(\d+)(\s*(?:[+\-−–×x*:÷]|\\times|\\cdot|\\div)\s*)(\d+)(\D*)$/;
/**
 * Bài ghép phép tính với kết quả mà có các phép tính trùng kết quả (27/12, "Nối phép chia với kết quả": 7/8 lượt, làm lại vẫn trùng): đổi số của các cặp
 * trùng (`keep` = false) để mỗi kết quả chỉ có một phép tính. Phép mới giữ số chia, thừa số chung (bảng nhân 5), việc có nhớ/có mượn, mọi điều đúng với cả
 * bài (số tròn chục, số chữ số, nhân không nhớ), và không ra số lớn hơn số lớn nhất của bài ("phép cộng trong phạm vi 10"; review 27/12);
 * hết số như vậy thì nới thêm một chút, không quá `max` (phạm vi chủ đề nêu). Có cặp không phải "a phép tính b" (số tự nhiên) hay hết số để đổi → null, đi đường bỏ cặp như cũ.
 */
export function refillCalcs(pairs: { left: string; right: string }[], keep: boolean[], max = Infinity): { left: string; right: string }[] | null {
    const parts = pairs.map((p) => ({ left: CALC.exec(p.left), right: /^(\D*)(\d+)(\D*)$/.exec(p.right) }));
    if (parts.some((p) => !p.left || !p.right)) return null;
    type Calc = { a: number; op: string; b: number };
    const calcs = parts.map((p): Calc => ({ a: Number(p.left![2]), op: p.left![3]!.trim(), b: Number(p.left![4]) }));
    const divides = (op: string) => /[:÷]|div/.test(op), times = (op: string) => /[×x*]|times|cdot/.test(op);
    const value = ({ a, op, b }: Calc) => (divides(op) ? a / b : times(op) ? a * b : op === "+" ? a + b : a - b);
    if (calcs.some((c, i) => value(c) !== Number(parts[i]!.right![2]))) return null;
    // Phép nhân thì xét thừa số, bảng nhân luôn có tới 10.
    const size = (c: Calc) => (times(c.op) ? Math.max(c.a, c.b, 10) : Math.max(c.a, c.b, value(c)));
    const biggest = Math.max(...calcs.map(size));
    const carries = (c: Calc) => (c.op === "+" ? value(c) > 10 && (c.a % 10) + (c.b % 10) >= 10 : c.a % 10 < c.b % 10);
    const shared = [calcs[0]!.b, calcs[0]!.a].find((x) => calcs.every((c) => c.a === x || c.b === x));
    // Điều nào ra cùng một giá trị (khác false) ở mọi phép tính của bài thì phép mới cũng phải vậy.
    const sameResult = new Set(calcs.map(value)).size === 1;
    const round = [10, 100].flatMap((unit) => [(c: Calc) => c.a % unit === 0, (c: Calc) => c.b % unit === 0, (c: Calc) => !times(c.op) && !sameResult && value(c) % unit === 0]);
    const traits = [...round, (c: Calc) => c.a >= 100 && String(c.a).length, (c: Calc) => times(c.op) && (c.a % 10) * (c.b % 10) < 10]
        .filter((trait) => trait(calcs[0]!) && calcs.every((c) => trait(c) === trait(calcs[0]!)));
    // Hết số thì nới: phép chia tới thương 10, cộng trừ tới tròn chục gần nhất (13 → 20: "cộng có nhớ"), không quá phạm vi chủ đề nêu.
    const wider = (c: Calc) => (divides(c.op) ? (value(c) <= 10 ? max : 0) : Number.isFinite(max) ? max : Math.ceil(biggest / 10) * 10);
    const steps = [1, 10, 100].flatMap((unit) => Array.from({ length: 9 }, (_, k) => (k + 1) * unit).flatMap((d) => [d, -d]));
    const used = new Set(calcs.flatMap((c, i) => (keep[i] ? [value(c)] : [])));
    const out = [...pairs];
    for (const [i, calc] of calcs.entries()) {
        if (keep[i]) continue;
        const { a, op, b } = calc;
        const second = steps.map((d) => ({ a, op, b: b + d })), first = steps.map((d) => ({ a: a + d, op, b }));
        const tries: Calc[] = divides(op) ? steps.map((d) => ({ a: b * (a / b + d), op, b }))
            : shared !== undefined ? (a === shared ? second : first)
              : times(op) ? second : [...second, ...first];
        const fits = (c: Calc) => {
            if (c.a < 1 || c.b < 1 || value(c) < 1 || value(c) > max || used.has(value(c)) || traits.some((trait) => trait(c) !== trait(calcs[0]!))) return false;
            // Nhân, chia với 1 dễ quá, chỉ giữ khi bài đã có.
            if (divides(op) || times(op)) return value(c) > 1 && (c.a > 1 && c.b > 1 || a === 1 || b === 1);
            return String(c.a).length === String(a).length && String(c.b).length === String(b).length && carries(c) === carries(calc);
        };
        const found = tries.find((c) => fits(c) && size(c) <= biggest) ?? tries.find((c) => fits(c) && size(c) <= wider(c));
        if (!found) return null;
        used.add(value(found));
        const { left, right } = parts[i]!;
        out[i] = { left: `${left![1]}${found.a}${left![3]}${found.b}${left![5]}`, right: `${right![1]}${value(found)}${right![3]}` };
    }
    return out;
}
/** Lời giải sau khi bỏ hay đổi số vài cặp (`gone`): câu mở đầu rồi đúng các cặp còn lại, vì lời giải cũ hay còn dạy cặp đã bỏ. */
function pairsExplanation(pairs: { left: string; right: string }[], explanation: string, gone: { left: string; right: string }[], vi: boolean): string {
    if (!gone.length) return explanation;
    const equal = (p: { left: string; right: string }) => mathValue(p.left, vi) !== null && mathValue(p.right, vi) !== null;
    // Câu đầu không có số và không nhắc cặp đã bỏ thì giữ, trừ bài phép tính ("Hai phép chia đầu có cùng kết quả" sai với số mới). Không giữ được thì mở bằng câu
    // tiếng Việt: chỉ toàn phép tính là bị báo "lời giải không phải tiếng Việt" rồi làm lại (đo 27/12, 6/32 bài).
    const first = /^[^\d.!?]+[.!](?=\s|$)/.exec(explanation)?.[0] ?? "";
    const intro = first && !gone.some((p) => CALC.test(p.left) || plain(first).includes(plain(p.left))) ? first : !vi ? "" : pairs.every(equal) ? "Tính từng phép rồi nối với kết quả:" : "Các cặp đúng:";
    const rows = pairs.map((p) => `${p.left.replace(/\s*=\s*\??\s*$/, "")} ${equal(p) ? "=" : "→"} ${p.right}`).join("; ");
    return `${intro} ${rows}.`.trim().slice(0, 1000);
}
/** Bài ghép cặp mà builder đã bỏ cặp trùng → lời nhắn cho lượt làm lại (toActivity đổi thành lỗi mềm, bản đã bỏ là bài dự phòng)
 *  (`clash`: không bỏ bớt được, bài còn nguyên cặp nối chéo) và số cặp model viết: luật "giáo viên dặn N cặp" đếm số này, thiếu cặp do chính việc bỏ không được che các luật sau nó (review 24/12). */
const repairedPairs = new WeakMap<object, { note: string; before: number; clash: boolean }>();
/** Câu MCQ mà code đã tính ra đúng lựa chọn đánh dấu (wrongMcqAnswer): chắc hơn model → khỏi qua lượt kiểm `disputedOptions`. */
const computedMcq = new WeakSet<object>();
// Bài sẽ có ảnh tài liệu (thử gắn trên bản sao trước contentProblem): ảnh ở trường "image" không để lại dấu trong chữ, nên luật "nhắc hình mà không có hình" phải hỏi ở đây.
const withPicture = new WeakSet<object>();
/** Bài có ảnh chung (khối IMAGE ở `prompt`/`blocks`). Đọc theo hình dạng: các bước kiểm sau khi gắn ảnh chép content sang object mới (review 30/12). */
const hasPicture = (c: Record<string, unknown>) => withPicture.has(c) || [c.prompt, c.blocks].some((v) => Array.isArray(v) && v.some((b) => (b as { type?: unknown } | null)?.type === "IMAGE"));
/** Bài có ảnh riêng ở lựa chọn/câu hỏi con/mục (gắn thử trước `contentProblem`, hoặc đã gắn thật ở các bước kiểm sau). */
const withPartPicture = new WeakSet<object>();
type Parts = { imageMediaId?: unknown; options?: { imageMediaId?: unknown }[] }[];
const hasPartPicture = (c: Record<string, unknown>) => withPartPicture.has(c) || [c.questions, c.options, c.items].some((v) => Array.isArray(v) && (v as Parts).some((x) => x?.imageMediaId || x?.options?.some((o) => o?.imageMediaId)));
export const settledByCode = (content: object) => computedMcq.has(content);

function shuffle<T>(xs: T[], rng: () => number): T[] {
    const a = [...xs];
    for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        [a[i], a[j]] = [a[j] as T, a[i] as T];
    }
    return a;
}

const optionalStr = (v: unknown, field: string, max: number) => (v == null || (typeof v === "string" && !v.trim()) ? null : str(v, field, max));

/**
 * Đề chép sẵn các lựa chọn thành dòng "A. …", "B. …" (prod 27/12: đề ghi "B. 2, 3, 1" mà lựa chọn B của app là "4, 6, 2" vì server xáo thứ tự): bỏ các dòng đó.
 */
function dropListedOptions(question: string, options: { text: string }[]): string {
    const key = (t: string) => displayPlain(t).replace(/[\s*]+/g, " ").replace(/[.\s]+$/, "").trim().toLowerCase();
    const texts = options.map((o) => key(o.text));
    const listed = (line: string) => { const m = /^\s*(?:[-*]\s+)?\**\(?[A-Ha-h][.)]\**\s+(.+)$/.exec(line); return !!m && texts.includes(key(m[1]!)); };
    const lines = question.split("\n");
    if (lines.filter(listed).length < Math.max(2, options.length - 1)) return question;
    const rest = lines.filter((l) => !listed(l)).join("\n").replace(/\n{3,}/g, "\n\n").trim();
    // "Con vật nào ở dòng B?": đề còn nhắc tới chữ cái thì để model viết lại.
    return !rest || /(?<!\p{L})[A-H](?!\p{L})/u.test(rest) ? question : rest;
}
/**
 * Đề in đậm lộ đáp án đúng thì bỏ dấu đậm, giữ chữ. Lộ = cụm in đậm không nằm trong lựa chọn sai nào và
 * (a) nằm trong đáp án mà câu chứa cụm đó có đủ đáp án ("Mẹ **nấu** cơm.", "His name's **Pat**.", "🌸 Bông hoa rất **thơm**."), hoặc
 * (b) chứa trọn đáp án mà vẫn chừa ra ngoài một lựa chọn sai ("Mẹ đang **nấu cơm**.", đáp án "nấu", lựa chọn "Mẹ", "đang"…).
 * Giữ: chữ nhấn mạnh ở câu khác câu đáp án ("Câu nào **không** đúng?", "Gấu **không** kêu"), cụm bao cả câu chứa mọi lựa chọn,
 * đề in đậm cả chữ của lựa chọn sai ("**7** hay **5**").
 */
function unboldAnswer(question: string, options: { text: string; correct: boolean }[]): string {
    // Đề hỏi chính chữ in đậm/gạch chân ("Từ in đậm là từ gì?") thì bỏ in đậm làm đề vô nghĩa: giữ nguyên.
    if (/in đậm|gạch chân|\bbold|underlin/iu.test(question.normalize("NFC"))) return question;
    const words = (s: string) => ` ${s.normalize("NFC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim()} `;
    const right = options.filter((x) => x.correct).map((x) => words(x.text)).filter((o) => o.trim());
    const wrong = options.filter((x) => !x.correct).map((x) => words(x.text)).filter((o) => o.trim());
    // Câu chứa cụm in đậm [at, end): tới dấu . ? ! : ; … hay xuống dòng gần nhất hai bên ("Câu nào **không** đúng: Chim không có cánh." là hai câu).
    const sentence = (at: number, end: number) => {
        const start = Math.max(...[".", "?", "!", ":", ";", "…", "\n"].map((c) => question.lastIndexOf(c, at - 1))) + 1;
        const stop = question.slice(end).search(/[.?!:;…\n]/u);
        return words(question.slice(start, stop < 0 ? undefined : end + stop).replace(/\*\*/g, ""));
    };
    const inWrong = (b: string) => b.trim() !== "" && wrong.some((o) => o.includes(b));
    const inRight = (b: string, at: number, end: number) => b.trim() !== "" &&
        right.some((o) => (o.includes(b) && sentence(at, end).includes(o)) || (b.includes(o) && wrong.some((w) => !b.includes(w))));
    // Nhãn người nói ("**Pat:**", "**Pat**:") giữ in đậm như các nhãn khác và không tính là in đậm lựa chọn sai.
    const label = (inner: string, end: number) => inner.trim().endsWith(":") || /^[ \t]*:/u.test(question.slice(end, end + 4));
    const spans = [...question.matchAll(/\*\*(.+?)\*\*/gu)].map((m) => ({ inner: m[1]!, b: words(m[1]!), at: m.index!, end: m.index! + m[0].length }));
    if (spans.some((x) => !label(x.inner, x.end) && inWrong(x.b) && !inRight(x.b, x.at, x.end))) return question;
    return question.replace(/\*\*(.+?)\*\*/gu, (m, inner: string, at: number) =>
        (!label(inner, at + m.length) && inRight(words(inner), at, at + m.length) && !inWrong(words(inner)) ? inner : m));
}

/**
 * Câu phát âm: lựa chọn là chữ thuần, model viết "f**i**sh" thì học sinh thấy nguyên dấu sao (prod 27/12). Bỏ dấu ở lựa chọn; đề chưa có các chữ in đậm đó thì
 * thêm một dòng liệt kê (đề vẽ được Markdown). App không có gạch chân nên "underlined" thành "bold".
 */
const PART_BOLD = /(?<=\p{L})\*\*\p{L}+\*\*|\*\*\p{L}+\*\*(?=\p{L})/u;
const UNDERLINED = /\bunderlined(?= (?:\w+ )?(?:parts?|letters?|words?|phrases?|vowels?|consonants?|sounds?|syllables?)\b)|(?<=(?:phần|chữ|chữ cái|từ|cụm từ|âm|bộ phận) (?:được )?)gạch chân/giu;
function markedLetters(question: string, options: { text: string }[]): string {
    const marked = options.filter((o) => PART_BOLD.test(o.text)).map((o) => o.text);
    for (const o of options) if (PART_BOLD.test(o.text)) o.text = o.text.replaceAll("**", "");
    const text = marked.some((m) => !question.includes(m)) ? `${question}\n\n${marked.join(" · ")}` : question;
    return /\*\*/.test(text) && !/<u>/i.test(text) ? text.replace(UNDERLINED, (w) => (/^u/i.test(w) ? "bold" : "in đậm")) : text;
}

const COMPLETE = /\b(?:complete|fill)\b|\bmissing words?\b|\bcorrect (?:\w+ ){0,3}forms?\b|\bgaps?\b|\bblanks?\b|điền|hoàn (?:thành|chỉnh) (?:các )?(?:câu|đoạn)|chỗ trống/iu;
/**
 * Đề bảo hoàn thành câu mà câu đã điền sẵn đáp án in đậm ("Yesterday, I **went** to the park and I **saw** a big dog.", đáp án "went / saw", prod 27/12: 2/6 bài động từ
 * bất quy tắc có 2–3 ô): trả lại chỗ trống. Chỉ xét chữ in đậm nằm trong câu đứng SAU lời dặn, khi mọi phần của đáp án đúng đều in đậm ở đó, đúng thứ tự, và không phần nào
 * của lựa chọn sai in đậm. Chữ in đậm trong lời dặn hay sau "the verb", "of" là chữ được hỏi tới ("the past simple form of **cut**", đáp án cũng là "cut").
 */
function reopenGaps(asked: string, options: { text: string; correct: boolean }[]): string {
    const question = asked.normalize("NFC");
    const right = options.filter((o) => o.correct);
    const bold = /\*\*(.+?)\*\*/gu;
    const told = COMPLETE.exec(question.replace(bold, (m) => " ".repeat(m.length)));
    if (right.length !== 1 || GAP.test(question) || !told) return asked;
    const from = told.index + told[0].length;
    const end = question.slice(from).search(/[:.?!\n]/);
    if (end < 0) return asked;
    const split = (o: { text: string }) => o.text.split(/\s*[/,;]\s*|\s+[–-]\s+/).filter(Boolean).map((x) => choiceKey(x));
    const parts = split(right[0]!);
    const others = options.filter((o) => !o.correct).flatMap(split).filter((x) => !parts.includes(x));
    const sentence = question.slice(from + end + 1);
    if ([...sentence.matchAll(bold)].some((m) => others.includes(choiceKey(m[1]!.trim())))) return asked;
    let k = 0;
    // Chữ in đậm đứng một mình ("the correct past form: **cut**") hay được lời dặn gọi tới ("the verb in bold") là chữ được hỏi, không phải chỗ đã điền sẵn.
    if (/\bbold\b|in đậm/iu.test(question)) return asked;
    const inSentence = (at: number, m: string) => {
        const line = sentence.slice(sentence.lastIndexOf("\n", at) + 1).split("\n")[0]!.replace(m, " ");
        return (line.match(/\p{L}+/gu) ?? []).length >= 3;
    };
    const text = sentence.replace(bold, (m, inner: string, at: number) =>
        k < parts.length && inSentence(at, m) && choiceKey(inner.trim()) === parts[k] && !/(?:\b(?:verbs?|words?|nouns?|adjectives?|forms?|of)|(?<!\p{L})(?:từ|chữ|tiếng))\s*["“']?$/iu.test(sentence.slice(0, at)) ? (k++, "___") : m);
    return k === parts.length ? question.slice(0, from + end + 1) + text : asked;
}

/**
 * Hai lỗi của bài điền tiếng Anh về "to be" (khoá Explorer A1 28/12): "{{1}} are eating" mà đáp án "They're" (4/18 lượt) thành "They're are eating" → bỏ chữ in thừa;
 * "Fill in is or are." mà mọi ô đáp án là "There is"/"There are" (5/9 lượt) → lời dặn gọi đúng chữ phải gõ, kẻo em gõ "is" bị chấm sai.
 */
function fitBeVerb(text: string, blanks: { answers: string[] }[]): string {
    const be = (a: string) => (/^(?:they|we|you)(?:['’]re| are)$/i.test(a) ? "are" : /^i(?:['’]m| am)$/i.test(a) ? "am" : /^(?:it|he|she|that|there)(?:['’]s| is)$/i.test(a) ? "is" : null);
    // "{{1}} is the short form of it is": "is" ở đây là động từ của câu.
    const once = text.replace(/(\{\{(\d+)\}\}) (are|am|is)\b(?!['’])(?! (?:(?:just|only) )?(?:(?:the|a) )?(?:short (?:for|form|way)|contract|same as)| (?:another way|how) )/g, (m, tag: string, n: string, verb: string) => (be(blanks[Number(n) - 1]?.answers[0]?.trim() ?? "") === verb ? tag : m));
    if (!blanks.every((b) => /^there \p{L}+/iu.test(b.answers[0]!.trim()))) return once;
    return once.split("\n").map((line) => (/\bthere\b/i.test(line) ? line : line.replace(/(?<!\p{L})([*"“‘']*)(is|was|isn['’]t|wasn['’]t)([*"”’']*) or ([*"“‘']*)(are|were|aren['’]t|weren['’]t)(?!\p{L})/giu, "$1There $2$3 or $4There $5"))).join("\n");
}

/** Bài mạo từ (a/an/the/không có gì): chỉ ở đây "-" mới nghĩa là "không điền gì"; ở bài từ ghép, số đếm ("well-known", "twenty-one") nó là dấu gạch nối phải gõ. */
const ARTICLES = /\barticles?\b|\bmao tu\b|\ba ?(?:\/|,|or|and|hay|hoac|va) ?an\b|\b(?:un)?countable\b/;
/** Ô không có từ nào để gõ: đáp án chỉ là "-" hay "no article", đứng riêng ngay trước một chữ ("He has got {{2}} black hair."). */
const wordless = (text: string, blanks: { answers: string[] }[]) => blanks.flatMap((b, i) =>
    (b.answers.every((a) => /^(?:[-–—∅Ø]|(?:no|zero) article|nothing)$/i.test(a.trim())) && !/^nothing$/i.test(b.answers[0]!.trim()) && new RegExp(String.raw`(?<![\p{L}\p{N}])\{\{${i + 1}\}\}[ \t]+\p{L}`, "u").test(text) ? [i + 1] : []));
/** Bỏ các ô đó (chủ đề "a beard / - hair", khoá Explorer A1 28/12: 6/15 lượt, bảo model làm lại vẫn vậy), đánh số lại ô còn lại. */
function dropWordless(text: string, blanks: { answers: string[] }[]): string {
    const drop = wordless(text, blanks);
    // Ô nào cũng vậy thì bỏ hết là không còn bài: contentProblem bảo model làm lại.
    if (!drop.length || drop.length === blanks.length) return text;
    const kept = blanks.map((_, i) => i + 1).filter((n) => !drop.includes(n));
    blanks.splice(0, blanks.length, ...kept.map((n) => blanks[n - 1]!));
    return text.replace(/\{\{(\d+)\}\}([ \t]+\p{L})?/gu, (_, k: string, next: string | undefined, at: number) => {
        const n = Number(k);
        if (!drop.includes(n)) return `{{${kept.indexOf(n) + 1}}}${next ?? ""}`;
        const letter = (next ?? "").trimStart();
        return /(?:^|[.!?\n])\s*$/.test(text.slice(0, at)) ? letter.toUpperCase() : letter;
    });
}

const HELPER = /^(?:would|could|can|should|shall|will|may|must|is|are|am|was|were|do|does|did|has|have)(?:n['’]t)?$/i;
/**
 * "Would ___ you like to watch a film tonight?" mà đáp án là "Would" (prod 28/12): đáp án in sẵn sát chỗ trống, điền vào thành "Would Would you" → bỏ chữ in sẵn.
 * Chỉ trợ động từ: chữ khác lặp lại vẫn có thể đúng ("asked her ___ name", "put put ___", "had had"). Câu nói về dạng từ ("the correct verb for 'she' is ___") thì để nguyên.
 */
function dropPrintedAnswer(question: string, options: { text: string; correct: boolean }[]): string {
    const right = options.filter((o) => o.correct);
    const word = right[0]?.text.trim() ?? "";
    if (right.length !== 1 || !HELPER.test(word)) return question;
    const lines = question.split("\n");
    const at = lines.flatMap((l, i) => [...l.matchAll(/_{2,}/g)].map(() => i));
    if (at.length !== 1 || (lines[at[0]!]!.match(/[a-z]+/gi) ?? []).length < 4 || /\b(?:forms?|verbs?|words?|answers?|tense)\b/i.test(lines[at[0]!]!)) return question;
    const printed = `(?:\\*\\*)?${word.replace(/['’]/g, "['’]")}(?:\\*\\*)?`;
    lines[at[0]!] = lines[at[0]!]!.replace(new RegExp(`(?<![\\p{L}'’-])${printed} +(?=(?:\\*\\*)?_{2,})|(?<=_{2,}(?:\\*\\*)?) +${printed}(?![\\p{L}'’-])`, "iu"), "");
    return lines.join("\n");
}

/** Một câu cắt sẵn: mở đầu bằng chữ hoa hay số, có dấu kết câu ở cuối mà không có ở giữa, và phần lớn mục là chữ rời hoặc không mục nào mở đầu như một bước mới. */
const oneSentence = (items: string[]) => /^["“‘']?[\p{Lu}\d]/u.test(items[0]!) && /[.?!]["”'’]?$/.test(items.at(-1)!)
    && !/[.?!:;]["”'’]?\s/.test(items.join(" ").replace(/\b(?:Mr|Mrs|Ms|Dr|St|a\.m|p\.m)\.|[.?!](?=["”'’]\s\p{Ll})/gu, ""))
    && (items.filter((t) => !/\s/.test(t)).length > items.length / 2 || items.slice(1).every((t) => /^\p{Ll}|^I(?!\p{L})/u.test(t)));
/** Giờ trên đồng hồ ("7:00", "seven o'clock", "lúc 6 giờ", "18 giờ: …"); số thập phân ("đợi (0.15) giây") và khoảng thời gian ("trong 2 giờ", "24 giờ đầu") thì không. */
const CLOCK = /(?<![\d.,:])(?:[01]?\d|2[0-3]):[0-5]\d(?![\d:])|\b\d{1,2}(?:\.[0-5]\d)? ?[ap]\.?m\b|\bo['’]clock\b|\b(?:half past|quarter (?:past|to)) (?:\d|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)|(?:^|(?<!\p{L})(?:lúc|vào|từ|đúng|đến) )(?:[01]?\d|2[0-4]) ?(?:giờ(?! (?:đầu|sau|tiếp))|h(?!\p{L}))/iu;
/**
 * Câu chủ đề bài ORDER bảo xếp ("Arranging words to form: It was very windy yesterday", "Sentence structure: arranging words to form 'They found gold in the cave'").
 * Prod 29/12: 8/16 bài sắp xếp lạc chủ đề là bài nêu sẵn câu mà model xếp câu khác. Chỉ nhận khi chủ đề nói về từ/câu và câu viết hoa đầu, từ 3 chữ, không "...", "+", "/".
 */
// Luật ngữ pháp sau dấu hai chấm ("Word order: Adverbs go before the main verb") không phải câu cần xếp.
const GRAMMAR_TERM = /(?<!\p{L})(?:verbs?|nouns?|adjectives?|adverbs?|subjects?|objects?|pronouns?|prepositions?|clauses?)(?!\p{L})/iu;
export function orderTarget(topic: string): string | null {
    const t = topic.normalize("NFC");
    // Chỉ chủ đề xếp chữ của MỘT câu: "câu chuyện", "từ năm", "Sequencing sentences" (xếp nhiều câu) không tính (review 29/12).
    if (!/(?<!\p{L})(?:arrang|re-?order|order|unscrambl|put|build|form)\w*\s+(?:[\p{L}-]+\s+){0,2}?(?:words?|sentence|question)\b|\bunscrambl\w*\s+sentences\b|\bsentence\s+(?:structure|building)\b|\bword\s+order\b|xếp\s+(?:các\s+)?từ(?!\p{L})(?!(?:\s+\p{L}+){1,3}\s+(?:đến|tới|sang)(?!\p{L}))/iu.test(t)) return null;
    const quoted = [...t.matchAll(/['‘"“]([^'’"”]+)['’"”]/gu)].map((m) => m[1]!);
    const tail = t.includes(":") ? t.slice(t.lastIndexOf(":") + 1) : "";
    const found = [...new Set([...quoted, tail].map((c) => c.trim()).filter((c) => {
        const ws = c.split(/\s+/);
        const list = c.split(",").length >= 3 && c.split(",").filter((x) => x.trim().split(/\s+/).length === 1).length > c.split(",").length / 2;
        // Tên bài viết hoa từng chữ ("Making A Cup Of Tea") hay danh sách chữ ("Lan, đi, học, em") không phải câu.
        return /^\p{Lu}/u.test(c) && ws.length >= 3 && !/\.\.\.|…|[+/]/.test(c) && ws.filter((w) => /^\p{Lu}/u.test(w)).length * 2 <= ws.length && !list && !GRAMMAR_TERM.test(c);
    }))];
    return found.length === 1 ? found[0]! : null;
}
/** Chỉ chữ và số: "What | 's" hay "‘It | is | hot’" vẫn khớp "What's", "It is hot". */
const orderWords = (s: string) => s.normalize("NFC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
/**
 * Tiêu đề nêu sẵn đáp án ("What is a library?" cho câu hỏi đáp án "a library", "Past Simple: Went and Bought" cho bài điền went/bought, "Order the words: We walked along the beach"):
 * soạn lại khoá Explorer 29/12 ~50/717 bài. Tiêu đề so sánh ("Was or Were?", "Sea vs See") và chữ giáo viên đã ghi trong chủ đề thì không tính.
 */
const TITLE_LEAK = "the title";
// shortcut: độ dài tối thiểu 3 tính theo ký tự, gần như không bắt được tiếng Trung (chữ 2 ký tự, không cách); cần thì tách từ CJK riêng.
export function titleAnswer(type: string, title: string, content: Record<string, unknown>, topic: string): string | null {
    const norm = (s: string) => ` ${s.normalize("NFC").toLowerCase().replace(/[’']/g, "'").replace(/(?<!\p{L})'|'(?!\p{L})|[^\p{L}\p{N}']+/gu, " ").replace(/\s+/g, " ").trim()} `;
    const t = norm(title);
    if (/ (?:or|vs|versus|hay|hoặc|o|ou|atau) /.test(t) || /还是|或/.test(title)) return null;
    const answers = type === "MCQ" ? (content.options as { text: string; correct: boolean }[]).filter((o) => o.correct).map((o) => o.text)
        : type === "FILL_BLANK" ? (content.blanks as { answers: string[] }[]).map((b) => b.answers[0] ?? "")
        : type === "ORDER" ? [(content.items as { text: string }[]).map((i) => i.text).join(" ")] : [];
    if (type === "MCQ" && (content.options as { text: string; correct: boolean }[]).some((o) => !o.correct && norm(o.text).trim().length >= 2 && t.includes(norm(o.text)))) return null;
    // Đáp án chỉ là số ("100" trong "Số trong phạm vi 100", "1/2", "7:00") thường là tên phạm vi bài học, không tính.
    const shown = [...new Set(answers.filter((a) => !/^[\d\s.,/:]+$/.test(a.trim()) && norm(a).trim().length >= 2 && t.includes(norm(a))).map(norm))];
    // Bài điền mà tiêu đề kể từ hai đáp án trở lên ("Play, Go, Do") thì như khung từ, không lộ ô nào.
    if (type === "FILL_BLANK" && shown.length >= 2) return null;
    // Bài điền luyện đúng chữ giáo viên ghi trong chủ đề ("Complete the sentence with 'went'") thì chữ đó là bài học, không tính. Câu hỏi
    // định nghĩa ("Definition of 'uncle'" → "Who is your uncle?") và câu ORDER thì vẫn lộ: học sinh không thấy chủ đề.
    return shown.find((a) => a.trim().length >= 3 && (type !== "FILL_BLANK" || !norm(topic).includes(a)))?.trim() ?? null;
}
const SEQUENCED = /^(?:first|then|next|after that|finally|đầu tiên|sau đó|tiếp theo|cuối cùng)(?!\p{L})/iu;
/** Câu ghép: đổi hai vế ("I couldn't read" / "When I was three") vẫn ra câu đúng. */
const CLAUSE = /^(?:when|if|because|after|before|while|although|since|until)\b/i;
/**
 * App chấm theo mã từng mục nên hai mục cùng chữ thì học sinh xếp đúng vẫn có thể bị chấm sai. Bắt model tự tránh thì nó bỏ chữ hay đánh số: "when | was | five.",
 * "W | e | d | n | s | a | y", "e2" (đo 28/12: 7/16 bài hỏng). Code ghép chữ lặp vào chữ bên cạnh ("I couldn't"), và cắt câu ghép tiếng Anh chỉ có 2–3 mảnh
 * ("When I was three, | I couldn't read.") thành từng chữ. Không chắc là một câu hay một từ thì để nguyên (review 28/12: các bước, bậc "A1 | A2", "from" ↔ "form").
 */
export function orderPieces(items: string[], about: string, english: boolean, counted: boolean): string[] {
    let out = [...items];
    let max = 10;
    const letters = english && items.length > 3 && items.every((t) => /^[a-z]\d?$/i.test(t));
    if (letters) {
        const got = items.map((t) => t[0]!.toLowerCase());
        const words = (about.match(/[a-z]+/gi) ?? []);
        // Model bỏ chữ lặp thì chữ nó viết là một phần của từ, đủ mọi chữ cái và đúng thứ tự; phần đầu của từ thì là từ khác ("horse" trong chủ đề "horses").
        const whole = (w: string) => { let k = 0; for (const c of w.toLowerCase()) if (c === got[k]) k++; return k === got.length && [...w.toLowerCase()].every((c) => got.includes(c)); };
        const word = words.find((w) => w.toLowerCase() === got.join("")) ?? words.find((w) => whole(w) && !w.toLowerCase().startsWith(got.join("")));
        // Không phải một từ (bảng chữ cái) thì không ghép cho vừa trần.
        if (!word) max = items.length;
        else out = word.length === items.length ? items.map((t) => t[0]!) : [...word];
    } else if (!oneSentence(items) || items.some((t, i) => /\s/.test(t) && items.indexOf(t) !== i)) return items;
    else if (english && !counted && items.length < 4 && items.filter((t) => CLAUSE.test(t)).length === 1 && (items.length === 2 || CLAUSE.test(items[0]!))) [out, max] = [items.join(" ").split(/\s+/), 8];
    const join = (from: number, to: number) => out.splice(from, to - from + 1, out.slice(from, to + 1).join(letters ? "" : " "));
    for (let i = 1; i < out.length && out.length > 3; ) {
        // Cụm lặp dài nhất ("in the tall trees in the jungle") ghép kèm chữ khác biệt sau nó: chỉ ghép "in the" thì "in" + "the" xếp vào chỗ kia đọc y hệt mà bị chấm sai.
        const run = Math.max(...out.slice(0, i).map((_, j) => { let n = 0; while (i + n < out.length && out[i + n] === out[j + n]) n++; return n; }));
        if (!run) i++;
        else { join(i + run < out.length ? i : i - 1, Math.min(i + run, out.length - 1)); i = 1; }
    }
    // Quá dài thì ghép hai mảnh ngắn nhất cạnh nhau, tránh ghép qua dấu phẩy ("up, he").
    while (out.length > max) {
        const size = out.slice(1).map((t, i) => t.length + out[i]!.length + (out[i]!.endsWith(",") ? 1000 : 0));
        const at = size.indexOf(Math.min(...size));
        join(at, at + 1);
    }
    return out;
}
/** Số mục model viết trước khi ghép chữ lặp, để so với số giáo viên dặn. */
const writtenItems = new WeakMap<object, number>();

const OWN_QUESTION = /\b(do|did|are|were|have|can|could|will|would)\s+you\b[^?]*\?\W*$/iu;
const SCENE_QUESTION = /\b([Ii]s|[Aa]re|[Ww]as|[Ww]ere)\s+(?:he|she|it|they|the\s+[a-z]+|[A-Z][a-z]+)\s+([a-z]+ing)\b[^?]*\?\W*$/u;
const OFFER = /\bshall (?:i|we)\b|\bwould you like\b|\bdo you want\b|\b(?:how|what) about\b[^?]*ing\b|\bcan i (?:get|bring|help|make|buy)\b/iu;
/**
 * Câu hỏi về chính em thì "Yes, I did." và "No, I didn't." đều đáp được, "Shall I buy some balloons?" thì "Yes, please!" và "No, thank you." cũng vậy (prod 27/12: 3 bài
 * chấm sai câu đáp đúng). Đổi lựa chọn sai đó thành câu đáp lệch trợ động từ hay lệch tình huống. Trả lời giải đã bỏ câu nhắc tới lựa chọn bị đổi.
 */
function fixReplies(asked: string, options: { text: string; correct: boolean }[], explanation: string): string {
    const right = options.find((o) => o.correct)?.text ?? "";
    const aux = OWN_QUESTION.exec(asked)?.[1]?.toLowerCase();
    const short = (t: string) => /^(yes|no)\b[,.!]?\s*(i|we|he|she|it|they)\s+([a-z]+?)(?:n['’]t|\s+not)?\W*$/iu.exec(t.trim().replace(/['’]m\b/iu, " am").replace(/['’]re\b/iu, " are").replace(/\b(he|she|it)['’]s\b/iu, "$1 is").replace(/\bwon['’]t\b/iu, "will not"));
    const said = (t: string) => { const m = short(t); return m && /^(i|we)$/i.test(m[2]!) ? [m[0], m[1], m[3]] : null; };
    // "Look at Ben. Is he climbing the tree?": bài không có tranh nên "Yes, he is." và "No, he isn't." đều đáp được (khoá Explorer 28/12).
    const scene = SCENE_QUESTION.exec(asked)?.[1]?.toLowerCase();
    // "Yes, she is skating.", "No, she isn't. She is bouncing a ball.", "She is sleeping.": câu đáp dài cũng vậy (prod 28/12).
    const lead = (t: string) => /^(?:(yes|no)\b[,.!]?\s*)?(he|she|it|they)(?:\s+(is|are|was|were)|['’](s|re))(?:n['’]t|\s+not)?\b/iu.exec(t.trim());
    const verbOf = (m: RegExpExecArray) => (m[3] ?? (m[4] === "s" ? "is" : "are")).toLowerCase();
    let kept = explanation;
    const swap = (o: { text: string; correct: boolean }, ...replies: string[]) => {
        const text = replies.find((r) => !options.some((x) => choiceKey(x.text) === choiceKey(r)));
        if (!text) return;
        const old = o.text.trim().replace(/[.!?]+$/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/['’]/g, "['’]");
        // Chỉ giữ các câu trọn vẹn đứng trước chỗ nhắc tới, bỏ hết phần sau của dòng: cắt giữa dòng dễ để lại câu cụt ("We answer \"Yes, I did.").
        kept = kept.split("\n").flatMap((line) => {
            const at = line.search(new RegExp(old, "iu"));
            if (at < 0) return [line];
            const head = line.slice(0, at);
            const ends = [...head.matchAll(/(?<!\d|\be\.g|\bi\.e)[.!?]["'”’)]*(?=\s+["'“‘(]?(?:\p{Lu}|$))/gu)].map((m) => m.index + m[0].length).filter((end) => (head.slice(0, end).match(/["“”]/g) ?? []).length % 2 === 0);
            return ends.length ? [head.slice(0, ends.at(-1))] : [];
        }).join("\n");
        o.text = text;
    };
    for (const o of options) {
        if (o.correct) continue;
        const [a, b] = [said(right), said(o.text)];
        if (aux && a && b && a[1]!.toLowerCase() !== b[1]!.toLowerCase() && a[2]!.toLowerCase().slice(0, 2) === b[2]!.toLowerCase().slice(0, 2)) {
            const yes = /^yes/i.test(o.text);
            const [present, past] = yes ? ["Yes, I do.", "Yes, I was."] : ["No, I don't.", "No, I wasn't."];
            swap(o, ...(aux === "do" || aux === "have" ? [past!] : [present!, past!]));
        } else if (scene && lead(right)?.[1]) {
            const [a, b] = [lead(right)!, lead(o.text)];
            const verb = new RegExp(String.raw`^(?:yes|no)\b\W*\w+(?:\s+(?:is|are|was|were)|['’](?:s|re))(?:n['’]t|\s+not)?\s+${SCENE_QUESTION.exec(asked)![2]}\b`, "i");
            // "Yes, she is." và "Yes, she is skating." là một câu; "Yes, she isn't." thì sai thật.
            const same = !!b?.[1] && b[1].toLowerCase() === a[1]!.toLowerCase() && (b[1].toLowerCase() === "yes") !== /n['’]t\b|\bnot\b/i.test(o.text) && (verb.test(o.text.trim()) || !!short(o.text));
            const yes = (a[1]!.toLowerCase() === "yes") === same;
            if (!b || a[2]!.toLowerCase() !== b[2]!.toLowerCase() || verbOf(a) !== scene || verbOf(b) !== scene || (b[1] ? (b[1].toLowerCase() === "yes") !== yes : !/ing\b/i.test(o.text))) continue;
            const who = b[2]!.toLowerCase();
            swap(o, ...(who === "they" ? ["do", "have", "did"] : ["does", "has", "did"]).map((verb) => `${yes ? "Yes" : "No"}, ${who} ${verb}${yes ? "" : "n't"}.`));
        } else if (OFFER.test(asked) && !/^no\b/i.test(right) && /^no\b,?\s*thank/iu.test(o.text)) swap(o, ...(/thank/i.test(asked) ? [] : ["You're welcome."]), "Yes, I did.");
    }
    return kept.trim() || `"${right}" is the reply that fits.`;
}

const LETTER_OPTION = /^\(?[A-Ha-h][.)]?$/;
const NAMED_OPTION = /(?<!\p{L})(?:[Oo]ptions?|[Cc]hoices?|[Đđ]áp án|[Ll]ựa chọn|[Pp]hương án)\s+(\(?[A-H]\)?(?![\p{L}\p{N}])(?:(?:\s*,\s*(?:and |or |và |hoặc )?|\s+(?:and|or|và|hoặc)\s+)\(?[A-H]\)?(?![\p{L}\p{N}]))*)/gu;
/**
 * Lời giải gọi lựa chọn bằng chữ cái theo thứ tự model viết ("Option C is wrong"), mà server đã xáo → đổi thành chữ của lựa chọn đó (prod 27/12). Đề tự có
 * "Phương án A: trả góp" thì lời giải nói về phương án của đề, để nguyên.
 */
function nameOptions(explanation: string, question: string, raw: unknown): string {
    const texts = (raw as { text: string }[]).map((o) => o.text.replaceAll("**", "").trim());
    if (texts.some((t) => LETTER_OPTION.test(t)) || question.search(NAMED_OPTION) >= 0) return explanation;
    return explanation.replace(NAMED_OPTION, (span, letters: string) => {
        const named = letters.match(/[A-H]/g)!.map((l) => texts["ABCDEFGH".indexOf(l)]);
        return named.every(Boolean) ? named.map((t) => `"${t}"`).join(", ") : span;
    });
}

/** Lựa chọn của MCQ, lượt STUDENT trong DIALOGUE (`question` null), câu MCQ trong PASSAGE: kiểm luật đáp án đúng, xáo, đánh ID a, b, c… */
function choices(v: unknown, field: string, min: number, max: number, multiple: boolean, rng: () => number, question: string | null) {
    const written = list(v, field, min, max).map((x, i) => {
        const opt = obj(x, `${field}[${i}]`);
        return { text: str(opt.text, `${field}[${i}].text`, 300), correct: opt.correct === true };
    });
    // "Ab"/"ab" là hai giao tử, "No"/"no" là một câu trả lời: chữ ngắn chỉ là kí hiệu khi đề hỏi kí hiệu hay có lựa chọn kiểu "aB".
    const symbols = /(?<!\p{L})(?:gen|giao tử|alen|phép lai|k[íý] hiệu|đơn vị)(?!\p{L})|gamete|allele|genotype|\b(?:cross|symbol|unit)/iu.test(question ?? "") || written.some((o) => /\p{Ll}\p{Lu}/u.test(o.text));
    const key = (s: string) => (question === null ? choiceKey(s) : optionKey(s, question, symbols));
    // Lựa chọn sai chép trùng lựa chọn khác ("AaBb" hai lần, đo 27/12: 2/6 bài di truyền thành 422): bỏ cái thừa khi còn từ 3 lựa chọn.
    const once = written.filter((o, i) => o.correct || !written.some((x, j) => key(x.text) === key(o.text) && (x.correct || j < i)));
    const options = once.length >= 3 ? once : written;
    unique(options.map((x) => x.text), `${field} text`, false, key);
    const correct = options.filter((x) => x.correct).length;
    if (multiple ? correct < 1 : correct !== 1) {
        throw new Error(multiple ? `${field}: multiple=true needs at least one correct option` : `${field}: multiple=false needs exactly one correct option`);
    }
    // Model hay dồn đáp án đúng vào lựa chọn đầu; hợp đồng không nói app xáo → xáo trước khi đánh ID. Lựa chọn chỉ là chữ cái chỉ vào đề ("(A) enjoys … (C) to
    // watch") thì xếp A, B, C, D: app tự gắn nhãn A, B, C, D theo vị trí, xáo thì nút A lại ghi "C" (prod 27/12).
    const letters = options.filter((x) => LETTER_OPTION.test(x.text));
    const rest = options.filter((x) => !LETTER_OPTION.test(x.text));
    // "A", "B", "C", "No error": lựa chọn chữ đứng cuối.
    const labelled = letters.length > 1 && rest.length < 2;
    return (labelled ? [...letters.sort((a, b) => (a.text.toUpperCase() < b.text.toUpperCase() ? -1 : 1)), ...rest] : shuffle(options, rng)).map((x, i) => ({ id: "abcdefgh"[i] as string, text: x.text, correct: x.correct }));
}

const BLOCK_MAX = 4000;
/** Markdown (chuỗi, mảng chuỗi hoặc mảng {markdown}) → khối TEXT ≤ 4000 ký tự; phần dài hơn tự tách theo đoạn văn. */
function textBlocks(v: unknown, field: string, max: number): { type: "TEXT"; markdown: string }[] {
    const parts = (Array.isArray(v) ? v : [v]).map((x, i) =>
        str(x && typeof x === "object" ? (x as { markdown?: unknown }).markdown : x, `${field}[${i}]`, SOURCE_MAX_CHARS),
    );
    const blocks: string[] = [];
    for (const part of parts) {
        let current = "";
        for (const paragraph of part.split(/\n\s*\n/)) {
            if (paragraph.length > BLOCK_MAX) throw new Error(`${field} has a paragraph over ${BLOCK_MAX} characters; split it into shorter paragraphs`);
            if (current && current.length + 2 + paragraph.length > BLOCK_MAX) {
                blocks.push(current);
                current = "";
            }
            current = current ? `${current}\n\n${paragraph}` : paragraph;
        }
        blocks.push(current);
    }
    if (!blocks.length || blocks.length > max) throw new Error(`${field} must have 1-${max} blocks of at most ${BLOCK_MAX} characters`);
    return blocks.map((markdown) => ({ type: "TEXT", markdown }));
}

/**
 * Tính biểu thức model ghi kèm đáp số NUMERIC: số, + - * / ^ ( ), sqrt(), pi (nhận cả × ÷ : ** π); `code`: thêm // % mod int() floor() kiểu Python. Sai cú pháp → throw.
 * Lựa chọn trắc nghiệm, cặp nối không bật `code`: "50% (1/2)" không phải phép chia lấy dư.
 * Model flash hay lập phép tính đúng nhưng tính sai kết quả; đáp số sai thì học sinh làm đúng bị chấm sai.
 */
export function evalArithmetic(expression: string, code = false): number {
    const op = code ? null : /\/\/|%|(?<![a-z])(?:mod|int|floor)(?![a-z])/i.exec(expression);
    if (op) throw new Error(`has an unexpected "${op[0]}"`);
    const tokens =
        expression.replace(/\*\*/g, "^").replace(/[×·]/g, "*").replace(/[÷:]/g, "/").replace(/−/g, "-").replace(/π/g, "pi")
            .replace(/(\d)\s*x\s*(?=\d)/gi, "$1*")
            .replace(/\\%/g, "%")
            .match(/\d+(?:\.\d+)?|[a-z]+|\/\/|\S/gi) ?? [];
    let i = 0;
    const next = (t: string) => (tokens[i]?.toLowerCase() === t ? (i++, true) : false);
    const sum = (): number => {
        let v = product();
        for (;;) {
            if (next("+")) v += product();
            else if (next("-")) v -= product();
            else return v;
        }
    };
    const product = (): number => {
        let v = unary();
        for (;;) {
            if (next("*")) v *= unary();
            else if (next("/")) v /= unary();
            // Tin học: chia nguyên, chia lấy dư kiểu Python (prod 27/12: đề luyện "//" và "%" ra 422 4/4 lượt).
            else if (next("//")) v = Math.floor(v / unary());
            else if (next("%") || next("mod")) v = modulo(v, unary());
            else return v;
        }
    };
    const modulo = (a: number, b: number) => ((a % b) + b) % b;
    const unary = (): number => (next("-") ? -unary() : next("+") ? unary() : power());
    const power = (): number => {
        const base = primary();
        return next("^") ? base ** unary() : base;
    };
    const primary = (): number => {
        if (next("pi")) return Math.PI;
        const fn = (["sqrt", "floor", "int", "mod"] as const).find((f) => next(f));
        if (next("(")) {
            let v = sum();
            if (fn === "mod") {
                if (!next(",")) throw new Error('needs two numbers in mod(a, b)');
                v = modulo(v, sum());
            }
            if (!next(")")) throw new Error("is missing a closing parenthesis");
            return fn === "sqrt" ? Math.sqrt(v) : fn === "floor" ? Math.floor(v) : fn === "int" ? Math.trunc(v) : v;
        }
        const t = tokens[i++];
        if (!fn && t && /^\d/.test(t)) return Number(t);
        throw new Error(t ? `has an unexpected "${t}"` : "ends too early");
    };
    const value = sum();
    if (i < tokens.length) throw new Error(`has an unexpected "${tokens[i]}"`);
    if (!Number.isFinite(value)) throw new Error("is not a finite number");
    return value;
}

/** Giá trị của lựa chọn MCQ chỉ gồm số và phép tính ("$3 \times 4$" → 12); có chữ hay không tính được thì null. */
export function mathValue(text: string, decimalComma = false): number | null {
    let e = text.replace(/\$/g, "").replace(/\\[dt]?frac\{([^{}]+)\}\{([^{}]+)\}/g, "($1)/($2)").replace(/\\times/g, "×").replace(/\\cdot/g, "·").replace(/\\div/g, "÷").replace(/\\left|\\right/g, "");
    // Bài tiếng Việt viết "2,5" (sách Việt dùng dấu phẩy thập phân); tiếng Anh "1,000" là tách hàng nghìn nên không đổi.
    if (decimalComma) e = e.replace(/(\d)\.(?=\d{3}(?!\d))/g, "$1").replace(/(\d),(\d)/g, "$1.$2");
    if (!/\d/.test(e)) return null;
    try {
        return evalArithmetic(e);
    } catch {
        return null;
    }
}
// Cụm "$…$" có ô {{n}} và trông như công thức: bỏ lệnh \…, \text{…} và ô trống thì không còn từ ≥ 2 chữ cái ("$5 for {{1}} and $3" là tiền đô).
const looksMathWithBlank = (p: string) => /\{\{\d+\}\}/.test(p) && !/\p{L}{2,}/u.test(p.replace(/\\text\{[^{}]*\}|\\[a-zA-Z]+|\{\{\d+\}\}|(?<!\p{L})(?:sin|cos|tan|cot|log|ln|d[xyt]|(?!VND|USD|EUR|GBP|JPY|CNY|KRW|THB|SGD|AUD)\p{Lu}{2,4})(?!\p{L})/gu, ""));
/** Các cụm công thức chứa ô trống; số dấu $ lẻ (có thể là tiền đô) thì không đoán. */
export const blankInMath = (text: string) => text.split("$").filter((p, i, all) => all.length % 2 === 1 && i % 2 === 1 && looksMathWithBlank(p));
/**
 * Ô trống nằm trong công thức ("$2 \times {{1}}$", web prod 08/12): app vẽ công thức và ô trống riêng nên dễ hiện "$2 \times" thô.
 * Đổi cụm đó thành chữ thường khi chỉ có lệnh đơn giản; còn lệnh khác (\frac, mũ…) thì giữ để luật kiểm bắt model viết lại.
 */
export function unmathBlanks(raw: string, language: string, maths = false): string {
    // "$$ 3/7 + 2/7 = \\frac{{1}}{7} $$" (đo 27/12: 4/72 bài): cụm khối có ô trống xử như cụm trong dòng.
    const text = dollarMath(raw).replace(/\$\$([^$]+)\$\$/g, (span, p: string) => (/\{\{\d+\}\}/.test(p) ? `$${p}$` : span));
    const parts = text.split("$");
    const clean = (x: string) => (maths ? unmathLines(x, language) : x);
    if (parts.length % 2 === 0) return clean(text);
    return clean(parts.map((p, i) => {
        if (i % 2 === 0) return p;
        const plain = p.replace(/\\text\{([^{}]*)\}/g, "$1").replace(/\\times/g, "×").replace(/\\div/g, language === "vi" ? ":" : "÷").replace(/\\cdot/g, "·").replace(/\\left|\\right/g, "").replace(/\s+/g, " ").trim();
        if (!looksMathWithBlank(p)) return `$${p}$`;
        if (!/[\\{}^_]/.test(plain.replace(/\{\{\d+\}\}/g, ""))) return plain;
        // "\\frac{{{1}}}{{{2}}}", "\\frac{{1}}{{2}}": ô trống thành một ký tự lạ để đổi như một chữ, đổi xong trả lại.
        const shown = latexToPlain(p.replace(/\{\{(\d+)\}\}/g, (_, n: string) => String.fromCodePoint(0xe000 + Number(n))));
        return shown === null ? `$${p}$` : (language === "vi" ? shown.replace(/÷/g, ":") : shown).replace(/[\ue000-\uf8ff]/g, (ch) => `{{${ch.codePointAt(0)! - 0xe000}}}`);
    }).join(""));
}
/** Mã LaTeX trần còn lại trên dòng có ô trống ("\\(2/3 × 9/4 = \\frac{{1}}" thiếu mẫu, thiếu "\\)"; đo 27/12): đổi ký hiệu đổi được, bỏ dấu mở công thức. Chỉ môn Toán, khoa học: môn khác dấu "\\" là code, đường dẫn. */
function unmathLines(text: string, language: string): string {
    return text.replace(/[^\n]+/g, (line) => {
        if (!/\\/.test(line) || !/\{\{\d+\}\}/.test(line) || /`|\\[dwsbDWSBnt"'](?![a-zA-Z])/.test(line)) return line;
        const plainPart = (part: string) => {
            const marked = part.replace(/(\\[dt]?frac)\{\{([^{}\d][^{}]*)\}\}/g, "$1{$2}").replace(/\{\{(\d+)\}\}/g, (_, n: string) => String.fromCodePoint(0xe000 + Number(n))).replace(/\\[()[\]]/g, "");
            const shown = displayPlain(marked.replace(/\\[dt]?frac(?=[\ue000-\uf8ff](?!\s*[{\ue000-\uf8ff]))/g, "")).replace(/\\[,;:! ]/g, " ");
            return (language === "vi" ? shown.replace(/÷/g, ":") : shown).replace(/[\ue000-\uf8ff]/g, (ch) => `{{${ch.codePointAt(0)! - 0xe000}}}`);
        };
        // Cụm $…$ không có ô trống đã có bước đổi riêng (displayPlain).
        const parts = line.split("$");
        return parts.map((part, i) => (parts.length % 2 === 1 && i % 2 === 1 ? part : /\\/.test(part) ? plainPart(part) : part)).join("$");
    });
}
/** Đổi số cuối của lựa chọn (±1, ±2, +3, bỏ qua số trong `avoid`) tới khi giá trị khác mọi giá trị trong `taken`; không được thì null. */
export function shiftLastNumber(text: string, taken: number[], avoid: number[] = []): { text: string; value: number } | null {
    const m = /\d+(?!.*\d)/s.exec(text);
    if (!m) return null;
    for (const d of [1, -1, 2, -2, 3]) {
        const n = Number(m[0]) + d;
        if (n < 0 || avoid.includes(n)) continue;
        const next = text.slice(0, m.index) + n + text.slice(m.index + m[0].length);
        const value = mathValue(next);
        if (value !== null && !taken.some((v) => Math.abs(v - value) < 1e-9)) return { text: next, value };
    }
    return null;
}

/**
 * Số của một lựa chọn MCQ: công thức ("$3 \times 4$" → 12) hoặc số kèm đơn vị ("360 cái bút", "25.000 đồng", "$1,250", "28,27 cm²").
 * Giờ, tỉ số ("8:15", "3:4") và số ghép ("3 giờ 15 phút") → null: không so được với một phép tính.
 */
export function optionNumber(text: string, vi: boolean): number | null {
    const t = (vi ? text : text.replace(/(\d),(?=\d{3}(?!\d))/g, "$1")).replace(/−/g, "-");
    if (/\d:\d/.test(t)) return null;
    // Đơn vị viết bằng LaTeX ("864 $m^2$", "$1035 \text{ m}^2$", eval 12/12) → chữ thường trước khi tách số.
    const bare = t.replace(/\$/g, "").replace(/\\text\{([^{}]*)\}/g, "$1").replace(/(\p{L}\s*)\^\{?\d\}?/gu, "$1");
    const unit = /^\s*(-?\d[\d.,]*)\s*[\p{L}%°][\p{L}\p{M}%°²³\s./]*$/u.exec(bare);
    return mathValue(t, vi) ?? (unit ? mathValue(unit[1]!, vi) : null);
}
// Phép tính model ghi: model hay ghi cả kết quả ("24 * 15 = 360", "375 = 25 * 15") hoặc tên ẩn ("x = 24 * 15") → lấy vế có phép tính,
// không có thì vế đầu tính được (review 12/12: lấy vế "375" thì bỏ qua cả kiểm đáp án lẫn kiểm số lạ).
const calculation = (e: string) => {
    const sides = e.split("=").filter((p) => mathValue(p) !== null);
    return sides.find((p) => /\d\s*[-+*/^×÷:·x]\s*[\d(]|\)\s*[-+*/^×÷:·]|sqrt|pi|π/i.test(p)) ?? sides[0] ?? null;
};
const sameNumber = (a: number, b: number) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b));
/**
 * Giá trị phép tính model ghi. Đề ghi "π = 3,14" (sách Việt) thì π lấy 3,14; bài tiếng Việt còn đọc "1.200" là 1200 (model chép số trong đề
 * vào phép tính, review 12/12).
 */
function expressionValues(expression: string, question: string, vi: boolean): number[] {
    // Sách dùng π = 3,14 hoặc 22/7 dù đề không ghi (review 13/12: "314 cm²", "154 cm²" là đáp án đúng).
    const forms = /pi|π/i.test(expression) ? [expression, expression.replace(/pi|π/gi, "(3.14)"), expression.replace(/pi|π/gi, "(22/7)")] : [expression];
    return forms.flatMap((e) => [mathValue(e), vi ? mathValue(e, true) : null]).filter((v): v is number => v !== null);
}
/** Các cách đọc số của một lựa chọn: bài tiếng Việt có khi ghi "0.125" (chấm thập phân); "25%" còn là 0,25. */
function optionValues(text: string, vi: boolean): number[] {
    const values = [optionNumber(text, vi), vi && /\d\.\d{3}(?!\d)/.test(text) ? optionNumber(text, false) : null].filter((v): v is number => v !== null);
    return text.includes("%") ? [...values, ...values.map((v) => v / 100)] : values;
}
// Đề bắt làm tròn hay hỏi số nguyên ít nhất/nhiều nhất ("cần ít nhất mấy xe"): lựa chọn số nguyên được là kết quả làm tròn lên/xuống.
// "khoảng cách", "hình tròn", "ước chung", "playground" không phải lời dặn làm tròn (review 13/12).
const ROUNDING = /(?<!\p{L})(?:làm\s+tròn|tính\s+tròn|ít\s+nhất|tối\s+thiểu|nhiều\s+nhất|tối\s+đa|xấp\s+xỉ|khoảng(?!\s+cách)|chừng|ước\s+(?:lượng|tính)|round(?:ed|ing)?|at\s+least|at\s+most|nearest|approximately|roughly|about\s+how|estimate[ds]?)(?!\p{L})/iu;
/**
 * Lựa chọn đánh dấu đúng của MCQ sai so với phép tính (lỗi cứng). Eval đề thi 12/12: "24 hộp × 15" đánh dấu 375, "Tính giá trị của biểu
 * thức $25 \times 14$" đánh dấu 340 dù lời giải tính đúng. Model ghi `answer_expression` (phép tính ra đáp án đúng) → server tự tính, so với
 * lựa chọn đánh dấu đúng (làm tròn theo số chữ số lựa chọn ghi). Đáp án không phải một số, hay phép tính không đọc được → không so.
 * Không có phép tính thì còn cách cũ: câu hỏi thẳng kết quả của đúng một cụm "$…$" (eval 08/12: "$28 + 5$ là bao nhiêu?" đánh dấu 32).
 */
const SCALE_UNIT = /(?<!\p{L})(?:[kcmd]?m|[km]?g|tấn|tạ|yến|[cmd]?l|lít|ha|nghìn|ngàn|triệu|tỷ|tỉ|thousand|million|billion)(?!\p{L})/iu;
function wrongMcqAnswer(c: C, vi: boolean): { message: string; soft: boolean } | null {
    const question = (c.prompt as { markdown: string }[]).map((b) => b.markdown).join(" ");
    const options = (c.options as { text: string; correct: boolean }[]).map((o) => ({ ...o, values: optionValues(o.text, vi), value: optionNumber(o.text, vi) }));
    const right = options.find((o) => o.correct)!;
    const expression = typeof c.answer_expression === "string" ? calculation(c.answer_expression) : null;
    const computed = expression === null ? [] : expressionValues(expression, question, vi);
    if (!c.multiple && right.values.length && computed.length) {
        const equal = (o: { values: number[] }) => o.values.some((r) => computed.some((v) => sameNumber(v, r)));
        // Một số đứng riêng ("12") là số đọc thẳng, không phải phép tính: "Số nào là số chẵn?" vẫn có thể có hai đáp án.
        const confirmed = () => {
            if ((expression!.match(/\d+(?:\.\d+)?/g) ?? []).length >= 2) computedMcq.add(c);
            return null;
        };
        // Xét lựa chọn đánh dấu đúng trước: hai lựa chọn cùng giá trị ("3 × 4", "4 × 3") thì kết quả không phụ thuộc thứ tự xáo (review 12/12).
        if (equal(right)) return confirmed();
        // Lựa chọn ghi kết quả đã làm tròn theo số chữ số nó ghi (28,27 cho 28,274…); tới số nguyên thì đề phải nói làm tròn/ít nhất/nhiều nhất.
        const rounding = ROUNDING.test(question);
        const rounded = right.values.some((r) => {
            const decimals = (String(r).split(".")[1] ?? "").length;
            if (decimals === 0 && !rounding) return false;
            return computed.some((v) => Math.abs(v - r) <= 0.5 * 10 ** -decimals + 1e-9 * Math.max(1, Math.abs(r)) || (decimals === 0 && (r === Math.ceil(v - 1e-9) || r === Math.floor(v + 1e-9))));
        });
        const other = options.find((o) => !o.correct && equal(o));
        if (rounded && (!other || rounding)) return confirmed();
        const shown = `answer_expression "${String(c.answer_expression).trim()}" equals ${[...new Set(computed.map((v) => +v.toPrecision(12)))].join(" or ")}`;
        if (other) return { soft: false, message: `${shown}, which is the option "${other.text}", but "${right.text}" is marked correct; check the calculation against the question again, then mark only the option equal to its result as correct and make the explanation agree` };
        const message = `${shown}, but the option marked correct is "${right.text}" and no option has that value; work the calculation out again step by step, make exactly one option equal to the result (in the unit the options use), mark only it correct and make the explanation agree`;
        // Lệch đúng 10, 100, 1000… lần, cùng dấu, lựa chọn ghi đơn vị đo/tiền → thường là ghi đơn vị khác (1,5 m cho 150 cm) → lỗi mềm.
        // Còn lại là tính sai → lỗi cứng (review 13/12: 40 cho 8 × 5 : 2, "2 °C" cho 3 − 5, "100 viên" cho 125 × 8).
        const scaled = SCALE_UNIT.test(right.text) && right.values.some((r) => computed.some((v) => v * r > 0 && Math.abs(Math.log10(r / v)) > 0.5 && Math.abs(Math.log10(r / v) - Math.round(Math.log10(r / v))) < 1e-9));
        return { soft: scaled, message };
    }
    const sums = [...question.matchAll(/\$([^$]+)\$/g)].map((m) => m[1]!.replace(/=\s*\?*\s*$/, "")).filter((e) => /[+\-−×÷:*/]|\\times|\\div|\\cdot/.test(e.replace(/^\s*-/, "")));
    const direct = /kết quả|bằng bao nhiêu|là bao nhiêu|tính|giá trị|result|what is|equal|calculate|compute|evaluate|work out/i.test(question) && !/lớn|bé|nhỏ|gần|không|greater|less|small|large|close|near|not/i.test(question);
    const value = sums.length === 1 && direct ? mathValue(sums[0]!, vi) : null;
    if (value !== null && options.every((o) => o.value !== null) && options.some((o) => sameNumber(value, o.value!)) && !options.some((o) => o.correct && sameNumber(value, o.value!))) {
        return { soft: false, message: `$${sums[0]}$ equals ${value}, but the option marked correct has another value; mark the option equal to ${value} as the only correct one and make the explanation agree` };
    }
    return null;
}
// Số phép tính được dùng dù đề không ghi: nửa, chu vi/diện tích, đổi đơn vị, phần trăm, số pi.
const COMMON_NUMBERS = [0.5, 1, 2, 3, 4, 7, 10, 12, 24, 60, 100, 365, 1000, 3600, 3.14];
// Số viết bằng chữ trong đề ("năm quả táo", "a dozen eggs") cũng tính là đề có ghi.
const NUMBER_WORDS: Record<string, number> = {
    một: 1, hai: 2, ba: 3, bốn: 4, tư: 4, năm: 5, sáu: 6, bảy: 7, tám: 8, chín: 9, mười: 10, chục: 10, trăm: 100, nghìn: 1000, ngàn: 1000,
    one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, dozen: 12, hundred: 100, thousand: 1000,
};
/**
 * Số trong phép tính MCQ/NUMERIC mà đề (và tài liệu) không có: model lập phép tính cho một đề khác (eval 12/12: đề "24 hộp", đáp án 375 = 25 × 15)
 * → lỗi mềm, làm lại 1 lần. Phép tính dưới 2 số là số đọc thẳng (năm 1945, nhiệt độ sôi 100) → không xét.
 */
export function strayNumber(c: C, source: string | null | undefined, vi: boolean): number | null {
    const expression = typeof c.answer_expression === "string" ? calculation(c.answer_expression) : null;
    // Bài tiếng Việt: model chép "1.200" của đề vào phép tính → đọc cả 1,2 lẫn 1200.
    const used = (expression?.match(/\d+(?:\.\d+)?/g) ?? []).map((n) => [Number(n), ...(vi && /\.\d{3}$/.test(n) ? [Number(n.replace(".", ""))] : [])]);
    if (used.length < 2) return null;
    const text = [...(c.prompt as { markdown: string }[]).map((b) => b.markdown), source ?? ""].join(" ").normalize("NFC");
    const emojiNumbers = emojiStats(text).runs.filter((run) => run.count >= 2).map((run) => run.count);
    const given = [...COMMON_NUMBERS, ...numbersIn(text, vi), ...emojiNumbers, ...(text.toLowerCase().match(/\p{L}+/gu) ?? []).flatMap((w) => NUMBER_WORDS[w] ?? [])];
    return used.find((readings) => !readings.some((n) => given.some((g) => sameNumber(n, g))))?.[0] ?? null;
}
// Chủ đề "Nhân với số có ba chữ số" mà câu EASY ra 123 × 4 (prod 26/12: 5/5 lượt; dặn prompt 2 lần vẫn chập chờn).
const SKILL_TOPIC = /(nhân với|chia cho|multiply(?:ing)? by|divid(?:e|ing) by)\s+(?:một\s+|a\s+)?(?:số\s+có\s+)?(hai|ba|bốn|two|three|four|[234])(?:\s+chữ\s+số|-digit)/giu;
const SKILL_DIGITS: Record<string, number> = { hai: 2, ba: 3, bốn: 4, two: 2, three: 3, four: 4, "2": 2, "3": 3, "4": 4 };
// Số bên phải đọc bằng lookahead để "123 × 4 × 5" có đủ hai cặp; chỉ tính phần nguyên.
const MUL_PAIR = /(?<![\d.,])(\d+)(?:[.,]\d+)?\s*[×x*·]\s*(?=(\d+))/g;
const DIV_PAIR = /(?<![\d.,])(\d+)(?:[.,]\d+)?\s*[:÷/]\s*(?=(\d+))/g;
/** Chủ đề nêu "nhân với/chia cho số có N chữ số" mà phép tính có cặp số nhưng không cặp nào đúng kỹ năng đó: trả câu nhắc (lỗi mềm), không thì null. */
export function offSkill(c: C, topic: string | null | undefined, vi: boolean): string | null {
    if (typeof c.answer_expression !== "string") return null;
    // Bài tiếng Việt: model chép "1.163" (nghìn) của đề vào phép tính; đề viết "\times".
    const plain = (text: string) => (vi ? text.replace(/(\d)\.(?=\d{3}(?!\d))/g, "$1") : text).replace(/\\times|\\cdot/g, "×").replace(/\\div/g, "÷");
    const question = plain(((c.prompt ?? []) as { markdown: string }[]).map((b) => b.markdown).join(" "));
    const expression = plain(c.answer_expression);
    const size = (d: string) => d.replace(/^0+(?=\d)/, "").length;
    let miss: string | null = null;
    // Chủ đề nêu nhiều kỹ năng ("Luyện tập chung: nhân với số có hai chữ số, nhân với số có ba chữ số"): đúng một kỹ năng là đủ.
    for (const m of topic?.normalize("NFC").matchAll(SKILL_TOPIC) ?? []) {
        const n = SKILL_DIGITS[m[2]!.toLowerCase()]!;
        const times = /^(nhân|multiply)/iu.test(m[1]!);
        const pairs = (text: string) => [...text.matchAll(times ? MUL_PAIR : DIV_PAIR)];
        // Nhân: thừa số nhỏ hơn phải có đúng N chữ số (4 × 12 vẫn là nhân với số một chữ số); chia: số chia có đúng N chữ số.
        const fits = ([, a, b]: RegExpExecArray) => (times ? Math.min(size(a!), size(b!)) : size(b!)) === n;
        const used = pairs(expression);
        // Không có cặp nào (25 × (10 + 3)) thì không đoán.
        if (!used.length) continue;
        // Câu hỏi tích riêng: đề ghi 164 × 123, phép tính là 164 × 3. Bài chia không cần (một bước chia vẫn giữ số chia), mà ":" "/" trong đề còn là giờ, ngày.
        if (used.some(fits) || (times && pairs(question).some(fits))) return null;
        // Nêu đúng cặp số model viết: câu nhắc chung chung ("không có phép nhân với số 3 chữ số") lượt làm lại vẫn ra 145 × 2.
        const [, a, b] = used[0]!;
        miss ??= times
            ? `the topic is "${m[0]}", but ${a} × ${b} multiplies by a ${Math.min(size(a!), size(b!))}-digit number: in this skill both numbers you multiply have at least ${n} digits and one has exactly ${n}, at every difficulty (for EASY, small ${n}-digit numbers). Change the numbers, then make the options and the explanation agree`
            : `the topic is "${m[0]}", but ${a} : ${b} divides by a ${size(b!)}-digit number: in this skill the divisor has exactly ${n} digits, at every difficulty (for EASY, a small ${n}-digit divisor). Change the numbers, then make the options and the explanation agree`;
    }
    return miss;
}
// Bài tiếng Việt: "1.200" là 1200, "2,5" là 2,5; tiếng Anh: "1,200" là 1200.
const numbersIn = (text: string, vi: boolean) =>
    (text.match(/\d+(?:[.,]\d+)*/g) ?? []).map((n) => Number(vi ? n.replace(/\.(?=\d{3}(?!\d))/g, "").replace(",", ".") : n.replace(/,(?=\d{3}(?!\d))/g, "")));

const EMOJI_TOKEN = /\p{Regional_Indicator}{2}|\p{Extended_Pictographic}[\u{1F3FB}-\u{1F3FF}]?\uFE0F?(?:\u200D\p{Extended_Pictographic}[\u{1F3FB}-\u{1F3FF}]?\uFE0F?)*/gu;
/** Bỏ emoji khỏi chữ (tên bài, đọc to): cả cờ, màu da, keycap. */
export const stripEmoji = (text: string) => text.replace(EMOJI_TOKEN, " ").replace(/\uFE0F|\u200D|\u20E3/gu, "");
export type EmojiStats = { count: number; maxRun: number; runs: { emoji: string; count: number }[] };
/** Nhóm emoji liền nhau giống hệt nhau thành một lần dùng, đồng thời giữ độ dài để nhận dạng số đếm. */
export function emojiStats(text: string): EmojiStats {
    const runs: EmojiStats["runs"] = [];
    let end = -1;
    for (const match of text.matchAll(EMOJI_TOKEN)) {
        const emoji = match[0];
        const at = match.index;
        const last = runs.at(-1);
        if (last && at === end && last.emoji.replace(/\uFE0F/g, "") === emoji.replace(/\uFE0F/g, "")) last.count++;
        else runs.push({ emoji, count: 1 });
        end = at + emoji.length;
    }
    return { count: runs.length, maxRun: Math.max(0, ...runs.map((run) => run.count)), runs };
}

/**
 * Emoji 12.1 trở đi (từ cuối 2019): Windows 10, Android ≤ 10 (chỉ tới Emoji 12.0) và iOS < 13.2 (12.1) / < 14.2 (13.0+) hiện ô vuông, emoji ghép mới hiện tách đôi
 * (🐻‍❄️ thành 🐻❄️, bé đếm sai)
 * (icon-battery 24/12: 🪿 ngỗng, 🪼 sứa, 🪨 hòn đá). Theo emoji-data: khối 1FA70–1FAFF chỉ 16 mã có từ 12.0, vài mã lẻ ở khối khác, chuỗi ghép mới
 * (người 🧑‍…, màu/hiệu ứng ghép sau ZWJ, 🧔/🤵/👰 kèm giới tính), 🤝 có màu da (14.0), ⚧ (13.0). Đối chiếu đủ emoji-test.txt 16.0 (review 25/12): không bắt nhầm emoji ≤ 12.0.
 */
const NEW_EMOJI = new RegExp(
    String.raw`(?![\u{1FA70}-\u{1FA73}\u{1FA78}-\u{1FA7A}\u{1FA80}-\u{1FA82}\u{1FA90}-\u{1FA95}])[\u{1FA70}-\u{1FAFF}]` +
        String.raw`|[\u{1F90C}\u{1F972}\u{1F977}-\u{1F979}\u{1F9A3}\u{1F9A4}\u{1F9AB}-\u{1F9AD}\u{1F9CB}\u{1F9CC}\u{1F6D6}-\u{1F6D8}\u{1F6DC}-\u{1F6DF}\u{1F6FB}\u{1F6FC}\u{1F7F0}]` +
        String.raw`|\u{1F9D1}[\u{1F3FB}-\u{1F3FF}]?\u200D(?!\u{1F91D})` +
        String.raw`|\u200D[\u2B1B\u{1F7E9}\u{1F7EB}\u2744\u{1F525}\u{1FA79}\u{1F4A8}\u{1F4AB}\u{1F32B}\u27A1\u2194\u2195\u{1F4A5}\u{1F37C}\u{1F384}\u26A7]` +
        String.raw`|[\u{1F9D4}\u{1F935}\u{1F470}][\u{1F3FB}-\u{1F3FF}]?\u200D[\u2640\u2642]` +
        String.raw`|\u{1F91D}[\u{1F3FB}-\u{1F3FF}]|\u26A7`,
    "u",
);

function stringFields(value: unknown): string[] {
    if (typeof value === "string") return [value];
    if (Array.isArray(value)) return value.flatMap(stringFields);
    if (value && typeof value === "object") return Object.values(value).flatMap(stringFields);
    return [];
}

/** Luật trình bày là lỗi mềm để lượt thử lại có thể sửa emoji thừa hoặc emoji trong đáp án nhập. */
export function emojiProblem(type: SupportedType, content: C): string | null {
    const fresh = stringFields(content).flatMap((field) => field.match(EMOJI_TOKEN) ?? []).find((emoji) => NEW_EMOJI.test(emoji));
    // Báo chung với lỗi trình bày khác: lượt làm lại chỉ nhận một lời nhắn, sửa mỗi emoji mới thì bài dự phòng (lượt đầu) vẫn còn lỗi kia (review 25/12).
    const problems = [
        fresh && `${fresh} is a new emoji (added in late 2019 or later): Windows 10 and older phones show it as an empty box. Use no emoji for that thing (an emoji must show exactly that thing, never a look-alike); in a counting row use 🔵 instead`,
        layoutProblem(type, content),
    ].filter(Boolean);
    return problems.length ? problems.join("; also ") : null;
}
const NO_GAP_TASK = /\bcomplete (?:the|this|each) (?:sentence|question|text|line|dialogue|conversation)|\bchoose the (?:correct|best|right) (?:words?|question|form) to (?:make|start|begin|ask|finish)\b(?![^.:?!\n]* (?:of|with|pattern)\b)|\bto complete it\b|(?<!\p{L})(?:hoàn thành câu|điền[^.?!\n]{0,40}(?:chỗ|ô) trống)/iu;
function layoutProblem(type: SupportedType, content: C): string | null {
    const fields = stringFields(content);
    // Mọi đáp án học sinh gõ (FILL_BLANK, câu điền của PASSAGE…) nằm ở "answers"/"answer".
    const typed = (value: unknown, key = ""): string[] => typeof value === "string" ? (key === "answers" || key === "answer" ? [value] : [])
        : Array.isArray(value) ? value.flatMap((item) => typed(item, key))
        : value && typeof value === "object" ? Object.entries(value).flatMap(([k, v]) => typed(v, k)) : [];
    if (typed(content).some((answer) => emojiStats(answer).count)) return "do not put emoji in answers the learner must type";
    if (fields.some((field) => emojiStats(field).maxRun > 10)) return "never use more than 10 identical emoji in a row";
    if (fields.some((field) => emojiStats(field).count > 6)) return "use fewer emoji: at most 1-2 per question or option list and a few per theory block; do not decorate every line";
    const options = Array.isArray(content.options) ? (content.options as { text?: unknown }[]).map((o) => String(o?.text ?? "")) : [];
    if (options.reduce((sum, text) => sum + emojiStats(text).count, 0) > 4) return "use at most 1-2 emoji in the whole option list";
    // Thẻ (câu ví dụ "two cats 🐱🐱"), bài code và lời giải (vẽ cả kết quả) không xét hàng icon đếm.
    if (["FLASHCARD", "CODE_TEXT", "CODE_GRID", "APP_BUILDER", "BLOCK_STAGE", "BLOCK_JR"].includes(type)) return null;
    // Đáp án đúng cũng là số đề cho: hình đếm thường chính là đáp án ("🍎🍎🍎🍎🍎 How many apples? {{1}}").
    const answers = [...typed(content), ...options.filter((_, i) => (content.options as { correct?: unknown }[])[i]?.correct === true), ...(typeof content.answer === "number" ? [String(content.answer)] : [])];
    for (const field of stringFields({ ...content, explanation: null })) {
        const problem = countingRowProblem(field, type !== "CONTENT", answers);
        if (problem) return problem;
    }
    // Đề MCQ có hàng hình rời, mỗi lựa chọn một hình ("🏃‍♂️ 📚 🐶" cho "sách / đi / mèo"): hình không gắn với chữ nên hay sai vật (prod 26/12: 7/7 câu "Từ chỉ hoạt động", 4/7 sai vật).
    // Chỉ tính emoji dùng đúng một lần trong đề, đứng liền nhau (chỉ cách bởi khoảng trắng, dấu phân cách "|", ",", "/", "-", "•", ngoặc): hình đếm lặp lại không tính, emoji đứng đầu từng câu ("🌸 Bông hoa rất đẹp.") cũng không.
    // Xét sau hàng đếm để không che lỗi đếm sai số. shortcut: chuỗi mũi tên khác hướng ("➡️ ⬆️ ⬅️") cũng bị bắt (lỗi mềm), gặp ở bài lập trình thì bỏ mũi tên khỏi luật.
    if (type === "MCQ") {
        const question = (Array.isArray(content.prompt) ? content.prompt as { markdown?: unknown }[] : []).map((b) => String(b?.markdown ?? "")).join("\n");
        // "Choose the correct word to complete the sentence: Yesterday, I went to the park" (26/12): câu cần điền không chừa chỗ trống nên in luôn đáp án.
        // Đáp án phải có chữ cái: "5 + ? = 10" (đáp án 5), "$4 \times \ldots = 16$" có sẵn số đó ở vế khác. "She (like / likes) apples" thì chỗ chọn đã nằm trong ngoặc.
        if (NO_GAP_TASK.test(question) && !/(?:\\?_){2,}|\.{3,}|…|\[\s*\]|\(\s*\)|□|\([^()\n]*\/[^()\n]*\)/u.test(question) && answers.some((a) => /\p{L}/u.test(a) && a.split(/\s+\/\s+/).every((part) => words(question).includes(words(part))))) {
            return "the sentence to complete has no gap, so it already shows the answer; write ______ in place of the missing word";
        }
        const tokens = [...question.matchAll(EMOJI_TOKEN)].map((m) => ({ kind: sameEmoji(m[0]), start: m.index!, end: m.index! + m[0].length }));
        const uses = new Map<string, number>();
        for (const t of tokens) uses.set(t.kind, (uses.get(t.kind) ?? 0) + 1);
        let row = 0;
        for (const [i, t] of tokens.entries()) {
            const joined = i > 0 && /^[\s|,;/•·()*-]*$/u.test(question.slice(tokens[i - 1]!.end, t.start));
            row = uses.get(t.kind) === 1 ? (joined ? row : 0) + 1 : joined ? row : 0;
            if (row > 2) return "never put a row of different emoji in the question, one for each option: the options are shown under it as words; use at most 1-2 emoji, each next to the word it shows";
        }
    }
    return null;
}

const sameEmoji = (e: string) => e.replace(/\uFE0F/g, "");
const ICON = String.raw`\p{Extended_Pictographic}[\u{1F3FB}-\u{1F3FF}]?\uFE0F?`;
/** Hàng icon đếm: ≥ 2 icon giống nhau liền nhau. */
const rowRuns = (line: string) => emojiStats(line).runs.filter((run) => run.count >= 2);
/** Dòng hình: có icon, không có chữ, kể cả dòng 1 icon ("🍎", "**1** 🍎"); nhãn ngắn trước dấu hai chấm được ("Ví dụ: 🍎🍎 + 🍎 = ?"). */
const pictureLine = (line: string) => emojiStats(line).count > 0 && !/\p{L}/u.test(stripEmoji(line).replace(/^[^:.?!\n]{0,24}:/u, ""));
// Icon đứng cuối vế câu ("… quả cam 🍊🍊🍊."); icon thay danh từ ("How many 🍎 are there?", "Có bao nhiêu 🍎?") không tính.
const TRAILING_ICONS = new RegExp(String.raw`(?<!(?:how many|bao nhiêu|bao nhieu|mấy|may)[ \t]*|${ICON}[ \t]*)[ \t]*((?:(?:${EMOJI_TOKEN.source})[ \t]*)+)(?=[.,!?;]|$)`, "giu");
/**
 * Đã có dòng hình thì icon đếm lặp lại cuối câu là thừa (tester 21/12: bé đếm 10 + 1 ngôi sao): xoá khỏi câu, giữ dòng hình.
 * Icon xoá đi mà đứng thay tên vật ngay sau số ("Có 12 chiếc 🍪." → "Có 12 chiếc.", prod 25/12) thì ghi vào `nouns` để báo lỗi mềm.
 */
export function dropSentenceCounters(text: string, nouns: string[] = []): string {
    // Hàng > 10 icon giống nhau (đề "11 khối", model vẽ liền 11) → nhóm 10, cả ở dòng có chữ ("🍒×20 chia đều vào 2 đĩa", prod 25/12).
    const lines = text.split("\n").map((line) => line.replace(new RegExp(String.raw`(${ICON})\1{10,}`, "gu"), (run) => run.match(new RegExp(String.raw`(?:${ICON}){1,10}`, "gu"))!.join(" ")));
    const picture = lines.map(pictureLine);
    const counting = new Set(lines.filter((_, i) => picture[i]).flatMap((line) => rowRuns(line).map((run) => sameEmoji(run.emoji))));
    if (!counting.size) return lines.join("\n");
    return lines.map((line, i) => picture[i]
        // Gạch nối "-" giữa hai hàng hình nhỏ quá, bé dễ đếm gộp (tester 21/12) → dấu trừ "−".
        ? line.replace(new RegExp(String.raw`(?<=${ICON})[ \t]*-[ \t]*(?=\p{Extended_Pictographic})`, "gu"), " − ")
        : inlineCounters(line, counting).replace(TRAILING_ICONS, (m, icons: string, at: number, whole: string) => {
            if (!(icons.match(EMOJI_TOKEN) ?? []).every((e) => counting.has(sameEmoji(e)))) return m;
            const before = /(?:\d+|\{\{\d+\}\})\**(?:[ \t]+(\p{L}+))?[ \t]*$/u.exec(whole.slice(0, at));
            if (before && (!before[1] || CLASSIFIERS.has(before[1].toLowerCase()))) nouns.push(`${before[0].replace(/\*/g, "").trim()} ${icons.trim()}`);
            return "";
        })).join("\n");
}
/**
 * Hàng icon đứng thay con số giữa câu khi đề đã có dòng hình riêng (prod 22/12: "Có 🍎🍎🍎🍎🍎 quả táo, bạn ăn mất 🍎🍎 quả." → "Có 5 quả táo, bạn ăn mất 2 quả."):
 * bé đếm cả hàng trong câu lẫn dòng hình. Có số ngay trước ("Có 5 🍎🍎🍎🍎🍎 quả") thì bỏ icon. Vế câu đã có số ("Có 2 quả táo 🍎🍎 và…") để luật khác lo.
 */
function inlineCounters(line: string, counting: Set<string>): string {
    const run = new RegExp(String.raw`(\d+\**[ \t]+)?((${ICON})(?:[ \t]*\3)+)(?=[ \t]+\p{L})`, "gu");
    // Đổi thành số chỉ khi câu có ≥ 2 hàng icon đếm (hai lượng của bài toán): một hàng duy nhất thường chính là thứ bé phải đếm,
    // ghi số ra là lộ đáp án ("Trong giỏ có 🍎🍎🍎🍎 quả táo. Đếm xem có bao nhiêu quả?", review 22/12).
    const quantities = [...line.matchAll(run)].filter((x) => counting.has(sameEmoji(x[3]!))).length;
    return line.replace(run, (m, num: string | undefined, icons: string, icon: string, at: number) => {
        if (!counting.has(sameEmoji(icon))) return m;
        if (num) return num.trimEnd();
        if (quantities < 2) return m;
        const clause = line.slice(0, at).split(/[.,;:!?]/).at(-1)!;
        // "The 🐶🐶 runs": icon sau mạo từ là danh từ, chữ sau là động từ.
        if (!/\p{L}[ \t]+$/u.test(clause) || /\d/.test(clause) || ASKS_COUNT.test(clause) || /(?<!\p{L})(?:the|a|an)[ \t]+$/iu.test(clause)) return m;
        // Chỉ khi icon đứng thay con số: chữ ngay sau là từ chỉ loại ("quả", "con") hay danh từ số nhiều ("apples"). Icon làm danh từ ("Có 🍎🍎🍎 và 🍐🍐 trên bàn",
        // "hàng 🍐🍐 nhiều quả hơn", "thêm 🍎🍎 nữa") giữ nguyên (review 22/12).
        const next = /^[ \t]+(\p{L}+)/u.exec(line.slice(at + m.length))?.[1]?.toLowerCase() ?? "";
        if (!COUNT_WORDS.has(next) && !(/^[a-z]{3,}s$/.test(next) && !NOT_PLURAL.has(next))) return m;
        return String(icons.match(new RegExp(ICON, "gu"))!.length);
    });
}
const ASKS_COUNT = /(?:how many|bao nhiêu|bao nhieu|(?<!\p{L})mấy|(?<!\p{L})may)[ \t]*$/iu;
/** Từ chỉ loại tiếng Việt và số nhiều bất quy tắc tiếng Anh đứng sau con số. */
const COUNT_WORDS = new Set("quả trái con cái chiếc bông cây bạn viên cuốn quyển hộp gói lá ngôi cục tờ đôi chú cô người bức củ hạt giỏ túi miếng cành children people mice sheep fish geese feet teeth".split(" "));
/** Từ chỉ loại cần danh từ đi sau ("12 chiếc" chưa nói chiếc gì); "4 bạn", "5 fish" đã là tên vật. */
const CLASSIFIERS = new Set("quả trái con cái chiếc bông viên cuốn quyển ngôi cục tờ đôi chú bức miếng".split(" "));
const NOT_PLURAL = new Set("this is was has does goes always sometimes perhaps yes plus minus less across".split(" "));
// Chữ/dấu phép giữa hai nhóm icon ("và thêm 1 quả" → +, "bay đi 2 con" → −, "gộp lại ta được" → =). "-" chỉ là dấu trừ khi có khoảng trắng hai bên.
const ICON_OP = new RegExp(
    String.raw`(?<eq>=|(?<!\p{L})(?:được|là|còn lại|còn|bằng|tất cả|gộp lại|(?:ta|em|bé|bạn|giờ|đều|cả) có|makes?|equals?|gives?|is|are|left|altogether|total)(?!\p{L}))` +
        String.raw`|(?<sub>−|(?<=\s)-(?=\s)|(?<!\p{L})(?:bớt|ăn|bay đi|cho đi|lấy đi|lấy ra|trừ|mất|rơi|takes? away|eats?|ate|fl(?:y|ew) away|g(?:i|a)ve away|minus|less|fewer)(?!\p{L}))` +
        String.raw`|(?<add>\+|(?<!\p{L})(?:thêm|cộng|gộp|và|plus|adds?|more|and)(?!\p{L}))`,
    "giu",
);
/**
 * Phép giữa hai nhóm icon, chỉ khi chắc: khoảng giữa có đúng MỘT loại phép, không có số nào khác số của nhóm sau, không so sánh ("hơn", "than").
 * "2 con bay đi và 3 con ở lại", "There is 1 more apple" (is + more), "2 more than Ann's 3" → "" (để nguyên câu).
 */
function iconOp(between: string, nextCount: number): string {
    // So sánh, câu hỏi, số mơ hồ ("cần thêm mấy quả để có đủ 5", "ăn vài quả, còn 3"): nhóm sau là đích/phần còn lại, không phải số hạng.
    if (/\?|(?<!\p{L})(?:hơn|than|nhiều|ít|kém|mấy|bao nhiêu|vài|một số|how many|how much|some|several|few)(?!\p{L})/iu.test(between)) return "";
    const numbers = between.match(/\d+/g) ?? [];
    if (numbers.length > 1 || numbers.some((n) => Number(n) !== nextCount)) return "";
    // Chữ phép phải cùng vế câu với số của nhóm sau ("…, bay đi 2 con", ". Còn lại 3 con").
    const clause = between.split(/[.,;!:]/u).at(-1)!;
    const kinds = new Set([...clause.matchAll(ICON_OP)].map((m) => (m.groups!.eq ? "=" : m.groups!.sub ? "−" : "+")));
    return kinds.size === 1 ? [...kinds][0]! : "";
}
/** Phép tính hình phải ĐÚNG mới dựng (bé đếm theo hình): mọi khoảng có dấu, "=" chỉ ở cuối và sau ít nhất một + hay −, không ra số âm. */
export function iconEquationHolds(counts: number[], ops: string[]): boolean {
    if (ops.length !== counts.length - 1 || ops.some((op) => !["+", "−", "="].includes(op))) return false;
    const eq = ops.indexOf("=");
    if (eq >= 0 && (eq !== ops.length - 1 || eq === 0)) return false;
    let value = counts[0]!;
    for (let i = 0; i < (eq >= 0 ? eq : ops.length); i++) {
        value = ops[i] === "+" ? value + counts[i + 1]! : value - counts[i + 1]!;
        if (value < 0) return false;
    }
    return eq < 0 || value === counts.at(-1);
}
/** Bỏ một nhóm icon khỏi câu, chỉ dọn ngay chỗ cắt: "(🍎🍎)" → bỏ cả ngoặc, "quả: 🍎🍎," → "quả,", không để hai dấu cách hay dấu cách trước dấu câu. */
function cutIcons(s: string, start: number, end: number): string {
    let a = start;
    let b = end;
    if (s[a - 1] === "(" && s[b] === ")") {
        a--;
        b++;
    }
    let left = s.slice(0, a);
    let right = s.slice(b);
    if (/^[.,!?;:)*_]/.test(right) || /^[ \t]*(?:\n|$)/.test(right)) {
        left = left.replace(/[ \t]+$/, "");
        if (/:$/.test(left) && /^[.,!?;]/.test(right)) left = left.slice(0, -1);
        if (/^[ \t]+\n/.test(right) && !/^ {2,}\n/.test(right)) right = right.replace(/^[ \t]+/, "");
    } else if (/[ \t]$/.test(left) && /^[ \t]/.test(right)) right = right.replace(/^[ \t]+/, "");
    return left + right;
}
const QUOTE = /^[ \t]*(?:>[ \t]?)+/;
const ICON_BLOCK_START = /^\s*(?:[-*+]\s|\d+\.\s|>|#|\||```|~~~)/;
type IconRun = { start: number; end: number; count: number; emoji: string; counter: boolean };
function iconUnit(unit: string, next: string | undefined): string {
    // Mã code, link: không đụng.
    if (/`|\]\(/.test(unit)) return unit;
    const runs: IconRun[] = [...unit.matchAll(new RegExp(String.raw`(${ICON})(?:[ \t]*\1)*`, "gu"))].map((m) => {
        const count = m[0].match(new RegExp(ICON, "gu"))?.length ?? 0;
        // Icon đếm = đúng N icon ngay sau "N <1–3 chữ>" ("2 quả táo 🍎🍎"); "Bài 1 🎯", "**Bài 2: …** 🎉🎉" là trang trí.
        const before = unit.slice(0, m.index).match(/(\d+)\**[ \t]+(?:\p{L}[\p{L}\p{M}*:,']*[ \t]+){1,3}$/u);
        return { start: m.index!, end: m.index! + m[0].length, count, emoji: sameEmoji(m[1]!), counter: before !== null && Number(before[1]) === count };
    });
    // Nhóm nối nhau bằng dấu phép ngay trong câu ("🍎🍎 + 🍎 = 🍎🍎🍎") = phép tính model viết sẵn: chỉ dời khi phép tính đúng.
    const chains: { runs: IconRun[]; ops: string[] }[] = [];
    for (const r of runs) {
        const chain = chains.at(-1);
        const op = chain && /^[ \t]*([+\-−×÷=])[ \t]*$/u.exec(unit.slice(chain.runs.at(-1)!.end, r.start))?.[1];
        if (chain && op) {
            chain.runs.push(r);
            chain.ops.push(op === "-" ? "−" : op);
        } else chains.push({ runs: [r], ops: [] });
    }
    if (chains.some((c) => c.runs.length > 1 && !iconEquationHolds(c.runs.map((r) => r.count), c.ops))) return unit;
    // Phép tính dính tiếp dấu phép/số ("🍎🍎 + 🍎 = ?", "= 3 quả"): rút hình ra sẽ để lại "= ?" trơ trọi trong câu.
    if (chains.some((c) => c.runs.length > 1 && (/^[ \t]*[+\-−×÷=]/u.test(unit.slice(c.runs.at(-1)!.end)) || /[+\-−×÷=][ \t]*$/u.test(unit.slice(0, c.runs[0]!.start))))) return unit;
    const spans = chains.filter((c) => c.runs.length > 1 || c.runs[0]!.counter);
    if (!spans.length) return unit;
    const at = (c: (typeof spans)[number]) => ({ start: c.runs[0]!.start, end: c.runs.at(-1)!.end });
    const rest = () => spans.reduceRight((text, c) => cutIcons(text, at(c).start, at(c).end), unit);
    // Đoạn ngay sau đã là dòng hình của icon này: chỉ bỏ icon khỏi câu, không dựng hình thứ hai.
    if (next !== undefined && pictureLine(next) && spans.some((c) => c.runs.some((r) => emojiStats(next).runs.some((run) => sameEmoji(run.emoji) === r.emoji)))) return rest();
    const draw = (c: (typeof spans)[number]) => c.runs.map((r, i) => `${i ? `${c.ops[i - 1]} ` : ""}${unit.slice(r.start, r.end).replace(/[ \t]+/g, "")}`).join(" ");
    let picture: string;
    if (spans.some((c) => c.runs.length > 1)) {
        if (spans.length > 1) return unit;
        picture = draw(spans[0]!);
    } else if (spans.length === 1) {
        // Một nhóm đứng riêng: chỉ dời khi ≥ 2 icon ("1 bài mới 📚", "1 mẹo 💡" là trang trí).
        if (spans[0]!.runs[0]!.count < 2) return unit;
        picture = draw(spans[0]!);
    } else {
        const counts = spans.map((c) => c.runs[0]!.count);
        const ops = spans.slice(1).map((c, i) => iconOp(unit.slice(at(spans[i]!).end, at(c).start), c.runs[0]!.count));
        // 2 nhóm: chỉ + hay −; từ 3 nhóm phải có "=" ở cuối. Phép tính sai hay không chắc: để nguyên, lỗi mềm nhờ model làm lại.
        if ((spans.length === 2 ? ops[0] === "=" : !ops.includes("=")) || !iconEquationHolds(counts, ops)) return unit;
        picture = spans.map((c, i) => `${i ? `${ops[i - 1]} ` : ""}${draw(c)}`).join(" ");
    }
    const text = rest();
    // Dòng hình là đoạn riêng (một dòng xuống thì Markdown nối vào câu); trong gạch đầu dòng thì thụt lề, trong trích dẫn (cả lồng) thì giữ ">".
    const quote = QUOTE.exec(text)?.[0].trimEnd();
    if (quote) return `${text}\n${quote}\n${quote} ${picture}`;
    const [, indent = "", marker = ""] = text.match(/^([ \t]*)([-*+][ \t]+(?:\[[ xX]\][ \t]+)?|\d+\.[ \t]+)?/u) ?? [];
    return `${text}\n\n${indent}${" ".repeat(marker.length)}${picture}`;
}
/**
 * Trang lý thuyết: icon đếm chen trong câu (prod 21/12: "Có 2 quả táo 🍎🍎 và thêm 1 quả táo 🍎 nữa. Gộp lại ta được 3 quả táo 🍎🍎🍎.") → rút ra,
 * dựng dòng hình riêng sau đoạn ("🍎🍎 + 🍎 = 🍎🍎🍎"). Nhắc model làm lại không đủ (lỗi mềm vẫn lọt). Chỉ dựng khi chắc (icon đếm khớp số đứng trước,
 * một loại phép, phép tính đúng); còn lại giữ nguyên để lỗi mềm nhờ model làm lại. Không đụng khối code, bảng, tiêu đề, dòng hình, dòng thụt ≥ 4.
 */
export function iconLines(raw: string): string {
    const lines = raw.normalize("NFC").replace(/\r\n?/g, "\n").split("\n");
    const out: string[] = [];
    let fenced = false;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        const fence = /^\s*(?:```|~~~)/.test(line);
        if (fence) fenced = !fenced;
        if (fence || fenced || !line.trim() || /^\s*[#|]/.test(line) || pictureLine(line) || /^(?:\t| {4,})(?![-*+]\s|\d+\.\s)/.test(line)) {
            out.push(line);
            continue;
        }
        // Câu kéo sang dòng sau cùng một đoạn (trích dẫn: dòng sau cùng dấu ">"): dòng hình đặt sau cả đoạn.
        const quote = QUOTE.exec(line)?.[0];
        const continues = (next: string) => {
            if (!next.trim() || pictureLine(next)) return false;
            if (!quote) return !ICON_BLOCK_START.test(next);
            const inner = next.startsWith(quote) ? next.slice(quote.length) : null;
            return inner !== null && inner.trim() !== "" && !ICON_BLOCK_START.test(inner) && !pictureLine(inner);
        };
        let j = i;
        while (j + 1 < lines.length && continues(lines[j + 1]!)) j++;
        const after = lines.slice(j + 1).find((l) => l.trim() && !/^[ \t>]*$/.test(l));
        out.push(iconUnit(lines.slice(i, j + 1).join("\n"), after?.replace(QUOTE, "")));
        i = j;
    }
    return out.join("\n");
}
// "in the picture", "trong hình", "nhìn bức tranh": chữ nói có hình. "hình vuông", "ảnh hưởng", "Bé vẽ bức tranh" không tính (sau chữ hình/ảnh phải là dấu câu hay chữ chỉ chỗ).
// "Xem tranh" là tên phần học Mĩ thuật, "the Picture property"/"picture library" là tên thứ trong app: không tính (review 22/12).
const PICTURE_REF = /\b(?:in|on|at|from) the (?:picture|pictures|image|drawing)(?=\s*(?:[.,!?:;]|$)|\s+(?:below|above|shows?|is|are|has|have)\b)|\blook at the (?:picture|pictures|image)\b|\bthe picture (?:below|above)\b|(?<!\p{L})(?:trong|ở|nhìn|quan sát|theo|đếm) (?:bức )?(?:hình|tranh|ảnh)(?=\s*(?:[.,!?:;]|$)|\s+(?:vẽ|bên|dưới|trên|này|sau|em|có|ta|thấy)(?!\p{L}))/iu;
/**
 * Câu đếm/nhìn hình mà không có hình (prod 22/12: "How many 🍎 apples are there?" chỉ một quả táo, lời giải "There are 5 apples in the picture"): bé không
 * làm được bài. Có hình = hàng ≥ 2 icon giống nhau, dòng chỉ có ≥ 2 icon (khác loại, cách nhau) ở đề hoặc lựa chọn, hay ảnh tài liệu. Câu "bao nhiêu 🍎"
 * (icon đứng ngay sau từ hỏi, thay vật phải đếm) cũng là đếm hình; "Con gà 🐔 có mấy chân?" là câu kiến thức, không tính.
 */
export function missingPicture(question: string, explanation: string, options: string[] = [], hasImage = false, partImage = false): string | null {
    const picture = (line: string) => rowRuns(line).length > 0 || (pictureLine(line) && emojiStats(line).count >= 2);
    if (hasImage || [question, ...options].some((t) => t.split("\n").some(picture))) return null;
    const q = question.normalize("NFC");
    // Đề đã có số ("Mẹ có 6 🍎, chia cho 3 bạn. Mỗi bạn được bao nhiêu 🍎?") là bài tính bằng số, icon chỉ thay tên vật.
    const counting = !/\d/.test(q) && new RegExp(String.raw`(?:how many|bao nhiêu|bao nhieu|(?<!\p{L})mấy)[ \t]*${ICON}`, "iu").test(q);
    // Ảnh ở lựa chọn ("Look at the pictures and choose") chỉ đỡ câu nhắc hình, không đỡ câu đếm: hình đếm phải nằm ở đề.
    if (!counting && (partImage || !PICTURE_REF.test(`${q}\n${explanation.normalize("NFC")}`))) return null;
    return "the question or explanation talks about a picture the child must look at, but no picture is drawn: put the emoji the child must count on their own line under the question (at most 10, for example 🍎🍎🍎🍎🍎), or give the numbers in words and never mention a picture";
}

// Đề viết bảo nhìn tranh mà bài không có hình (moovAI 25/12, tranh Starters Part 5 không gửi kèm: "Look at the kitchen scene", "Look at a picture of a park").
// Đề bảo em vẽ/chụp ("Draw a picture of your family… in the picture", "tranh em vẽ") thì tranh là của em: không tính. Chỉ đúng các cụm này: "take a look", "tranh vẽ" là nhìn tranh có sẵn (review 25/12).
const LOOK_AT_PICTURE = /\blook(?: carefully| closely)? at (?:the|a|this|these|that) (?:[\p{L}'-]+ ){0,2}(?:picture|image|photo|scene|drawing)s?\b/iu;
const OWN_PICTURE = /\b(?:draw|drew|drawn)\b|\b(?:take|took) (?:a |some )?(?:photo|picture)s?\b|\bphotos? you took\b|(?<!\p{L})(?:em|bạn) (?:tự )?vẽ(?!\p{L})|(?<!\p{L})vẽ (?:một )?(?:bức )?tranh(?!\p{L})/iu;
// "Look at the family on the beach. What are they doing?" (issue 25, đề thi Starters): bảo nhìn người/vật/cảnh là nhìn hình. Nhìn phần chữ của bài
// ("Look at the underlined word", "Look at these numbers") không tính.
const TEXT_THING = /^(?:words?|sentences?|texts?|passages?|tables?|lists?|questions?|examples?|box(?:es)?|numbers?|letters?|codes?|programs?|blocks?|grids?|maps?|charts?|clocks?|dialogues?|conversations?|stor(?:y|ies)|poems?|patterns?|answers?|options?|choices?|lines?|paragraphs?|titles?|emails?|notes?|messages?|instructions?|rules?|steps?|order|spelling|verbs?|nouns?|adjectives?|phrases?|underlined|bold|following|first|second|last|next|above|below|gaps?|blanks?|screen|stage|sprites?|robot|menu|calendar|timetable|schedule|cards?|sequences?|information|advert(?:isement)?s?|notices?|invitations?|posters?|situations?|data|board|weather|equations?|fractions?|expressions?|sums?|calculations?|problems?|results?|values?)$/i;
function lookAtThing(t: string): string | null {
    const m = /(?:^|[.!?]\s+|\n\s*)(look (?:carefully |closely )?at (?:the|this|these|that) ((?:[\p{L}'-]+ ?){1,3}))/iu.exec(t.normalize("NFC"));
    return m && !m[2]!.trim().split(/\s+/).some((w) => TEXT_THING.test(w)) ? m[1]!.trim() : null;
}
/** Cụm chữ bảo nhìn hình có sẵn ("in the picture", "Look at the family on the beach", "nhìn tranh"); hình em tự vẽ/chụp không tính. */
export function pictureTalk(text: string): string | null {
    const t = text.normalize("NFC");
    return OWN_PICTURE.test(t) ? null : PICTURE_REF.exec(t)?.[0] ?? LOOK_AT_PICTURE.exec(t)?.[0] ?? lookAtThing(t);
}
export const writingPicture = (task: string) => {
    const t = task.normalize("NFC");
    return !OWN_PICTURE.test(t) && (PICTURE_REF.test(t) || LOOK_AT_PICTURE.test(t));
};

// Nhãn câu mẫu phải rõ là ví dụ: "Example ideas (you can choose):", "Example (format):" là gợi ý ý/khuôn, không phải câu để chép (review 25/12).
const EXAMPLE_LABEL = /^(?:examples?(?:\s+(?:sentences?|answers?|starts?|openings?|ideas?))?|for example|e\.g\.|ví dụ(?:\s+câu)?|câu mẫu)(?:\s*\((?:do not|don't|không) [^)]*\))?\s*:\s*(.*)$/iu;
// Câu dặn em làm gì ("Tell Sam where you went.", "Kể một việc em làm.") hay ý dạng câu hỏi ("How many rooms it has.") không bao giờ là câu mẫu.
// Ý tiếng Việt hỏi bằng từ để hỏi ở cuối câu ("Gia đình em có mấy người.", "Bố mẹ em làm nghề gì.").
const VI_QUESTION = /(?<!\p{L})(?:gì|nào|đâu|mấy|bao nhiêu|ai)(?!\p{L})/iu;
const INSTRUCTION = /^(?:tell|say|ask|write|describe|use|give|explain|include|invite|suggest|thank|remember|try|start|begin|end|add|answer|talk|draw|think|check|make|list|name|show|choose|put|don't|do not|you (?:can|could|should|must|may)|where|who|what|how|why|when|which|kể|nêu|viết|giới thiệu|tả|miêu tả|dùng|sử dụng|hãy|em hãy|trả lời|nói|cho biết|chọn|thêm|em (?:có thể|nên|cần)|vì sao|tại sao|ở đâu|như thế nào|bao nhiêu|mấy|ai)(?!\p{L})/iu;

/**
 * Xoá câu mẫu em chép được khỏi đề viết ("Example: *The mum is on a chair.*", "Example start: *My kitchen is big.*", "Example ideas (do not copy):" rồi các câu; moovAI 25/12): chép lại là đủ điểm.
 * Lỗi mềm thì lượt làm lại sửa được tranh mà còn câu mẫu → server trả bản lượt đầu (đo 25/12: 4/10 còn lỗi), nên code tự xoá.
 * Chỉ xét chữ sau nhãn `EXAMPLE_LABEL` và mục danh sách/dòng in nghiêng dưới nhãn đó (tới dòng chữ thường hay dòng trống sau mục đầu; chữ đậm là dòng thường). Giữ: danh sách từ, câu bỏ lửng, câu dặn/câu hỏi (`INSTRUCTION`, `VI_QUESTION`).
 * Đã thử xoá cả câu trong danh sách từ gợi ý ("Use these words:"): 2 lượt review đều bắt xoá nhầm ý em phải viết ("Use some words from the box and write about:") → bỏ; dòng prompt đã chặn kiểu đó (0/22 đề chạy thật).
 */
export function dropSampleSentences(task: string): string {
    const sentence = (s: string) => {
        const t = s.replace(/["“”‘’]/g, "").trim();
        const parts = t.split(",");
        const wordList = parts.length >= 3 && parts.every((p) => p.trim().split(/\s+/).length <= 2);
        // "I can see …" bỏ lửng là câu mở đầu cho em viết tiếp, được.
        return /[.!]$/.test(t) && !/(?:\.\.|…)$/.test(t) && t.split(/\s+/).length >= 3 && !wordList && !INSTRUCTION.test(t) && !VI_QUESTION.test(t);
    };
    const ITEM = /^\s*(?:[-*•+]|\d+[.)])\s+/;
    const out: string[] = [];
    let cue = -1, kept = 0, dropped = 0, fresh = false;
    const closeCue = () => {
        if (cue >= 0 && dropped && !kept) out.splice(cue, 1);
        cue = -1;
    };
    for (const raw of task.split("\n")) {
        const plain = raw.normalize("NFC").replace(ITEM, "").replace(/[*_]/g, "").trim();
        const label = EXAMPLE_LABEL.exec(plain);
        // "Example:" xuống dòng rồi câu mẫu chữ thường (chạy thật 25/12: 2/6 đề): chỉ dòng ngay dưới nhãn trống tính là ví dụ, kẻo xoá câu dặn đứng sau.
        const afterLabel = fresh && !/^\s*[*_]{2}/.test(raw);
        fresh = false;
        if (label) {
            closeCue();
            if (sentence(label[1]!)) continue;
            [cue, kept, dropped, fresh] = [out.length, 0, 0, !label[1]!.trim()];
            out.push(raw);
        } else if (plain && cue >= 0 && (ITEM.test(raw) || /^\s*[*_](?![*_])\S.*[^*_][*_]\s*$/.test(raw) || afterLabel)) {
            if (sentence(plain)) dropped++;
            else {
                kept++;
                out.push(raw);
            }
        } else {
            // Dòng trống sau mục đầu kết thúc phần ví dụ: danh sách ý phải viết hay đứng sau một dòng trống (review 25/12 lượt 3).
            if (plain || kept + dropped) closeCue();
            out.push(raw);
        }
    }
    closeCue();
    return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Hàng icon đếm đặt sai (tester "con người" 21/12): chen giữa câu ("There are 10 🍎🍎… apples"), viết tắt "🍎×10", icon đếm lặp lại trong câu
 * (bé đếm cả icon đó), nhóm icon trong phép tính lệch số đề ghi. `counts` = so số icon với số trong đề (trang lý thuyết vẽ cả kết quả thì không so).
 */
export function countingRowProblem(raw: string, counts = true, answers: string[] = []): string | null {
    const text = raw.normalize("NFC");
    // Chỉ icon đứng một mình trước "× số": hình nhân thật ("🍎🍎 × 3") không tính.
    if (new RegExp(String.raw`(?<!${ICON}[ \t]*)${ICON}[ \t]*[×xX][ \t]*\d`, "u").test(text)) return 'draw each quantity as that many emoji in a row, never as a shorthand like "🍎×10"';
    // "You have **10** 🍎 apples" (hr5 21/12): bé thấy 1 quả táo cạnh số 10.
    if (new RegExp(String.raw`\d\**[ \t]*${ICON}[ \t]+\p{L}`, "u").test(text)) return "do not put an emoji between a number and its word (\"10 🍎 apples\"); draw the quantity as a row of that many emoji on its own line, or leave the emoji out";
    const lines = text.split("\n");
    const rows = lines.filter((line) => rowRuns(line).length);
    const sum = (line: string) => /[+\-−×=]/u.test(stripEmoji(line));
    // Phép tính hình chỉ có icon lẻ mà một loại lặp lại (prod 25/12: "🧁 + {{1}} = 🧁" cho 13 + 7 = 20, một cái bánh thay số 13).
    const repeated = (line: string) => [...new Set(emojiStats(line).runs.map((run) => sameEmoji(run.emoji)))].filter((e) => emojiStats(line).runs.filter((run) => sameEmoji(run.emoji) === e).length >= 2);
    const sums = lines.filter((line) => !rowRuns(line).length && pictureLine(line) && sum(line));
    if (!rows.length && !sums.length) return null;
    if (rows.some((line) => !pictureLine(line))) {
        return "put each row of counting emoji on its own line with only the emoji and + - = ? (never inside a sentence, never words like minus or plus); keep the numbers in the sentence above it";
    }
    const counting = new Set(rows.flatMap((line) => rowRuns(line).map((run) => sameEmoji(run.emoji))));
    // Dấu ô "{{1}}" không phải số đề cho.
    const words = lines.filter((line) => !pictureLine(line)).join("\n").replace(/\{\{\d+\}\}/g, " ");
    // Icon trang trí ở tiêu đề ("## 🍎 Cộng là gì?", prod 21/12) không phải thứ bé đếm.
    const sentences = lines.filter((line) => !pictureLine(line) && !/^\s*#/.test(line)).join("\n");
    if (emojiStats(sentences).runs.some((run) => counting.has(sameEmoji(run.emoji)))) return "use the counting emoji only in the counting row, not also in the sentence: the child counts every picture";
    const numbers = (s: string) => [...numbersIn(s, true), ...numbersIn(s, false), ...(s.toLowerCase().match(/\p{L}+/gu) ?? []).flatMap((w) => NUMBER_WORDS[w] ?? [])];
    // Số thứ tự bài ("Bài 1: Hàng nào nhiều hơn?") không phải số đề cho.
    const stated = numbers(words.replace(/^[ \t#*>-]*(?:bài|câu|phần|ví dụ|question|exercise|part|task)[ \t]*\d+/gimu, " "));
    // Ô nối, lựa chọn chỉ có hình: không có số để so.
    if (!counts || !stated.length) return null;
    const pictures = lines.filter(pictureLine);
    const strict = [...stated, ...pictures.flatMap((line) => numbersIn(stripEmoji(line).replace(/\{\{\d+\}\}/g, " "), false))];
    // Đáp án đúng cũng là số đề cho (hình đếm thường chính là đáp án), nhưng chỉ khi hình khớp bài: xem `consistent` dưới.
    const loose = [...strict, ...numbers(answers.join("\n"))];
    const total = (runs: number[]) => runs.reduce((a, b) => a + b, 0);
    // Nhiều nhóm/dòng: mỗi số có trong `pool`; các nhóm bằng nhau (5 + 5) thì số nhóm cũng phải có (đề "3 đĩa"), kẻo đáp án 5 che hình 10 cho đề 11.
    const fits = (list: number[], pool: number[]) => list.every((n) => pool.includes(n)) && (list.length < 2 || new Set(list).size > 1 || pool.includes(list.length));
    const matches = (runs: number[], pool: number[]) => pool.includes(total(runs)) || fits(runs, pool);
    const counted = new Set([...counting, ...sums.flatMap(repeated)]);
    // Một vế vẽ thành nhiều nhóm ("🧁×10 🧁×3 + ?", hàng dài đã chia): mỗi loại icon trong vế là một danh sách nhóm.
    const drawn = (part: string) => [...counted].map((kind) => emojiStats(part).runs.filter((run) => sameEmoji(run.emoji) === kind).map((run) => run.count)).filter((runs) => runs.length);
    const groupMessage = (n: number) => `a group in the picture sum has ${n} emoji but the question never says ${n}: each group must have exactly as many emoji as the number it shows (one emoji never stands for a bigger number; above 10, leave the picture out and write the numbers)`;
    for (const line of [...rows, ...sums].filter(sum)) {
        const eq = line.lastIndexOf("=");
        const left = eq >= 0 ? line.slice(0, eq) : line;
        const parts = left.split(/[+\-−×]/u);
        const ops = (left.match(/[+\-−×]/gu) ?? []).map((op) => (op === "-" ? "−" : op));
        const operands = parts.flatMap(drawn);
        const result = eq >= 0 ? drawn(line.slice(eq + 1)) : [];
        const blank = /\{\{\d+\}\}|\?/.test(left);
        // Vế trái vẽ đủ, chỉ + −: tính được giá trị hình.
        const values = parts.map(drawn);
        if (!blank && !ops.includes("×") && values.every((v, i) => v.length === 1 && !/\d/.test(stripEmoji(parts[i]!)))) {
            const value = values.slice(1).reduce((v, groups, i) => (ops[i] === "+" ? v + total(groups[0]!) : v - total(groups[0]!)), total(values[0]![0]!));
            // Kết quả vẽ sẵn phải đúng phép tính hình.
            if (result.length && total(result.flat()) !== value) return groupMessage(total(result.flat()));
            // Hình ra đúng số đề cho hay đáp án (9 + 7 = 16, 7 là ô bé điền) và mỗi vế là số đề cho/đáp án (hay một icon: "an apple" × 3): khớp bài.
            // Không thì từng vế phải là số đề ghi ("🍎×3 − 🍎×2" cho đề 5 − 2). Giới hạn: "🍎×5 − 🍎×3" cho đề 5 − 2 mà đáp án là 3 vẫn lọt (số giống hệt bài đúng).
            if (value >= 0 && loose.includes(value) && operands.every((runs) => runs.every((n) => n === 1) || matches(runs, loose))) continue;
            const bad = operands.find((runs) => !matches(runs, strict));
            if (bad) return groupMessage(total(bad));
            continue;
        }
        // Một ô trống, các vế khác là hình một loại hay số viết: giải ra số ô trống; ra số đề cho/đáp án thì hình khớp bài (prod 25/12: "⭐×8 + {{1}} = 15", 8 là số bé đếm trong hình).
        if (blank && !ops.includes("×")) {
            const valueOf = (part: string) => {
                const groups = drawn(part);
                const rest = stripEmoji(part).replace(/[\s*]/g, "").replace(/[.,;!]+$/, "");
                return groups.length === 1 && !rest ? total(groups[0]!) : groups.length ? undefined : /^\d+$/.test(rest) ? Number(rest) : /^(?:\{\{\d+\}\}|\?)$/.test(rest) ? null : undefined;
            };
            const known = parts.map(valueOf);
            const right = eq >= 0 ? valueOf(line.slice(eq + 1)) : undefined;
            const at = known.indexOf(null);
            if (typeof right === "number" && known.filter((v) => v === null).length === 1 && known.every((v) => v !== undefined)) {
                const sign = (i: number) => (i === 0 || ops[i - 1] === "+" ? 1 : -1);
                const x = sign(at) * (right - known.reduce<number>((sum, v, i) => (i === at ? sum : sum + sign(i) * v!), 0));
                // So với đáp án (đề nhiều số thì hình sai hay giải ra một số khác của đề); bài không có đáp án số mới so với số đề cho.
                const target = numbers(answers.join("\n"));
                if (x >= 0 && (target.length ? target : loose).includes(x)) continue;
            }
        }
        // Vế trái có ô trống ("🔵×9 + {{1}} = 🔵×10" cho tổng 16): vế vẽ và kết quả vẽ phải là số đề cho hay đáp án. Phép nhân ("🍎🍎 × 3"): chỉ xét vế trái theo số đề ghi.
        const bad = blank ? [...operands, ...result].find((runs) => !matches(runs, loose)) : operands.find((runs) => !matches(runs, strict));
        if (bad) return groupMessage(total(bad));
    }
    // Hình không phép tính (prod 25/12: đề "Tháp đỏ có 11 khối", hình "🟥🟥🟥🟥🟥 🟥🟥🟥🟥🟥"): mỗi loại icon đếm phải khớp một số đề cho, theo tổng các dòng,
    // từng dòng hoặc từng nhóm; các dòng khác số nhau ("Hàng nào có 5 quả?") thì một dòng khớp là đủ. Loại nằm chung dòng với icon khác (khung mười "🔴🔴⚪⚪⚪") thì không so.
    const plain = pictures.filter((line) => !sum(line));
    for (const kind of counting) {
        const holding = plain.filter((line) => emojiStats(line).runs.some((run) => sameEmoji(run.emoji) === kind));
        if (!holding.length || holding.some((line) => emojiStats(line).runs.some((run) => sameEmoji(run.emoji) !== kind))) continue;
        const perLine = holding.map((line) => total(emojiStats(line).runs.map((run) => run.count)));
        const runs = holding.flatMap((line) => emojiStats(line).runs.map((run) => run.count));
        if (!matches(perLine, loose) && !fits(runs, loose) && !(new Set(perLine).size > 1 && perLine.some((n) => loose.includes(n)))) {
            return `the picture has ${total(perLine)} emoji of ${kind} but the question never says ${total(perLine)}: draw exactly as many emoji as the number in the question (more than 10: groups of at most 10 separated by a space), or leave the picture out`;
        }
    }
    return null;
}

const SINGLE_DOLLAR_MATH = /(?<!\$)\$(?!\$)([^$\r\n]{1,200})\$(?!\$)/g;
/** Chỉ nâng cụm ngắn trông như công thức; tiền và câu văn có dấu đô-la giữ nguyên. */
/** Cụm giữa hai dấu $ là công thức (không phải tiền "$5 and $10", "$5-$10", "$5 + $3"). */
function looksMath(expression: string, before = ""): boolean {
    // Phép tính bỏ ngỏ kết quả ("$4 + 2 =$ ?", tester 21/12: hiện nguyên dấu $) là toán.
    if (/^\d[\d\s.,+\-×÷*/()]*=$/u.test(expression) || /^\\[a-z]+[^\s].*=$/i.test(expression)) return true;
    // Dấu + - đầu công thức là toán ("$-20 - 10 = -30$", prod 18/12; "$+8/3$", "$-(1/2)sin(2x) + C$", 27/12), trừ khi $ đứng sau số ("5$+3$": tiền). Dấu ở cuối là tiền ("$5-$10").
    if (/^\s|\s$/u.test(expression) || /^[×÷=/]|(?<!\^)[-–+×÷=/]$/u.test(expression) || (/^[+-]/.test(expression) && /\d/.test(before))) return false;
    if (/\{\{\d+\}\}/u.test(expression)) return false;
    if (/^[A-Z]{2,4}$/u.test(expression)) return true; // đoạn thẳng, tam giác: $AB$, $ABC$
    // Kiểu gen: "$AaBb$", "$1 AA : 2 Aa : 1 aa$".
    const plain = expression.replace(/\\[a-z]+/gi, " ").replace(/\{[^{}]*\}/g, " ").replace(/(?<![A-Za-z])(?:([A-Za-z])\1)+(?![A-Za-z])/gi, " x ");
    if (!/\\[a-z]+|[\^_=+\-×÷/]/iu.test(expression) && /\b[\p{L}]{2,}\b/u.test(plain)) return false;
    return /\d|\\[a-z]+|[\^_=+\-×÷/]|(?:^|[^\p{L}])\p{L}(?:$|[^\p{L}])/iu.test(plain === expression ? expression : `${expression} ${plain}`);
}
const CODE_OR_PATH = /```[\s\S]*?```|`[^`\n]*`|(?<![A-Za-z])[A-Za-z]:(?:\\[^\s\\{}$"'<>|?*]+)+(?![{\w$])|(?<![^\s"'(])\\\\[A-Za-z][\w.-]+\\[^\s{}$]+/g;
/** Đổi phần nằm ngoài code. Đường dẫn Windows cũng để nguyên ("C:\\log\\app.txt" có chữ trùng lệnh LaTeX), trừ khi nó nằm trong công thức ("$x:\\left(2+3\\right)$": ":" là chia). */
function outsideCode(text: string, convert: (part: string) => string): string {
    let out = "", from = 0;
    for (const m of text.matchAll(CODE_OR_PATH)) {
        const line = text.slice(text.lastIndexOf("\n", m.index) + 1, m.index), after = text.slice(m.index).split("\n", 1)[0]!;
        if (!m[0].startsWith("`") && (((line.match(/\$\$?/g)?.length ?? 0) % 2 && after.includes("$")) || /\\[([](?:(?!\\[)\]]).)*$/.test(line))) continue;
        out += convert(text.slice(from, m.index)) + m[0];
        from = m.index + m[0].length;
    }
    return out + convert(text.slice(from));
}

/** Model đôi khi viết công thức kiểu "\\(…\\)", "\\[…\\]" (prod 27/12: "phân số \\(12/18\\)" hiện nguyên): đổi về dấu $ như các chỗ khác. */
const dollarMath = (text: string) => text.replace(/\\\(([^\r\n]{1,200}?)\\\)|\\\[([\s\S]{1,400}?)\\\]/g, (span, inline?: string, block?: string) => {
    const math = (inline ?? block!).trim();
    // "\\(\\d+\\)", "\\(ab\\)*" là biểu thức chính quy.
    return /[$]|\\[dwsbDWSB](?![a-zA-Z])/.test(math) || !(looksMath(math) || /\{\{\d+\}\}/.test(math)) ? span : inline !== undefined ? `$${math}$` : `$$${math}$$`;
});
export function displayMath(text: string): string {
    // KaTeX không có \\textpercent.
    return outsideCode(text, (part) => arrows(dollarMath(part).replace(/\\textpercent(?![a-zA-Z])/g, "\\%")).replace(SINGLE_DOLLAR_MATH, (span, expression: string, at: number, whole: string) => (looksMath(expression, whole[at - 1]) ? `$$${expression}$$` : span))
        // "10^-3": KaTeX chỉ đưa dấu trừ lên trên.
        .replace(/\$\$[^$]+\$\$/g, (math) => math.replace(/([\^_])([-+]\d+)/g, "$1{$2}")
            // "50% = 10": với KaTeX "%" là chú thích, phần sau mất hẳn; "0,5" bị cách ra thành "0, 5" (review 28/12).
            .replace(/(?<!\\)%/g, "\\%").replace(/(\d),(?=\d)/g, "$1{,}")));
}
/**
 * Mũi tên gõ bằng ký tự ("He play -> He plays", live 18/12) hiện thô trên web: đổi thành →, chỉ khi có khoảng trắng hai bên và chỉ trong khối Markdown
 * (code ở đó nằm trong backtick). Không đổi "=>" và không đổi ở chữ thường: lựa chọn MCQ lập trình hay chứa code không backtick ("(x) => x", "def f() -> int").
 */
const arrows = (text: string) => text.replace(/(?<=\s)-{1,2}>(?=\s)/gu, "→");

const NON_MARKDOWN_FIELDS = new Set(["design", "rubric", "solutionBlocks", "tests", "sampleSolution", "starterCode", "input", "expected", "rows", "answers", "id", "type", "lang", "section", "code", "solution", "language"]);
/** Chữ thuần của moov-app (câu điền, cặp nối, mục sắp xếp, thẻ): app không hiện Markdown/KaTeX ở đây (lời giải, lựa chọn: `displayDrawn`). */
export function displayPlain(text: string): string {
    return outsideCode(text, (part) => bareLatexToPlain(dollarMath(part)
        .replace(/\$\$([^$]{1,400})\$\$|(?<!\$)\$(?!\$)([^$\r\n]{1,200})\$(?!\$)/g, (span, display: string | undefined, inline: string | undefined, at: number, whole: string) => {
            if (inline !== undefined && !looksMath(inline, whole[at - 1])) return span;
            const shown = latexToPlain(display ?? inline!) ?? span;
            // Hỗn số viết phần nguyên ngoài công thức ("3$\\frac{1}{5}$") thì thành "31/5".
            return /\d/.test(whole[at - 1] ?? "") && /^\d+\/\d/.test(shown) ? ` ${shown}` : shown;
        })
        // Model đôi khi viết LaTeX trần không có $ ("\frac{5}{7}" ở lựa chọn, eval 18/12): đổi luôn nếu đổi trọn được.
        .replace(/(?:[\w.+\-×÷=()]*\\[a-zA-Z]+(?:\{[^{}\n]*\})*[\w.+\-×÷=()^{}]*)+/g, (latex) => latexToPlain(latex) ?? latex))
        // In đậm Markdown; không đụng "a**3**b" (luỹ thừa) hay "__init__".
        .replace(/(?<![\w*])\*\*(?=\S)([^*\n]+?)(?<=\S)\*\*(?![\w*])/g, "$1"))
        // Chữ thường không hiện code: bỏ cặp backtick quanh code một dòng ("`score`" → "score"), giữ nguyên chữ bên trong.
        .replace(/(?<!`)`([^`\n]+)`(?!`)/gu, "$1");
}

/** Công thức khó đọc khi viết bằng chữ thường; "2 × 3", "x²" thì chữ thường đủ rõ. */
const DRAWN = /\\(?:[dtc]?frac|sqrt|i{1,2}nt|oint|sum|prod|lim|log|[dt]?binom|vec|overrightarrow|overline|widehat|begin)(?![a-zA-Z])/;
/**
 * KaTeX vẽ được trọn công thức: ngoặc nhọn, `\\left`/`\\right` đủ cặp, "&" chỉ trong bảng. Chữ tiếng Việt hay hai từ liền nhau ngoài `\\text{…}` thì KaTeX
 * bỏ khoảng trắng ("\\frac{quãng đường}{thời gian}" → "quãngđường"): viết bằng chữ thường.
 */
function drawable(math: string): boolean {
    const count = (re: RegExp) => (math.match(re) ?? []).length;
    const words = math.replace(/\\(?:text|textbf|textit|mathrm|mathbf|mbox|operatorname)\{[^{}]*\}/g, "|").replace(/\\[a-zA-Z]+/g, "|");
    return DRAWN.test(math) && count(/(?<!\\)\{/g) === count(/(?<!\\)\}/g) && count(/\\left(?![a-zA-Z])/g) === count(/\\right(?![a-zA-Z])/g) && (/\\begin/.test(math) || !/(?<!\\)&/.test(math))
        && !/\p{L}{2,}\s+\p{L}|(?![×÷])[\u00c0-\u01b0\u1ea0-\u1ef9]/u.test(words);
}
/** Lời giải, lựa chọn trắc nghiệm: từ 27/12 app vẽ `$$…$$` trong dòng, phần còn lại vẫn là chữ thuần. Dài quá `max` thì viết hết bằng chữ thường. */
function displayDrawn(text: string, max: number): string {
    const drawn: string[] = [];
    const held = outsideCode(text, (part) => dollarMath(part).replace(/\$\$([^$]{1,400})\$\$|(?<!\$)\$(?!\$)([^$\r\n]{1,200})\$(?!\$)/g, (span, display: string | undefined, inline: string | undefined, at: number, whole: string) => {
        const math = display ?? inline!;
        if (!drawable(math) || drawn.length > 200 || (inline !== undefined && !looksMath(inline, whole[at - 1]))) return span;
        drawn.push(displayMath(`$$${math.trim().replace(/\s+/g, " ")}$$`));
        return String.fromCharCode(0xf000 + drawn.length - 1);
    }));
    const shown = displayPlain(held).replace(/[\uf000-\uf0ff]/g, (ch) => drawn[ch.charCodeAt(0) - 0xf000] ?? ch);
    return drawn.length && shown.length <= max ? shown : displayPlain(text);
}

/**
 * moov-app chưa hiện bảng Markdown (RichText không có remark-gfm): bảng thành dòng "| a | b |" thô. Đổi mỗi hàng thành một gạch đầu dòng,
 * ô đầu in đậm, các ô sau kèm tên cột ("- **Ai dùng được?** — Biến toàn cục: Mọi nhân vật; Biến riêng: 1 nhân vật"). Bảng 2 cột: "- **A**: B".
 * Không đụng khối code (```), giữ thụt lề/dấu ">" khi bảng nằm trong danh sách hay trích dẫn; "|" trong `code` hay "\|" không tách ô.
 */
export function tablesToLists(markdown: string): string {
    const lines = markdown.split("\n");
    const cells = (line: string): string[] => {
        const out: string[] = [];
        let cell = "";
        let inCode = false;
        for (let i = 0; i < line.length; i++) {
            const ch = line[i]!;
            if (ch === "\\" && line[i + 1] === "|") { cell += "|"; i++; continue; }
            if (ch === "`") inCode = !inCode;
            if (ch === "|" && !inCode) { out.push(cell.trim()); cell = ""; continue; }
            cell += ch;
        }
        out.push(cell.trim());
        // Ô rỗng do "|" mở đầu/kết thúc dòng.
        if (out.length > 1 && out[0] === "") out.shift();
        if (out.length > 1 && out[out.length - 1] === "") out.pop();
        return out;
    };
    const PREFIX = /^(\s*(?:>\s*)*)/u;
    const body = (line: string) => line.slice(PREFIX.exec(line)![1]!.length);
    const isRow = (line: string | undefined) => line !== undefined && body(line).trim() !== "" && cells(body(line)).length >= 2;
    const isSeparator = (line: string | undefined, width: number) => line !== undefined
        && /^\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)+\|?\s*$/u.test(body(line).trim()) && cells(body(line)).length === width;
    const bold = (text: string) => (!text || text.includes("**") ? text : `**${text}**`);
    const out: string[] = [];
    let fence: string | null = null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        const marker = /^\s*(`{3,}|~{3,})/u.exec(line)?.[1];
        if (marker && (fence === null || marker[0] === fence[0])) fence = fence === null ? marker : null;
        if (fence !== null || marker || !isRow(line) || !isSeparator(lines[i + 1], cells(body(line)).length)) { out.push(line); continue; }
        const prefix = PREFIX.exec(line)![1]!;
        const nested = prefix !== "";
        const head = cells(body(line));
        if (!nested && out.length && out[out.length - 1]!.trim() !== "") out.push("");
        for (i += 2; i < lines.length && isRow(lines[i]) && PREFIX.exec(lines[i]!)![1] === prefix; i++) {
            const [first = "", ...rest] = cells(body(lines[i]!));
            const values = rest.map((value, k) => ({ value, name: head[k + 1] ?? "" })).filter((cell) => cell.value);
            const tail = values.length === 1 && head.length <= 2 ? `: ${values[0]!.value}`
                : values.length ? ` — ${values.map((cell) => (cell.name ? `${cell.name}: ${cell.value}` : cell.value)).join("; ")}` : "";
            out.push(`${prefix}- ${bold(first)}${tail}`);
        }
        i--;
        if (!nested && lines[i + 1] !== undefined && lines[i + 1]!.trim() !== "") out.push("");
    }
    return out.join("\n");
}

/** Sau mọi kiểm tra: khối TEXT/STEP (Markdown) dùng $$…$$ cho KaTeX; các trường chữ thuần bỏ ký hiệu Markdown/LaTeX. Không sửa code, dữ liệu chạy mẫu, đáp án ô trống. */
export function displayActivityMath<T>(activity: T): T {
    const visit = (raw: unknown, key = "", parent: Record<string, unknown> | null = null): unknown => {
        // Model viết "\\u03a9" hai dấu gạch trong JSON: đơn vị hiện nguyên mã (prod 27/12). Chỉ ký tự ngoài ASCII, để bài dạy "\\u0041" còn nguyên.
        const value = typeof raw === "string" && !NON_MARKDOWN_FIELDS.has(key)
            ? raw.replace(/\\u([0-9a-f]{4})/gi, (code, hex: string) => (parseInt(hex, 16) >= 0xa0 && !/^d[89a-f]/i.test(hex) ? String.fromCharCode(parseInt(hex, 16)) : code)) : raw;
        if (typeof value === "string") {
            if (NON_MARKDOWN_FIELDS.has(key)) return value;
            // Tên bài hiện ở danh sách bài và mục lục: không emoji.
            if (key === "title") return stripEmoji(displayPlain(value)).replace(/\s+/g, " ").trim() || value;
            if (key === "markdown" || (key === "text" && parent?.type === "STEP")) {
                const tables = (text: string) => (config.moovAppMarkdownTables ? text : tablesToLists(text));
                // Kiểm độ dài đã chạy trước bước này: bản đổi dài quá 4000 thì thử bỏ bước đổi công thức, vẫn quá mới giữ nguyên (bảng thô hiếm hơn bài bị từ chối).
                return [tables(displayMath(value)), tables(value)].find((shown) => shown.length <= 4000) ?? value;
            }
            if (key === "explanation") return displayDrawn(value, 1000);
            // Lượt hội thoại cũng có lựa chọn, app chưa vẽ công thức ở đó.
            if (key === "text" && typeof parent?.correct === "boolean" && (activity as { type?: unknown }).type !== "DIALOGUE") return displayDrawn(value, 300);
            return displayPlain(value);
        }
        if (Array.isArray(value)) {
            const shown = value.map((item) => visit(item, key, parent));
            // moov-app từ chối lựa chọn/mục/vế trùng sau chuẩn hoá: đổi sang chữ thuần mà làm trùng ("$\frac{2}{4}$" và "2/4") thì giữ nguyên mảng.
            const norm = (x: unknown) => String(x).normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
            const field = (item: unknown, name: string | null) => (name === null ? item : (item as Record<string, unknown> | null)?.[name]);
            const distinct = (items: unknown[], name: string | null) => new Set(items.map((item) => norm(field(item, name)))).size;
            const names = value.every((item) => typeof item === "string") ? [null]
                : [...new Set(value.flatMap((item) => (item && typeof item === "object" ? Object.keys(item).filter((k) => typeof (item as Record<string, unknown>)[k] === "string") : [])))];
            return names.some((name) => distinct(shown, name) < distinct(value, name)) ? value : shown;
        }
        if (value && typeof value === "object") {
            const record = value as Record<string, unknown>;
            return Object.fromEntries(Object.entries(record).map(([childKey, child]) => [childKey, visit(child, childKey, record)]));
        }
        return value;
    };
    return visit(activity) as T;
}

// Model "nghĩ ra miệng" trong lời giải (prod 18/12: "count back: 5, 4, 3... wait, taking away 3 means…"). "wait," chỉ bắt ở đầu câu: "move, wait, turn"
// là tên khối Scratch, "em cộng nhầm rồi" là lời dặn học sinh.
const ADMITS_WRONG = /(?<=(?:^|[.!?\n])\s*)(?:hãy )?sửa lại (?:đề|câu hỏi)(?: bài)?(?: để khớp| cho (?:đúng|khớp)|(?: \p{L}+){0,3}\s*:)|(?<=(?:^|[.!?\n])\s*)đề bài mới\s*:|(?<!\p{L})(?:tôi|mình) sẽ (?:tạo|đổi|sửa|viết lại|điều chỉnh)(?: lại)?(?: một| các)? (?:đề|câu hỏi|bài toán|bài tập)(?!\p{L})(?!(?: bài)? (?:thành (?:phép|dạng|tổng|hiệu|tích)|về (?:cùng|dạng|phép))(?!\p{L}))|(?<!\p{L})(?<!(?<!\p{L})nếu\s[^.!?\n]{0,40})đề bài (?:(?:có lỗi|bị sai)(?=\s*(?:[,.;:!]|$))|(?:\p{L}+ ){1,3}[\d/.,]+ là sai)(?!\p{L})|\bI(?: will|'ll) (?:create|change|rewrite|correct) (?:the|this|a|another) (?:new |different )?(?:question|exercise|problem)\b(?! (?:as|into) (?:\d|an? (?:sum|product|difference|fraction|equation|addition|subtraction|multiplication|division)\b))|(?<!(?:fix|find|correct|spot) (?:the |an? )?)\b(?:mistake|error) in the (?:question|exercise|problem)(?=\s*(?:[,.;:!]|$))|(?<!\b(?:if|whether)\s[^.!?\n]{0,40})\bthe (?:original )?(?:question|exercise|problem) (?:is|was) wrong(?=\s*(?:[,.;:!]|$))/iu;
/** Câu trích dẫn trong lời giải là chữ của bài, không phải lời của model. */
const unquoted = (x: string) => x.replace(/“[^”\n]*”|"[^"\n]*"|«[^»\n]*»|(?<!\p{L})['‘][^'’\n]*['’](?!\p{L})/gu, "");
const THINKING_ALOUD = /(?:\.\.\.|…)\s*(?:wait|hmm+|oops|à|ơ)(?!\p{L})|(?<=(?:^|[.!?…;—–\n])\s*)(?:wait|hold on|oops|hmm+),|(?<!\p{L})actually,? no(?!\p{L})|(?<!\p{L})let me (?:re-?\s?(?:calculate|check|evaluate|do|compute|examine|think)|adjust)|my (?:previous|earlier|first) (?:calculation|answer|draft)|(?<!\p{L})để (?:tôi|mình) (?:tính|kiểm tra|xem|giải) lại(?!\p{L})|(?<!\p{L})(?:tôi|mình) đã tính (?:nhầm|sai)(?!\p{L})|điều chỉnh (?:lại )?(?:các )?(?:lựa chọn|phương án|đáp án)|(?<!\p{L})(?:à (?:không|nhầm)|(?:tôi|mình) nhầm rồi)(?!\p{L})|(?<=(?:^|[.!?…;—–\n])\s*)nhầm rồi(?!\p{L})|(?<!\p{L})(?:(?:sửa|đổi|chỉnh) lại (?:đề|cặp)|(?:để|cho) không trùng (?:đáp án|kết quả))(?!\p{L})/iu;

/** Lời nháp lọt vào cặp nối: "2/3 (sai, cần khác)" (đo 27/12). */
const DRAFT_NOTE = /\((?:sai|nhầm|trùng|lặp|wrong|duplicate|repeated)(?:\s*[,;:–-]|\s+(?:(?:với|with|of)\s+)?(?:cặp|pair)\s*(?:số\s*)?\d)[^()]*\)/iu;

// Máy chấm phát âm chấm theo đúng câu mẫu: URL, công thức, ký hiệu, emoji không đọc to được (hợp đồng V2 trang 10).
const UNREADABLE = /https?:\/\/|www\.|\p{Extended_Pictographic}|[=+*/\\^<>{}[\]$#@_|~%]/u;

// ---- Cách gõ tương đương của đáp án ô điền: học sinh gõ trên điện thoại (không có phím ×, ÷, −; dấu thập phân là dấu phẩy) ----
// App và API gợi ý chấm bằng cách so chữ với `answers` (chỉ bỏ hoa/thường và khoảng trắng thừa) → mọi cách gõ phải có sẵn trong danh sách.

/** Đáp án viết bằng công thức ("$5$", "$2 \times 3$", "\frac{\sqrt{2}}{2}", "x^{n-1}") → chữ thường học sinh gõ được; lệnh lạ thì giữ. */
function plainAnswer(a: string, language: string): string {
    if (!/\$[^$]+\$|\\[a-z]|\^\{/i.test(a)) return a;
    // Chuỗi code, đường dẫn ("C:\\temp", "\\\\n") và ngoặc tập hợp không phải công thức.
    if (/\\\\|^[A-Za-z]:\\/.test(a) || (!a.includes("\\") && /[{}]/.test(a.replace(/[\^_]\{[^{}]*\}/g, "")))) return a;
    // "10^12" không ngoặc: LaTeX chỉ đưa một chữ số lên mũ; "\\frac{-1}{2}" → "-1/2" chứ không "(-1)/2".
    const plain = latexToPlain(a.replace(/\$/g, "").replace(/\^(-?\d{2,}|-\d)/g, "^{$1}"))?.replace(/(?<=(?:^|[=(])\s*)\((-[\p{L}\p{N}.,]+)\)\//gu, "$1/");
    return (language === "vi" ? plain?.replace(/÷/g, ":") : plain) || a;
}
const FROM_SUPER = Object.fromEntries(Object.entries(SUPERSCRIPT).map(([plain, small]) => [small, plain === "−" ? "-" : plain]));
const SUPERS = new RegExp(`[${Object.keys(FROM_SUPER).join("")}]+`, "gu");
const FROM_SUB = Object.fromEntries(Object.entries(SUBSCRIPT).map(([plain, small]) => [small, plain === "−" ? "-" : plain]));
const SUBS = new RegExp(`[${Object.keys(FROM_SUB).join("")}]+`, "gu");
const MATH_FORM = new RegExp(`[√π^]|${SUPERS.source}|(?<!\\p{L})(?:sin|cos|tan|cot|log|ln)\\s*\\(?\\p{L}(?!\\p{L})`, "u");
/**
 * Bàn phím không có √, π, ², mà moov-app so từng ký tự: "√3/2" ↔ "căn 3/2", "sqrt(3)/2"; "x²" ↔ "x^2"; "cos x" ↔ "cosx" (đo 27/12: 9/54 bài chỉ nhận ký hiệu hay mã LaTeX).
 */
function mathForms(t: string, language: string): string[] {
    // "H₂O" gõ "H2O", "x₁" gõ "x1", "x_1"; "xₙ₊₁" chỉ "x_(n+1)" ("xn+1" là số khác).
    if (t.search(SUBS) >= 0) {
        const typed = [...t.matchAll(SUBS)].some((m) => /[₊₋]/.test(m[0])) ? [] : [t.replace(SUBS, (m) => [...m].map((ch) => FROM_SUB[ch]).join(""))];
        typed.push(t.replace(SUBS, (m) => { const x = [...m].map((ch) => FROM_SUB[ch]).join(""); return /^\p{L}$|^\d+$/u.test(x) ? `_${x}` : `_(${x})`; }));
        return [...typed, ...typed.flatMap((x) => mathForms(x, language))];
    }
    if (!MATH_FORM.test(t) || /[∛∜]|[⁰¹²³⁴-⁹]√/u.test(t)) return [];
    const powers = (wrap: RegExp) => t.replace(SUPERS, (m) => { const x = [...m].map((ch) => FROM_SUPER[ch]).join(""); return wrap.test(x) ? `^(${x})` : `^${x}`; });
    // "10¹²" gõ "10^12"; "10⁻³" gõ "10^-3" hay "10^(-3)"; "xⁿ⁻¹" phải có ngoặc.
    const power = powers(/^.+[^\d]|[^\d-]./u);
    const small = /\^[^\s]*\^/.test(t) ? t : t.replace(/\^(\d)(?!\d)/g, (_, d: string) => SUPERSCRIPT[d]!);
    // "1/(cos² x)": học sinh hay bỏ ngoặc quanh đúng một hàm.
    const loose = power.replace(/\/\(((?:sin|cos|tan|cot|log|ln)(?:\^\d)? ?\p{L})\)/gu, "/$1");
    // Chỉ bỏ ngoặc quanh một số hay một chữ: "√(2/3)" mà nhận "căn 2/3" là nhận cả √2/3.
    const root = (open: (x: string) => string, wrap: string) => (x: string) => x.replace(/([\p{L}\p{N}])?√(\([^()]*\)|\p{N}+(?:[.,]\p{N}+)?|\p{L})/gu, (_, before: string | undefined, arg: string) => {
        const inner = arg.replace(/^\(|\)$/g, "");
        return `${before ? `${before} ` : ""}${/^(?:\p{N}+(?:[.,]\p{N}+)?|\p{L})$/u.test(inner) ? open(inner) : `${wrap}(${inner})`}`;
    });
    const spoken = !t.includes("√") ? [] : language === "vi" ? [root((x) => `căn ${x}`, "căn"), root((x) => `can ${x}`, "can"), root((x) => `sqrt(${x})`, "sqrt"), root((x) => `căn(${x})`, "căn")] : [root((x) => `sqrt(${x})`, "sqrt"), root((x) => `sqrt ${x}`, "sqrt")];
    const typed = [...spoken.map((f) => f(power)), loose, power, powers(/^-|^.+[^\d]|[^\d-]./u), small];
    const keys = [...typed.map((x) => x.replace(/π/g, "pi")), ...typed].flatMap((x) => (!x.includes("×") ? [x] : [x, x.replace(/×/g, "*"), ...(/\p{L}\s*×|×\s*\p{L}/u.test(x) ? [] : [x.replace(/×/g, "x")])]));
    // Bỏ khoảng trắng, trừ giữa hai số ("2 1/4" thành "21/4") và khi có chữ thường ("return x ^ y").
    const wordy = (t.match(/\p{L}{2,}/gu) ?? []).some((w) => /^(?:if|in|or|do|is|as)$/.test(w) || (w.length > 2 && !/^(?:sin|cos|tan|cot|log|ln)\p{L}?$/u.test(w)));
    return [...keys, ...(wordy ? [] : [...keys, t].map((x) => x.replace(/(?<!\d)\s+|\s+(?!\d)/g, "")))];
}
/** Chỉ gồm số và phép tính, có ít nhất một phép tính giữa hai số ("6 + 6", "12:4"); giờ "7:30" không tính. */
const isExpression = (t: string) => !/[xX]\s*$/.test(t) && /^[\d\s.,()+\-×xX*·÷:/=]+$/.test(t) && /\d\s*[+\-×xX*·÷:/=]\s*-?\d/.test(t) && !/^\d{1,2}:\d{2}$/.test(t) && !/^\d+\/\d+(?:\/\d+)?$/.test(t)
    // Hỗn số "2 1/3": coi là phép tính thì ghép thành "21/3" và nhận đáp án sai đó (đo 27/12).
    && ![...t.matchAll(/\d\s+([1-9]\d*)\s*\/\s*(\d+)/g)].some((m) => Number(m[1]) < Number(m[2]));
/** Hai kiểu đặt dấu thanh ở vần oa, oe, uy: "khỏe" ↔ "khoẻ" (SGK), "thủy" ↔ "thuỷ"; moov-app so từng chữ nên phải nhận cả hai. "của", "quý", "ngoái" không đổi. */
function tonePlacements(answer: string): string[] {
    const d = answer.normalize("NFD");
    const T = "[\\u0300\\u0301\\u0303\\u0309\\u0323]";
    const end = "(?![\\p{L}\\p{M}])";
    return [
        d.replace(new RegExp(`(o)(${T})([ae])${end}|(?<!q)(u)(${T})(y)${end}`, "giu"), (_, a, t, b, u, v, y) => (a ? a + b + t : u + y + v)),
        d.replace(new RegExp(`(o)([ae])(${T})${end}|(?<!q)(u)(y)(${T})${end}`, "giu"), (_, a, b, t, u, y, v) => (a ? a + t + b : u + v + y)),
    ].map((x) => x.normalize("NFC"));
}
/** Ngoặc học sinh hay bỏ khi gõ phân số: "3/(-4)" → "3/-4", "-b/(2a)" → "-b/2a", "(1/2)x" → "1/2x". */
const bareFraction = (t: string) => t.replace(/\/\((-\p{N}+(?:[.,]\p{N}+)?|-?\p{N}*\p{L})\)/gu, "/$1").replace(/(?<![\p{L}\p{N})]\s*)\((-?\p{N}+\/\p{N}+)\)(?=\s*\p{L})/gu, "$1");
/** Các cách gõ khác của một đáp án (không gồm chính nó). */
export function typedForms(answer: string, language: string): string[] {
    const forms: string[] = [];
    const trimmed = answer.trim();
    // "Hà Nội." → "Hà Nội": dấu câu cuối không phải phần đáp án.
    const base = trimmed.replace(/(?<=[\p{L}\p{N})])[.!?;,]+$/u, "").replace(/[−–]/g, "-");
    forms.push(base);
    if (language === "vi") forms.push(...tonePlacements(base));
    const bare = bareFraction(base);
    if (bare !== base) forms.push(bare);
    forms.push(...mathForms(base, language));
    // "x = -1/2": x là ẩn chứ không phải dấu nhân; đổi cách gõ của vế phải.
    const equation = /^(\p{L})\s*=\s*([^=]+)$/u.exec(base);
    if (equation) {
        forms.push(...[equation[2]!, equation[2]!.replace(/(?<!\d)\s+|\s+(?!\d)/g, ""), ...typedForms(equation[2]!, language)].flatMap((v) => [`${equation[1]}=${v}`, `${equation[1]} = ${v}`]));
    } else if (isExpression(base)) {
        const tokens = base.match(/(?<=^\s*|[+\-×xX*·÷:/=(]\s*)-\d+(?:[.,]\d+)?|\d+(?:[.,]\d+)?|[+\-×xX*·÷:/=()]/g) ?? [];
        const muls = ["×", "x", "*"];
        const divs = language === "vi" ? [":", "÷", "/"] : ["÷", "/", ":"];
        for (const mul of muls) {
            for (const div of divs) {
                for (const spaced of [true, false]) {
                    const parts = tokens.map((t) => (/^[×xX*·]$/.test(t) ? mul : /^[÷:/]$/.test(t) ? div : t));
                    forms.push(parts.map((t) => (spaced && /^[+\-×x*÷:/=]$/.test(t) ? ` ${t} ` : t)).join("").replace(/\s+/g, " ").replace(/\( /g, "(").replace(/ \)/g, ")").trim());
                }
            }
        }
    } else {
        // "2,5" ↔ "2.5"; "12 cm" ↔ "12cm", "50 %" ↔ "50%"; tách hàng nghìn ("384,000" tiếng Anh, "1.500" tiếng Việt) → "384000".
        const m = /^(-?\d+(?:[.,]\d+)*)\s*(%|°[CF]?|\p{L}[\p{L}²³/]*)?$/u.exec(base);
        if (m) {
            // Tiếng Việt, Pháp, Tây Ban Nha, Indonesia: dấu phẩy là dấu thập phân, dấu chấm tách hàng nghìn.
            const comma = /^(?:vi|fr|es|id)$/.test(language);
            const group = comma ? "." : ",";
            // "0.707" là số thập phân, không phải nhóm hàng nghìn ("0707").
            const zero = /^-?0[.,]\d+$/.test(m[1]!);
            const grouped = !zero && new RegExp(`^-?\\d{1,3}(?:\\${group}\\d{3})+$`).test(m[1]!);
            // Đúng 3 chữ số sau dấu ("1,500", "1.500") thì đổi dấu là thành số khác ở ngôn ngữ kia → không đổi.
            const numbers = grouped ? [m[1]!, m[1]!.replaceAll(group, "")] : zero || (comma ? /^-?\d+[.,](?!\d{3}$)\d+$/ : /^-?\d+\.(?!\d{3}$)\d+$/).test(m[1]!) ? [m[1]!, m[1]!.replace(/[.,]/, (c) => (c === "," ? "." : ","))] : [m[1]!];
            for (const n of numbers) forms.push(...(m[2] ? [`${n} ${m[2]}`, `${n}${m[2]}`] : [n]));
        }
    }
    if (bare !== base) forms.push(...typedForms(bare, language));
    return [...new Set(forms)].filter((f) => f && f !== answer && f.length <= 100);
}
/**
 * Model chừa ô mà vẫn viết luôn đáp án cạnh ô (web prod 09/12: "Mẹ em đi {{1}} chợ" đáp án "chợ" → "đi chợ chợ"; "rất {{2}} cảm động" đáp án
 * "cảm" → "rất cảm cảm động"): bỏ chữ lặp khỏi câu. Chỉ xét chữ có chữ cái, đứng sát ô, trùng chữ đầu/cuối của đáp án hiện cho học sinh.
 */
/** Chữ chỉ có phụ âm ("ch", "tr", "đ"): không thể là cả một chữ tiếng Việt. */
const consonantsOnly = (w: string) => /^\p{L}{1,3}$/u.test(w) && !/[aeiouy]/i.test(noMarks(w));
const VI_INITIALS = new Set("b c ch d đ g gh gi h k kh l m n ng ngh nh p ph q r s t th tr v x".split(" "));
/** Bài chính tả âm đầu tiếng Việt ("Chính tả: phân biệt ch/tr", "s hay x"): ô điền có thể chỉ là phụ âm đầu của chữ. */
type LessonText = { content_language: string; subject?: string | null; topic?: string | null; objective?: string | null; instructions?: string | null };
const lessonText = (input: LessonText, title: string) => [input.topic, input.objective, teacherInstructions(input.instructions), title].filter(Boolean).join(" ").normalize("NFC").toLowerCase();
const SPELLING_CUE = /chính tả|chinh ta|âm đầu|am dau|phụ âm|phu am/u;
/**
 * Phụ âm đầu bài đang luyện ("ch/tr", "s hay x", "d/gi/r" → ["d", "gi", "r"]). Chỉ phụ âm đầu tiếng Việt: "cm/m", "kg hay g", "BC/CD" là đơn vị, đoạn thẳng.
 * Cặp một chữ cái ("s/x", "l/n") cần dấu hiệu bài chính tả: "m/s", "v = s/t", "p hoặc q" là đơn vị, công thức, mệnh đề (review 21/12).
 */
/** Môn Tiếng Việt, Ngữ văn hay không ghi môn, và không phải bài tiếng Anh: "phân biệt c/k" ở môn Tiếng Anh, Vật lí không phải chính tả tiếng Việt. */
const vietnameseLesson = (input: LessonText) => /^$|tiếng việt|tieng viet|ngữ văn|ngu van/u.test((input.subject ?? "").normalize("NFC").toLowerCase().trim()) && !/(?:tiếng|tieng) anh|english/u.test(lessonText(input, ""));
export function lessonInitials(input: LessonText, title = ""): string[] {
    if (input.content_language !== "vi") return [];
    const t = lessonText(input, title);
    const cue = SPELLING_CUE.test(t) || /tiếng việt|tieng viet/u.test((input.subject ?? "").normalize("NFC").toLowerCase());
    const chains = [...t.matchAll(/(?<!\p{L})(?<![\d=]\s*)\p{L}{1,3}(?:\s*(?:\/|hay|hoặc|hoac)\s*\p{L}{1,3})+(?![\p{L}\d]|\s*[=\d])/gu)];
    // "phân biệt s x", "l và n", "r, d hoặc gi", "s - x": dấu ngăn mơ hồ nên chỉ nhận khi đứng đầu chủ đề hay ngay sau "phân biệt", "điền"… ("Phân biệt vitamin C, K",
    // "bạn N và L", "chữ hoa L, N" không phải), và các âm phải cùng một nhóm dễ lẫn ("Âm b, c" là bài chữ cái).
    const SEP = String.raw`(?:\s*[/,–-]\s*|\s+(?:(?:hay|hoặc|hoac|và|va|với|voi)\s+)?)`;
    // "âm ch và âm tr": chữ "âm" lặp lại trước từng âm.
    const NEXT = String.raw`${SEP}(?:(?:âm|am|chữ|chu)\s+(?:(?:đầu|dau)\s+)?)?`;
    // "giữa", "đọc" cần chữ "âm" hay âm hai chữ cái theo sau: "Hệ thức giữa d và R", "nhiệt độ giữa C và K" là công thức (review 27/12).
    const BETWEEN = String.raw`(?:giữa|giua|đọc|doc)(?=\s+(?:(?:các|cac|cặp|cap|hai)\s+)?(?:(?:phụ|phu)\s+)?(?:âm|am)(?!\p{L})|[^.:;]{0,12}?(?<!\p{L})(?:ch|tr|gi|gh|ngh)(?!\p{L}))`;
    const BEFORE = String.raw`(?:${cue ? "^|" : ""}(?<!\p{L})(?:(?:phân biệt|phan biet)(?:\s+(?:giữa|giua|(?:cách|cach) (?:đọc|doc)))?|điền|dien|luyện|luyen|chính tả|chinh ta|quy tắc viết|quy tac viet|cách viết|cach viet|${BETWEEN}|phát âm|phat am|âm đầu|am dau)\s*[:(]?\s*(?<!\p{L}))(?:(?:các|cac|cặp|cap|hai)\s+)?(?:(?:tiếng|tieng|từ|tu|chữ|chu) (?:có|co|bắt đầu bằng|bat dau bang)\s+)?(?:(?:phụ|phu)\s+)?(?:(?:âm|am|chữ|chu)\s+(?:(?:đầu|dau)\s+)?)?`;
    const listed = vietnameseLesson(input) ? INITIAL_PHRASES.map((g) => {
        const x = `(?:${Object.keys(g).sort((a, b) => b.length - a.length).join("|")})(?!\\p{L})`;
        return new RegExp(`${BEFORE}(${x}(?:${NEXT}${x})+)(?!\\d|\\s*[=\\d]|${NEXT}[bcdđghklmnpqrstvx]{1,3}(?!\\p{L}))`, "u").exec(t)?.[1]!.split(new RegExp(NEXT, "u"));
    }).find(Boolean) : undefined;
    const chained = [...new Set(chains.flatMap((m) => {
        const parts = m[0].split(/\s*(?:\/|hay|hoặc|hoac)\s*/u);
        // "phân biệt" chỉ tính khi đứng ngay trước chuỗi ("Phân biệt s/x"); "Phân biệt đơn vị m/s và km/h" là bài Vật lý (review 21/12).
        const named = /(?:phân biệt|phan biet)\s+(?:(?:âm|am|chữ|chu)\s+)?$/u.test(t.slice(0, m.index));
        return parts.every((x) => VI_INITIALS.has(x)) && (cue || named || parts.some((x) => x.length > 1)) ? parts : [];
    }))];
    // "l/n, s/x", "c/k/q" có âm ngoài nhóm: giữ đủ âm giáo viên nêu.
    return listed && chained.every((x) => listed.includes(x)) ? [...new Set(listed)] : chained;
}
export function letterLesson(input: LessonText, title = ""): boolean {
    if (input.content_language !== "vi") return false;
    return /chính tả|chinh ta|âm đầu|am dau|phụ âm|phu am/u.test(lessonText(input, title)) || lessonInitials(input, title).length > 0 || (vietnameseLesson(input) && topicLetters(input.topic ?? "").size > 0);
}
// Vần tiếng Việt viết không thanh điệu: nguyên âm (kể cả ă â ê ô ơ ư) + âm cuối. Dấu mũ/móc/trăng là chữ, không phải thanh điệu.
const VI_RHYME = /^[aăâeêioôơuưy]{1,3}(?:ch|nh|ng|[cmnpt])?$/u;
// Ngăn giữa các vần ghi rõ: dấu phẩy/gạch/chéo hoặc "và/hay/hoặc"; chỉ khoảng trắng thì cũng được ("Vần ăn ăt").
const RHYME_OR = String.raw`(?:và|va|hay|hoặc|hoac)`;
const RHYME_MARKS = String.raw`[,;/|+&\-–—]`;
const RHYME_MARK = new RegExp(String.raw`^(?:\s*${RHYME_MARKS}\s*|\s+${RHYME_OR}\s+)`, "u");
// Hết cụm sau một vần: hết ô chữ, dấu câu, ngoặc không mở đầu bằng vần ("Vần ai, ay, ây (tiết 1)"; "Vần ai (ay)", "Vần ai (ay và ây)" thì chưa hết),
// hay "và/hay…" nối sang ý khác.
const RHYME_OR_NEXT = new RegExp(String.raw`^\s+${RHYME_OR}(?!\p{L})`, "u");
const RHYME_IN_PAREN = String.raw`\s*(?=\p{L}{2})${VI_RHYME.source.slice(1, -1)}(?:\s*(?:\)|${RHYME_MARKS})|\s+${RHYME_OR}(?!\p{L}))`;
const RHYME_END = new RegExp(String.raw`^(?:\s*$|\s*[^\p{L}\s(]|\s*\((?!${RHYME_IN_PAREN})|\s+${RHYME_OR}(?!\p{L}))`, "u");
// "uo", "ie", "ye" không mũ/móc không có trong vần nào (uôi/ươi, iê, yê): giáo viên gõ không dấu ("Bai 40: uoi, uoi"), không biết là vần gì.
const isRhyme = (w: string) => w.length >= 2 && VI_RHYME.test(w) && !/uo|ie|ye/u.test(w);
// Chữ thường ngày trông như vần (review 26/12: "Vần ao, em đọc to" ra vần "em", "Ôn vần ông và bà" ra "ông"); cả chủ đề chỉ gồm các chữ này
// ("Anh, em") hay danh sách chỉ cách bằng khoảng trắng ("Học vần anh em") không phải bài vần.
const RHYME_LOOKALIKES = new Set("em anh ai ông ăn yêu im".split(" "));
// Trong danh sách sau chữ "vần" còn tiếng gọi/than "ơi, ôi" ("Vần ao, ơi các con…"); danh sách "ôi, ơi" vẫn là bài vần SGK.
const LIST_LOOKALIKES = new Set([...RHYME_LOOKALIKES, "ơi", "ôi"]);
/**
 * Danh sách vần ngay đầu `text` (sau chữ "vần"): dài nhất mà hết cụm (dấu câu, hết ô chữ, "và/hay…" nối sang ý khác; chữ trông như vần nối "và"
 * thì chưa hết: "Vần ao, em và bạn"). Còn đọc được chữ dạng vần quá chỗ hết cụm ("Vần ao, em đọc to": "em" là vần hay người? "Vần ươu - Ôn tập":
 * "ôn" là vần hay "ôn tập"?) hay vần lặp thì không chắc: đã có vần thì trả null (cả bài để nguyên như bài thường), vì danh sách sai dời mất ô đúng
 * (review 26/12 vòng 3–5: "Vần iêu, yêu và luyện đọc" từng ra mỗi "iêu"); chưa có vần nào thì rỗng (chỗ nhắc này không nêu vần).
 */
function rhymesAt(text: string): string[] | null {
    const found: string[] = [];
    const marks: boolean[] = []; // marks[k]: chỗ ngăn sau found[k] ghi rõ (dấu hay "và/hay…"), không chỉ khoảng trắng
    let ended: string[] = [];
    for (let at = 0; ;) {
        const w = /^\p{L}+/u.exec(text.slice(at));
        if (!w || !isRhyme(w[0])) break;
        found.push(w[0]);
        at += w[0].length;
        const rest = text.slice(at);
        if (RHYME_END.test(rest) && !(LIST_LOOKALIKES.has(w[0]) && RHYME_OR_NEXT.test(rest))) ended = [...found];
        const sep = RHYME_MARK.exec(rest) ?? /^\s+/u.exec(rest);
        if (!sep) break;
        marks.push(RHYME_MARK.test(rest));
        at += sep[0].length;
    }
    if (found.length > ended.length || new Set(ended).size < ended.length) return ended.length ? null : [];
    if (ended.length >= 2 && ended.every((x) => RHYME_LOOKALIKES.has(x)) && !marks.slice(0, ended.length - 1).some(Boolean)) return [];
    return ended;
}
// Vần giáo viên loại ra ("Tránh vần eo", "không dùng vần eo") không phải vần đang luyện.
const NOT_RHYME = /(?<!\p{L})(?:không|khong|tránh|đừng|trừ)(?:\s+\p{L}+){0,2}\s*$/u;
/**
 * Vần bài đang luyện: danh sách đi sau chữ "vần" ("Vần ao, au", "luyện vần an và at", "Vần ăn ăt"), hoặc cả chủ đề bài Tiếng Việt (bỏ "Bài N")
 * là danh sách vần ("Bài 40: uôi, ươi"). Vần ≥ 2 chữ cái, không thanh điệu: "a, b", "o, ô" là bài chữ cái; "đánh vần các tiếng" không phải danh sách vần.
 * Xét riêng từng ô chữ (review 26/12: nối chủ đề "Vần ao, au" với mục tiêu "Em đọc…" thì ra vần "em"). Bài gộp âm đầu ("phân biệt ch/tr, vần ao/au")
 * để đường bài âm đầu lo: dời ô sang chữ mang vần thì mất ô âm đầu.
 */
export function lessonRhymes(input: LessonText): string[] {
    if (input.content_language !== "vi" || lessonInitials(input).length) return [];
    const topic = (input.topic ?? "").normalize("NFC").toLowerCase();
    // Bài thơ lớp lớn ("vần liền, vần cách, vần ôm"): "ôm" là cách gieo vần, không phải vần đang luyện.
    if (/vần (?:liền|cách|chân|lưng)|gieo vần/u.test([topic, input.objective, input.instructions].filter(Boolean).join(" ").normalize("NFC").toLowerCase())) return [];
    // Mục tiêu là của cả bài học, job moov-app gửi kèm mọi bài tập, cả bài đọc hiểu (review 26/12): chỉ đọc khi chủ đề trống hay nói về vần.
    const objective = !topic.trim() || /(?<!\p{L})vần(?!\p{L})/u.test(topic) ? input.objective : null;
    const fields = [topic, objective, teacherInstructions(input.instructions)].filter(Boolean).map((f) => f!.normalize("NFC").toLowerCase());
    const named: string[] = [];
    for (const f of fields) {
        for (const m of f.matchAll(/(?<!\p{L})vần\s*:?\s*/gu)) {
            const list = NOT_RHYME.test(f.slice(0, m.index)) ? null : rhymesAt(f.slice(m.index + m[0].length));
            if (!list) return [];
            named.push(...list);
        }
    }
    const parts = topic.replace(/^\s*(?:bài|bai)\s*\d+\s*[:.\-–]?\s*/u, "").replace(/[.!?…]+\s*$/u, "").trim().split(new RegExp(String.raw`\s*${RHYME_MARKS}\s*`, "u"));
    const whole = /tiếng việt|tieng viet/u.test((input.subject ?? "").normalize("NFC").toLowerCase()) && parts.length >= 2 && new Set(parts).size === parts.length && parts.every(isRhyme) && parts.some((x) => !RHYME_LOOKALIKES.has(x)) ? parts : [];
    return [...new Set([...named, ...whole])];
}
// Âm đầu khi tách vần: "qu" theo SGK ("quả" = qu + a, không phải q + ua), không có "q" đứng riêng.
const RHYME_INITIALS = new Set([...VI_INITIALS, "qu"].filter((x) => x !== "q"));
/**
 * Chữ `w` có tiếng mang một vần trong `rhymes`; thử mọi cách tách âm đầu, bỏ thanh điệu. "gi" trước nguyên âm là âm đầu ("già" = gi + a); chỉ
 * tách g + i… khi sau "gi" là phụ âm hay "ê" ("gìn" = g + in, "giếng" = g + iêng).
 */
export function hasRhyme(w: string, rhymes: string[]): boolean {
    return w.split(/[^\p{L}\p{M}]+/u).some((syllable) => {
        const s = toneless(syllable).toLowerCase();
        const splits = (k: number) => k === 0 || (RHYME_INITIALS.has(s.slice(0, k)) && !(k === 1 && s.startsWith("gi") && /[aăâeioôơuưy]/u.test(s[2] ?? "")));
        return [0, 1, 2, 3].some((k) => k < s.length && splits(k) && rhymes.includes(s.slice(k)));
    });
}
/**
 * Ô cả chữ trong bài âm đầu (live 21/12: "Con {{1}} đang gặm cỏ" đáp án "trâu", bé điền "bò" cũng hợp) → chỉ để trống âm đầu như SGK:
 * "Con {{1}}âu đang gặm cỏ", đáp án "tr". Chỉ chữ một tiếng bắt đầu bằng âm đầu đang luyện, ngay sau là nguyên âm.
 */
export function blankInitials(text: string, blanks: { answers: string[] }[], initials: string[], phrases = false): string {
    const longestFirst = [...initials].sort((a, b) => b.length - a.length);
    blanks.forEach((b, i) => {
        let word = (b.answers[0] ?? "").trim();
        const tag = `{{${i + 1}}}`;
        // `phrases` (bài mà chủ đề là phân biệt âm đầu): ô cả cụm ("mua {{1}} để rửa tay", đáp án "xà phòng") thì viết sẵn cụm, chỉ để trống âm đầu của tiếng cuối mang âm đang luyện.
        const parts = word.split(/\s+/);
        const at = phrases && parts.length > 1 ? parts.map((x) => longestFirst.some((y) => x.toLowerCase().startsWith(y) && /^[aeiouy]\p{L}*$/iu.test(noMarks(x.slice(y.length))))).lastIndexOf(true) : -1;
        if (at >= 0) {
            text = text.replace(tag, [...parts.slice(0, at), tag, ...parts.slice(at + 1)].join(" "));
            word = parts[at]!;
        }
        const initial = longestFirst.find((x) => word.toLowerCase().startsWith(x) && /^[aeiouy]/i.test(noMarks(word.slice(x.length))));
        if (!initial || !/^\p{L}+$/u.test(word)) return;
        const rest = word.slice(initial.length);
        const after = text.slice(text.indexOf(tag) + tag.length);
        // "{{1}}âu" đáp án "trâu" (model đã viết phần còn lại): chỉ sửa đáp án, kẻo thành "trâuâu" (review 21/12).
        if (/^\p{L}/u.test(after) && !after.toLowerCase().startsWith(rest.toLowerCase())) return;
        if (!/^\p{L}/u.test(after)) text = text.replace(tag, tag + rest);
        b.answers = [word.slice(0, initial.length)];
    });
    return text;
}
export function dropEchoes(text: string, blanks: { answers: string[] }[], letters = false): string {
    const esc = (w: string) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return blanks.reduce((t, b, i) => {
        const words = (b.answers[0] ?? "").trim().split(/\s+/);
        const [first, last] = [words[0] ?? "", words.at(-1) ?? ""];
        const word = (w: string) => /\p{L}/u.test(w);
        if (word(last)) t = t.replace(new RegExp(`(\\{\\{${i + 1}\\}\\})[ \\t]+${esc(last)}(?![\\p{L}\\p{N}])`, "iu"), "$1");
        if (word(first)) t = t.replace(new RegExp(`(?<![\\p{L}\\p{N}])${esc(first)}[ \\t]+(\\{\\{${i + 1}\\}\\})`, "iu"), "$1");
        // Ô điền phụ âm đầu ("ch", "tr") mà model viết cả chữ sau ô (tester 21/12: "Mẹ đi {{1}} chợ" đáp án "ch") → dính ô vào phần còn lại như SGK ("đi {{1}}ợ").
        // Chỉ bài chính tả âm đầu (review 21/12: "Chữ {{1}} có trong từ cá" đáp án "c", "2 {{1}} mỗi bên" đáp án "m" không được dính).
        if (letters && words.length === 1 && consonantsOnly(first)) {
            t = t.replace(new RegExp(`(\\{\\{${i + 1}\\}\\})[ \\t]+${esc(first)}(?=\\p{L})`, "iu"), "$1");
        }
        // "{{4}}hỉ ngơi" đáp án "ngh" (đo 27/12): ghép lại thành "nghhỉ". Giữa từ thì hai chữ h là đúng ("wi{{1}}hold" đáp án "th").
        if (words.length === 1 && consonantsOnly(first) && /h$/i.test(first)) t = t.replace(new RegExp(`(?<!\\p{L})(\\{\\{${i + 1}\\}\\})h(?=\\p{L})`, "iu"), "$1");
        return t;
    }, text);
}
// Dấu thanh → dấu kết hợp Unicode (NFD). Tên dấu có cả bản giáo viên gõ không dấu.
const TONES: Record<string, string> = { sắc: "\u0301", sac: "\u0301", huyền: "\u0300", huyen: "\u0300", hỏi: "\u0309", hoi: "\u0309", ngã: "\u0303", nga: "\u0303", nặng: "\u0323", nang: "\u0323" };
const TONE = "sắc|sac|huyền|huyen|hỏi|hoi|ngã|nga|nặng|nang";
/**
 * Dấu thanh bài đang luyện, đọc từ chủ đề, mục tiêu, lời dặn: "dấu hỏi, dấu ngã", "dau hoi va nga", "thanh hỏi", "hỏi/ngã".
 * "dấu hỏi chấm" là dấu câu, không tính.
 */
export function practisedTones(input: { topic?: string | null; objective?: string | null; instructions?: string | null }): string[] {
    const t = [input.topic, input.objective, teacherInstructions(input.instructions)].filter(Boolean).join(" ").normalize("NFC").toLowerCase().replace(/(?:dấu|dau) (?:hỏi|hoi) (?:chấm|cham|cuối câu|cuoi cau)/g, " ");
    // Bài dấu câu ("Dấu câu: dấu chấm, dấu hỏi, dấu chấm than"): "dấu hỏi" ở đây là dấu "?".
    if (/(?<!\p{L})(?:dấu|dau) (?:câu|cau|chấm|cham|phẩy|phay)(?!\p{L})|(?:chấm|cham) than/u.test(t)) return [];
    const lists = [
        ...t.matchAll(new RegExp(`(?<!\\p{L})(?:dấu|dau|thanh) (?:${TONE})(?:\\s*(?:[,/]|và|va|hay|hoặc|hoac)\\s*(?:(?:dấu|dau|thanh) )?(?:${TONE}))*(?!\\p{L})`, "gu")),
        ...t.matchAll(new RegExp(`(?<!\\p{L})(?:${TONE})\\s*/\\s*(?:${TONE})(?!\\p{L})`, "gu")),
    ].map((m) => m[0]);
    return [...new Set(lists.flatMap((l) => l.match(new RegExp(`(?<!\\p{L})(?:${TONE})(?!\\p{L})`, "gu")) ?? []).map((w) => TONES[w]!))];
}
/** Câu chứa vị trí `at`: [đầu, vị trí dấu hết câu). Hết câu: . ! ? xuống dòng; dấu chấm giữa hai chữ số ("2.5"), sau "Mr", "Dr" hay trong "7 a.m." không tính. */
function sentenceAround(text: string, at: number): [number, number] {
    const stop = (k: number) => /[!?\n]/.test(text[k]!) || (text[k] === "." && !/\d/.test(text[k + 1] ?? "") && !/(?<!\p{L})(?:Mrs?|Ms|Dr|[ap]|[ap]\.m)$/u.test(text.slice(Math.max(0, k - 4), k)));
    let start = at;
    while (start > 0 && !stop(start - 1)) start--;
    let end = at;
    while (end < text.length && !stop(end)) end++;
    return [start, end];
}
/** Lời giải bài luyện dấu thanh do server viết: model hay nói sai dấu (đo 09/12: 2/3 bài ghi "vẽ mang dấu hỏi"). */
function toneExplanation(c: { blanks: { answers: string[] }[] }, tones: string[], instructionLanguage: string): string {
    const marks = (w: string) => Object.entries(TONES).filter(([k, v]) => /[^a-z]/.test(k) && tones.includes(v) && w.normalize("NFD").includes(v)).map(([k]) => `dấu ${k}`);
    const listed = c.blanks.map((b) => `"${b.answers[0]}"${marks(b.answers[0] ?? "").length ? ` (${marks(b.answers[0] ?? "").join(", ")})` : ""}`).join(", ");
    return `${instructionLanguage === "vi" ? "Đáp án" : "Answers"}: ${listed}.`;
}
/**
 * Sửa tại chỗ bài luyện dấu thanh (gọi lại trên bài đã sửa thì không đổi gì): dời ô, điền sẵn ô của câu không có chữ mang dấu, server viết
 * lời giải. Code tự sửa, không bắt làm lại: làm lại thì model chỉ đổi đáp án mà giữ câu (web prod 09/12: "Mỗi buổi sáng, em {{1}} dậy sớm"
 * đáp án "mỗi"). Trả lý do khi bài không dùng được (lỗi cứng): không ô nào luyện đúng dấu, hay câu quá dài để điền sẵn/ghi chữ gợi ý.
 */
function fitToneLesson(c: { text: string; blanks: { answers: string[] }[]; explanation?: unknown }, tones: string[], instructionLanguage: string): string | null {
    const names = Object.entries(TONES).filter(([k, v]) => tones.includes(v) && /[^a-z]/.test(k)).map(([k]) => `dấu ${k}`).join(" or ");
    const { stuck } = fitToneBlanks(c, tones);
    if (stuck.length && stuck.length === c.blanks.length) {
        return `this lesson practises ${names}, but no sentence has a word written with ${names}: write natural sentences that use such words (see "tone_words") and blank those words`;
    }
    // Câu không có chữ mang dấu (đo 09/12: model viết "Mẹ đi {{1}} chợ" cả ở lượt làm lại): điền sẵn ô đó.
    const filled = fillInBlanks(c, stuck);
    if (filled) Object.assign(c, filled);
    if ((stuck.length && !filled) || c.text.length > 1000) return `the text is too long: write at most 800 characters of natural sentences, each using a word written with ${names}`;
    inReadingOrder(c);
    c.explanation = toneExplanation(c, tones, instructionLanguage);
    return null;
}
/**
 * Bài luyện vần (prod 26/12: 5/12 bài "Vần ao, au", "Vần an, at", "uôi, ươi" ra ô "cơm", "chơi", "cà chua", còn chữ mang vần thì viết sẵn trong câu):
 * như bài luyện dấu, ô không mang vần thì dời sang chữ mang vần trong cùng câu ("Nhà em có bàn {{1}}" đáp án "ghế" → ô ở "bàn"), câu không có chữ
 * nào mang vần thì điền sẵn, đổi gì thì server viết lời giải. Không ô nào luyện đúng vần → lỗi cứng.
 */
function fitRhymeLesson(c: { text: string; blanks: { answers: string[] }[]; explanation?: unknown }, rhymes: string[]): string | null {
    const names = rhymes.map((r) => `"${r}"`).join(" or ");
    // Model hay đánh số câu ("1. Bé rất {{1}}. 2. …"): bỏ số, kẻo bước sau bỏ câu nào thì trơ lại số của câu đó.
    c.text = c.text.replace(/(^|\n|[.!?:]\s+)(?:câu\s+)?\(?\d{1,2}[.):/]\s+/giu, "$1");
    const { moved, stuck } = moveBlanks(c, (w) => hasRhyme(w, rhymes));
    if (stuck.length === c.blanks.length) return `this lesson practises the rhymes ${names}, but no blank is a word with ${names}: write natural sentences that each use such a word (see "rhyme_words" when given) and blank that word`;
    const filled = fillInBlanks(c, stuck);
    if (filled) Object.assign(c, filled);
    if (stuck.length && !filled) return `the text is too long: write at most 800 characters of natural sentences, each blanking a word with ${names}`;
    inReadingOrder(c);
    if (moved.length || stuck.length) c.explanation = letterExplanation(c);
    return null;
}
/** Dời ô có thể làm ô sau đứng trước ô trước trong câu ("Bé Mai cùng {{2}} {{1}}."): đánh số lại theo thứ tự đọc (review 26/12; như `dropSentences`, gộp khoảng trắng thừa). */
function inReadingOrder(c: { text: string; blanks: { answers: string[] }[] }): void {
    const ordered = dropSentences(c, []);
    if (ordered) Object.assign(c, ordered);
}
/** Bỏ các câu chứa ô `ns` (câu vô nghĩa), đánh số lại ô còn lại; không còn ô nào thì null. */
export function dropSentences<B extends { answers: string[] }>(c: { text: string; blanks: B[] }, ns: number[]): { text: string; blanks: B[] } | null {
    const spans = ns.flatMap((n) => {
        const at = c.text.indexOf(`{{${n}}}`);
        if (at < 0) return [];
        let [start, end] = sentenceAround(c.text, at);
        // Số thứ tự đứng trước câu ("2. He {{2}} it.", "b.", "Câu 2.") đi theo câu, kẻo còn trơ lại.
        start -= /(?:^|\n|[.!?:]\s+)((?:(?:câu|question)\s+)?(?:\d{1,2}|[a-h])[.)]\s*)$/iu.exec(c.text.slice(0, start))?.[1]?.length ?? 0;
        // Bỏ cả dấu câu và ngoặc đóng đi sau ("tranh...", "cây.”").
        while (/^[.!?…"”’'»)]$/.test(c.text[end + 1] ?? "")) end++;
        // Câu đầu của lượt thoại mà lượt đó còn câu sau ("Tom: I have got a {{3}}. It hurts."): giữ tên người nói.
        if (/^[^\n]*\S/.test(c.text.slice(end + 1))) start += /^\s*\p{Lu}[\p{L} ]{0,20}:\s+/u.exec(c.text.slice(start, end))?.[0].length ?? 0;
        return [[start, end] as [number, number]];
    }).sort((a, b) => b[0] - a[0]);
    let text = c.text;
    for (const [i, [start, end]] of spans.entries()) if (i === 0 || start !== spans[i - 1]![0]) text = text.slice(0, start) + text.slice(end + 1);
    // Bỏ trọn một dòng thì không để lại dòng trống giữa danh sách.
    if (spans.length && !/\n[ \t]*\n/.test(c.text)) text = text.replace(/\n[ \t]*(?=\n)/g, "");
    text = text.replace(/[ \t]{2,}/g, " ").trim();
    const keep = [...text.matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1]));
    if (!keep.length) return null;
    return { text: text.replace(/\{\{(\d+)\}\}/g, (_, k: string) => `{{${keep.indexOf(Number(k)) + 1}}}`), blanks: keep.map((n) => c.blanks[n - 1]!) };
}
/**
 * Bài luyện dấu thanh: ô nào đáp án không mang dấu đang luyện thì dời ô sang chữ mang dấu đó trong cùng câu (đo 09/12: model hay viết "Bé vẽ
 * bức tranh {{2}} đẹp" đáp án "rất"). Rồi ghi chữ đã bỏ dấu đang luyện sau mỗi ô như SGK ("Bé {{1}} (ve) bức tranh."): học sinh biết phải
 * viết chữ nào, chỉ còn phải chọn dấu. Sửa tại chỗ; trả các ô không dời được (cả câu không có chữ nào mang dấu) kèm chữ đã dời.
 */
export function fitToneBlanks(c: { text: string; blanks: { answers: string[] }[] }, tones: string[]): { moved: { n: number; from: string; to: string }[]; stuck: number[] } {
    const has = (w: string) => [...w.normalize("NFD")].some((ch) => tones.includes(ch));
    const bare = (w: string) => [...w.normalize("NFD")].filter((ch) => !tones.includes(ch)).join("").normalize("NFC");
    // Mọi ô chỉ ghi chữ bỏ dấu như SGK: bỏ chữ trong ngoặc model tự ghi sau ô (web prod 09/12: "{{3}} (làm cho sạch)" đáp án "sửa").
    c.text = c.text.normalize("NFC").replace(/(\{\{\d+\}\})[ \t]*\([^()\n]*\)/g, "$1");
    const result = moveBlanks(c, has);
    c.text = c.blanks.reduce((t, b, i) => (has(b.answers[0] ?? "") ? t.replace(`{{${i + 1}}}`, `{{${i + 1}}} (${bare(b.answers[0]!)})`) : t), c.text);
    return result;
}
/** Ô nào đáp án không `has` thì dời ô sang chữ `has` đầu tiên trong cùng câu; trả các ô đã dời và các ô không dời được (câu không có chữ nào). */
function moveBlanks(c: { text: string; blanks: { answers: string[] }[] }, has: (w: string) => boolean): { moved: { n: number; from: string; to: string }[]; stuck: number[] } {
    const moved: { n: number; from: string; to: string }[] = [];
    const stuck: number[] = [];
    // Chữ dạng NFD ("ve" + dấu ngã rời) thì \p{L}+ cắt mất dấu → chuẩn hoá trước khi dò.
    c.text = c.text.normalize("NFC");
    c.blanks.forEach((b, i) => {
        const tag = `{{${i + 1}}}`;
        if (has(b.answers[0] ?? "") || !c.text.includes(tag)) return;
        // Ô sắp dời: bỏ chữ model tự ghi trong ngoặc sau nó (review 26/12: bài vần "Mẹ {{1}} (bạn) rửa bát" dời ô thì ngoặc sót lại giữa câu).
        // Ô đứng yên giữ gợi ý ("Bé thích ăn {{1}} (quả dài, màu vàng).").
        c.text = c.text.replace(new RegExp(String.raw`(\{\{${i + 1}\}\})[ \t]*\([^()\n]*\)`), "$1");
        const at = c.text.indexOf(tag);
        const [start, end] = sentenceAround(c.text, at);
        const sentence = c.text.slice(start, end);
        // Bỏ câu lệnh trước dấu ":" (review 26/12: "Điền vần ao hay au: Bé có {{1}} mới." không được dời ô vào chữ "au" của câu lệnh).
        // Chữ trong ngoặc là chữ gợi ý model tự ghi, không dời ô vào đó.
        const from = sentence.lastIndexOf(":", at - start) + 1;
        // Tên vần ngay sau chữ "vần" ("Tiếng có vần ao là {{1}}.") không phải chữ để điền.
        const word = [...sentence.matchAll(/\p{L}+/gu)].find((m) => m.index >= from && has(m[0]) && !/(?<!\p{L})vần\s+$/u.test(sentence.slice(0, m.index)) && !/^[^()]*\)/.test(sentence.slice(m.index + m[0].length)));
        if (!word) return void stuck.push(i + 1);
        const swapped = (sentence.slice(0, word.index) + "\u0000" + sentence.slice(word.index + word[0].length)).replace(tag, b.answers[0] ?? "").replace("\u0000", tag);
        c.text = c.text.slice(0, start) + swapped + c.text.slice(end);
        moved.push({ n: i + 1, from: b.answers[0] ?? "", to: word[0] });
        c.blanks[i] = { ...b, answers: [word[0]] };
    });
    return { moved, stuck };
}
/** Bỏ hết dấu tiếng Việt ("lục lạp" → "luc lap", "đ" → "d"): học sinh không có bộ gõ tiếng Việt vẫn gõ được. */
export const noMarks = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").replace(/đ/g, "d").replace(/Đ/g, "D").normalize("NFC");
// Cụm của bài dạy dấu/chữ, viết đủ cả bản có dấu và bản giáo viên gõ không dấu. So trên chữ gốc, không bỏ dấu cả câu rồi so:
// "đau sắc" bỏ dấu thành "dau sac" (review 09/12). "vần" chỉ có bản có dấu ("van" trùng "văn", "vấn").
const MARK_LESSON = /(?<!\p{L})(?:chính tả|chinh ta|thanh điệu|thanh dieu|đánh vần|danh van|ghép vần|ghep van|vần|(?:dấu|dau) (?:thanh|sắc|sac|huyền|huyen|hỏi|hoi|ngã|nga|nặng|nang|mũ|mu|móc|moc|trăng|trang))(?!\p{L})/u;
/** Hai chữ khác nhau mà bỏ dấu thì trùng ("nghỉ"/"nghĩ", "ba"/"bà"). */
const markTwins = (words: string[]) => words.some((w, i) => words.some((v, j) => j !== i && v !== w && noMarks(v) === noMarks(w)));
/**
 * Bài dạy chính dấu/chữ tiếng Việt: gõ không dấu là sai đúng thứ đang học → không nhận. Gồm môn/chủ đề Tiếng Việt, các cụm `MARK_LESSON`
 * ở chủ đề, mục tiêu, lời dặn, chữ của bài, và chủ đề phân biệt hai chữ chỉ khác dấu ("Phân biệt nghỉ và nghĩ").
 */
export function marksMatter(input: { subject?: string | null; topic?: string | null; objective?: string | null; instructions?: string | null }, text = ""): boolean {
    const lower = (parts: unknown[]) => parts.filter(Boolean).join(" ").normalize("NFC").toLowerCase();
    const title = lower([input.subject, input.topic]);
    return /tiếng việt|tieng viet/.test(lower([title, input.objective])) || MARK_LESSON.test(lower([input.topic, input.objective, teacherInstructions(input.instructions), text])) || markTwins([...new Set(title.match(/\p{L}+/gu) ?? [])]);
}
/**
 * Bài tiếng Việt nhận đáp án gõ không dấu ("luc lap" cho "lục lạp", user chốt 09/12), trừ bài dạy chính dấu/chữ và bài có hai ô mà đáp án
 * chỉ khác dấu (ô "ba", ô "bà": nhận "ba" cho ô "bà" là chấm sai). `groups`: đáp án từng ô.
 */
export function acceptsUnmarked(input: Parameters<typeof marksMatter>[0] & { content_language: string }, text: string, groups: unknown[][] = []): boolean {
    // Đáp án riêng của từng ô, viết thường, bỏ bản không dấu của đáp án khác cùng ô (bài đã dựng hay model tự viết "Ha Noi" cạnh "Hà Nội").
    const own = groups.map((g) => {
        const l = g.map((x) => String(x).normalize("NFC").trim().toLowerCase());
        return l.filter((x) => !l.some((o) => o !== x && noMarks(o) === x));
    });
    const twins = own.some((g, i) => own.some((h, j) => j > i && g.some((x) => h.some((y) => x !== y && noMarks(x) === noMarks(y)))));
    return input.content_language === "vi" && !twins && !marksMatter(input, text);
}
/**
 * Đáp án model viết luôn giữ (đáp án đầu là đáp án hiện cho học sinh), rồi bản không dấu (khi `unmarked`), rồi các cách gõ của đáp án đầu,
 * rồi của các đáp án còn lại; tối đa 10.
 */
export function withTypedForms(answers: string[], language: string, shownAs: (a: string) => string = (a) => a, unmarked = false): string[] {
    const plain = answers.map((a) => plainAnswer(a, language));
    const shown = shownAs(plain[0]!).length <= 100 ? shownAs(plain[0]!) : plain[0]!;
    const keep = [...new Set([shown, ...plain.slice(1), plain[0]!])];
    const extra = [...new Set([...(unmarked ? keep.map(noMarks) : []), ...typedForms(shown, language), ...plain.flatMap((a) => typedForms(a, language))])].filter((f) => !keep.includes(f));
    return [...keep, ...extra].slice(0, 10);
}
/** Đáp án `a` là cách gõ server tự thêm cho đáp án `of` (bản không dấu, "2.5" của "2,5", "2x3" của "2 × 3"), không phải đáp án riêng. */
export const isTypedFormOf = (a: string, of: string, language: string) => a !== of && ((language === "vi" && noMarks(of) === a) || typedForms(of, language).includes(a));

/**
 * Nhóm từ so sánh cùng nghĩa theo ngôn ngữ bài, kèm dấu. Không có nhóm "bằng" ("Cái bàn làm {{1}} gỗ" đáp "bằng" mà nhận "=" là chấm sai); tiếng Anh không
 * gộp fewer/less, more/bigger (bài ngữ pháp dạy chính chỗ khác nhau đó).
 */
const COMPARE_WORDS: Record<string, string[][]> = {
    vi: [["bé hơn", "nhỏ hơn", "ít hơn", "<"], ["lớn hơn", "to hơn", "nhiều hơn", ">"]],
    en: [["less than", "smaller than", "<"], ["greater than", "bigger than", "larger than", ">"]],
};
/**
 * Từ cùng nghĩa ô `{{n}}` được nhận thêm: chỉ khi đáp án là chữ trong một nhóm và câu chứa ô so sánh hai số ("3 {{1}} 5") hay hai lượng ("Số mèo {{1}} số chó",
 * "the number of cats is {{1}} the number of dogs"). "Anh {{1}} em ba tuổi", "I like cats {{1}} dogs" không phải phép so sánh số: giữ nguyên.
 */
export const COMPARE_WORDS_ALL = Object.values(COMPARE_WORDS).flat(2);
/** Nhóm từ so sánh (mọi ngôn ngữ) chứa một đáp án chữ của ô, hoặc undefined. */
export const compareGroup = (answers: string[]) =>
    Object.values(COMPARE_WORDS).flat().find((g) => answers.some((a) => /\p{L}/u.test(a) && g.some((w) => noMarks(w) === noMarks(a.trim().toLowerCase()))));

export function compareSynonyms(text: string, n: number, answers: string[], language: string): string[] {
    const group = (COMPARE_WORDS[language] ?? []).find((g) => answers.some((a) => /\p{L}/u.test(a) && g.includes(a.trim().toLowerCase())));
    if (!group) return [];
    // Vế câu chứa ô ("Lan 8 tuổi, Lan {{1}} em 2 tuổi": vế "Lan {{1}} em 2 tuổi" không so hai số); ", " có khoảng trắng nên "1,5" không bị tách.
    const sentence = text.split(/[.!?\n]|[,;:]\s/).find((x) => x.includes(`{{${n}}}`)) ?? "";
    const [left = "", right = ""] = sentence.split(`{{${n}}}`);
    const quantity = (side: string) => /\d/.test(side) || /(?<!\p{L})số(?!\p{L})|\bnumber of\b/iu.test(side);
    if (!quantity(left) || !quantity(right)) return [];
    return group.filter((w) => !answers.some((a) => a.trim().toLowerCase() === w));
}

/** Tên chất, nguyên tố: sách chương trình 2018 viết "hydrogen", "oxygen", "acid"; sách cũ và nhiều giáo viên viết "hiđro", "oxi", "axit" (prod 27/12: ô chỉ nhận "hidro"). */
const CHEM_NAMES = [
    ["hydrogen", "hiđro", "hidro"], ["oxygen", "oxi", "oxy"], ["nitrogen", "nitơ"], ["carbon", "cacbon"], ["carbon dioxide", "cacbonic", "cacbon đioxit"], ["carbon monoxide", "cacbon monoxit"],
    ["chlorine", "clo"], ["sodium", "natri"], ["potassium", "kali"], ["calcium", "canxi"], ["magnesium", "magie"], ["aluminium", "nhôm"], ["iron", "sắt"], ["zinc", "kẽm"], ["copper", "đồng"], ["silver", "bạc"],
    ["sulfur", "lưu huỳnh"], ["phosphorus", "photpho"], ["iodine", "iot"], ["acid", "axit"], ["base", "bazơ"], ["glucose", "glucozơ"], ["saccharose", "saccarozơ"], ["cellulose", "xenlulozơ"],
    ["hydrochloric acid", "axit clohiđric"], ["sulfuric acid", "axit sunfuric"], ["nitric acid", "axit nitric"], ["ethanol", "etanol"], ["methane", "metan"],
];
/** Tên khác của chất trong đáp án, giữ chữ "khí" đứng trước ("khí oxi" → "khí oxygen"). Đề đã nêu một tên khác thì đang hỏi chính cách gọi ("natri còn gọi là {{1}}"): không thêm. */
function chemSynonyms(answers: string[], text: string): string[] {
    const shown = ` ${text.normalize("NFC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ")} `;
    return answers.flatMap((a) => {
        const [, gas = "", name = ""] = /^(khí\s+)?(.+)$/iu.exec(a.normalize("NFC").trim().toLowerCase()) ?? [];
        const others = (CHEM_NAMES.find((g) => g.includes(name)) ?? []).filter((n) => n !== name);
        return others.some((n) => shown.includes(` ${n} `)) ? [] : others.map((n) => gas + n);
    });
}

/** Chữ chèn vào đề khi đáp số đã làm tròn mà đề không nói (đo 27/12: "2/3 : 4/5 = ?" lưu 0,83). */
const ROUND_NOTE: Record<string, (n: number) => string> = {
    vi: (n) => `(Làm tròn đến ${n} chữ số thập phân.)`,
    en: (n) => `(Round your answer to ${n} decimal place${n === 1 ? "" : "s"}.)`,
};
const SAYS_ROUND = /làm tròn|chữ số (?:có nghĩa|(?:ở )?(?:phần )?thập phân|sau dấu)|xấp xỉ|gần (?:đúng|bằng)|(?:đến|tới) hàng|\bround(?:ed|ing)?\b(?! (?:trip|table))[^.?!\n]{0,40}\b(?:to|off|up|down)\b|decimal place|nearest|approximat|significant (?:fig|digit)|\d decimals|\b[sd]\.?[fp]\b/iu;
const FRACTION_FORM = /(?:dạng|thành) (?:một )?(?:phân số|hỗn số)|\b(?:as|into|to) (?:an? )?(?:\w+ )?(?:fraction|mixed (?:number|numeral))\b/iu;
/** Đề hỏi một số nguyên của phân số: tử, mẫu, phần nguyên, hay "dạng a/b, tính a + b". */
const ASKS_PART = /(?<!\p{L})(?:tử|mẫu|phần nguyên|số nguyên)(?!\p{L})|numerator|denominator|whole[- ](?:number )?part|\binteger|(?:tính|tìm|find|what is|value of|giá trị(?: của)?|tổng|tích|hiệu|sum|product)\s+(?:of )?[abmnpq](?=\s*(?:[-+*/?.,;]|và|and|$))/imu;
const IN_PI = /(?:in terms|multiple) of \s*(?:\\pi|π|pi)(?![\p{L}-])|theo \s*(?:\\pi|π|pi)(?![\p{L}-])/iu;
/** Đề đã cho π một giá trị, hay đã viết sẵn "9π", "kπ". */
const PI_KNOWN = /3[.,]14|22\s*\/\s*7|(?:\p{N}|(?<!\p{L})[a-z])\s*(?:\\pi(?!\p{L})|π)/iu;
/**
 * Ô đáp số của moov-app chỉ nhận số nguyên hay số thập phân: đề đòi "viết dưới dạng hỗn số", "tính theo π" thì học sinh gõ "3 1/5", "10π" không
 * nộp được (đo 27/12: 10/87 bài của các chủ đề phân số, tỉ số, π). Sửa thẳng chỗ code sửa được; còn lại trả lời nhắn cho model viết lại.
 */
function fitNumericBox(c: C, language: string): string | null {
    const block = (c.prompt as { markdown: string }[])[0]!;
    const plain = (x: string) => x.replace(/[*$]/g, "");
    let answer = c.answer as number;
    // Ví dụ cách nhập trùng luôn đáp số ("ví dụ: 3", "ví dụ: nếu là 8 giờ 35 phút thì nhập 35"): số cuối trong ngoặc là số được bảo nhập.
    block.markdown = block.markdown.replace(/\s*\([^()]*(?:ví dụ|\bvd|\be\.g\.|\bfor example)[^()]*\)/giu, (m) => (Number(m.match(/-?\d+(?:[.,]\d+)?(?!.*\d)/s)?.[0].replace(",", ".") ?? NaN) === answer ? "" : m));
    const text = plain(block.markdown);
    const box = "the answer box only takes a whole number or a decimal number";
    let problem: string | null = null;
    const fraction = FRACTION_FORM.exec(text);
    if (fraction && !ASKS_PART.test(text) && !/số thập phân|decimal/iu.test(text.slice(fraction.index))) {
        problem = `${box}, so the learner cannot type a fraction or a mixed number ("${fraction[0]}"): keep the topic but ask for one whole number of the result, for example the numerator of the result in lowest terms, and make answer, answer_expression and explanation agree`;
        // Lượt làm lại hỏng thì bài này được trả: bỏ câu dặn không làm được (câu không chứa đề bài), học sinh nhập số thập phân.
        const left = block.markdown.replace(/\s*\([^()]*\)|(?<=(?:^|[.?!\n])\s*)\**(?:hãy )?(?:viết|ghi|nhập|give|write|express|enter)\b[^.?!\n]*(?:kết quả|đáp (?:số|án)|câu trả lời|answer|result)[^.?!\n]*(?:[.?!]\**|$)/giu, (m) => (FRACTION_FORM.test(plain(m)) && !/\d|\\frac/.test(m) ? "" : m)).trim();
        if (/\?|(?<!\p{L})(?:tính|tìm|hỏi|giải|rút gọn|find|calculate|work out|evaluate|what|how|solve|add|subtract|multiply|divide)(?!\p{L})/iu.test(left)) block.markdown = (left.match(/\*\*/g) ?? []).length % 2 ? left.replaceAll("**", "") : left;
    } else if (IN_PI.test(text) && !PI_KNOWN.test(`${text} ${String(c.answer_expression)}`) && !/hệ số|coefficient/iu.test(text) && !String(c.unit ?? "").includes("π")) {
        // Đáp số là hệ số của π: để "π cm" cạnh ô, học sinh chỉ gõ số.
        const unit = `π ${c.unit ?? ""}`.trim();
        if (!/pi|π/iu.test(String(c.answer_expression)) && unit.length <= 20) c.unit = unit;
        else problem = `${box}, so the learner cannot type π: write the result as k × π in the question and ask for the number k, or ask for the value rounded with π = 3.14`;
    }
    const note = ROUND_NOTE[language];
    // "0,(1) + 0,(2) = ?" lưu 0.3333333333333333, sai số 1e-16: không ai gõ đúng (đo 27/12).
    if (note && /\.\d{7,}$/.test(String(answer)) && Math.abs(answer) >= 0.1 && !SAYS_ROUND.test(text)) {
        answer = c.answer = Number(answer.toFixed(2));
        c.tolerance = Math.max(c.tolerance as number, 0.005);
    }
    const decimals = /e/i.test(String(answer)) ? 0 : (String(answer).split(".")[1] ?? "").length;
    let exact = answer;
    try {
        // Tính như lúc dựng bài: đề ghi "lấy π = 3,14" thì π là 3,14.
        exact = evalArithmetic(/3[.,]14/.test(text) ? String(c.answer_expression).replace(/pi|π/gi, "(3.14)") : String(c.answer_expression), true);
    } catch { /* phép tính không đọc được: không biết có làm tròn không, không thêm câu dặn */ }
    if (note && decimals > 0 && !SAYS_ROUND.test(plain(block.markdown)) && Math.abs(exact - answer) > 1e-9 * Math.max(1, Math.abs(answer))) block.markdown += `\n\n${note(decimals)}`;
    return problem;
}

/** Đề tính nhiều lượt, hay viết giờ kiểu code không đọc chắc ("7 giờ 30", "7h30", "quarter past", "ba mươi phút"): không xét số phút. */
const MINUTES_UNSURE = /(?<!\p{L})(?:mỗi|cứ|gấp|kém|trước đó|làm tròn|gần nhất|nearest|\d+ (?:hiệp|tiết|bài|lần|lượt|ca|chuyến|vòng|tập|môn)|(?:mốt|hai|ba|bốn|tư|năm|lăm|sáu|bảy|tám|chín|mười|mươi) phút)(?!\p{L})|một (?:hiệp|tiết|bài|lần|lượt|ca|chuyến|vòng|tập|môn)|giờ \d\d(?!\d| phút)|\dh|\d[.,]\d|\b(?:each|every|per|quarter|twice|double|both|(?:half|minutes?) to|\d+ (?:lessons|times|halves|rounds|episodes|laps)|(?:five|ten|\p{L}+teen|\p{L}+ty) minutes)\b/iu;
/**
 * Hỏi "mấy giờ" mà kết quả có phút lẻ: một ô số không ghi được, model làm tròn thành đáp án sai ("8 giờ, nấu cơm 30 phút, bây giờ là mấy giờ?" → 9) hay
 * bịa cách ghi ("8 giờ 30 phút ghi là 830"); đo 27/12: 3/20 bài về giờ rưỡi. Lỗi cứng vì dưới lớp 6 không có lượt giải lại → chỉ bắt khi chắc:
 * không cách cộng trừ nào của các số phút trong đề ra giờ chẵn (review 27/12: "phim hết lúc 8:45, dài 45 phút, bắt đầu lúc mấy giờ?" là câu đúng).
 */
function oddMinutes(question: string, answer: number): boolean {
    const plain = question.replace(/[*$]/g, "");
    if (!/mấy giờ|what time/iu.test(plain) || /(?:bao nhiêu|mấy|số) phút|(?<!\d )minutes/iu.test(plain)) return false;
    // "Đi hết mấy giờ?", "At what time does the ball land?" đáp số 1,5 là đúng: chỉ xét giờ trên đồng hồ.
    if (!Number.isInteger(answer)) return /đồng hồ|kim (?:ngắn|dài|giờ|phút)|\bclock\b|\b(?:hour|minute) hand|\d:\d\d/iu.test(plain) && /(?:là|chỉ|lúc) mấy giờ|what time (?:is it|will it be|does the clock)/iu.test(plain);
    if (/mấy giờ rưỡi/iu.test(plain) || MINUTES_UNSURE.test(plain)) return false;
    const minutes = [...plain.matchAll(/(\d+) (?:phút|minutes?)|\d:(\d\d)(?!\d)|((?:giờ|tiếng) rưỡi|half past|half an hour|and a half|nửa (?:giờ|tiếng))/giu)].map((m) => (m[3] ? 30 : Number(m[1] ?? m[2]))).filter((n) => n !== 0);
    // Kim dài chỉ số 6 là 30 phút: đáp số thành 3.
    for (const m of plain.matchAll(/(?:kim (?:dài|phút)[^\d\n.;{]{0,15}chỉ|\b(?:minute|long) hand[^\d\n.;{]{0,15}(?:point|\bon\b|\bat\b))[^\d\n.;{]{0,25}(\d{1,2})(?!\d)/giu)) minutes.push(Number(m[1]) * 5);
    if (!minutes.length || minutes.length > 5) return false;
    let sums = [0];
    for (const n of minutes) {
        sums = sums.flatMap((x) => [x, x + n, x - n]);
        if (sums.filter((x) => x % 60 === 0).length > 1) return false;
    }
    return true;
}

const CLOCK_FACE = /[\u{1F550}-\u{1F567}]/gu;
/**
 * Model vẽ 🕒 cho mọi giờ (đo 27/12: 11/17 bài hình đồng hồ khác giờ trong đề): đổi sang mặt đồng hồ đúng giờ, giờ lẻ thì dùng ⏰.
 * Hình có thể chính là câu hỏi ("🕓 Bây giờ là {{1}} giờ. Lan đi học lúc 7 giờ.") → chỉ đổi khi đề tả đủ hai kim, hay câu kể ngay trước hình nêu một giờ.
 */
export function clockFaces(text: string): string {
    if (new Set(text.match(CLOCK_FACE) ?? []).size !== 1 || /đúng hay sai|true or false/iu.test(text)) return text;
    const draw = (hour: number, minute: number) => ((minute !== 0 && minute !== 30) || hour > 24 ? "⏰" : String.fromCodePoint((minute ? 0x1f55c : 0x1f550) + ((hour + 11) % 12)));
    const byHands = (part: string): string | null => {
        const hours = [...part.matchAll(/(?:kim (?:ngắn|giờ)|\b(?:hour|short) hand)[^\d\n.;{]{0,40}(\d{1,2})(?!\d)(?:\s*(?:và|and)\s*(?:số )?(\d{1,2}))?/giu)];
        const minutes = [...part.matchAll(/(?:kim (?:dài|phút)|\b(?:minute|long) hand)[^\d\n.;{]{0,40}(\d{1,2})(?!\d)/giu)];
        if (hours.length !== 1 || minutes.length !== 1) return null;
        const [a, b] = [Number(hours[0]![1]), Number(hours[0]![2] ?? hours[0]![1])];
        return draw(Math.abs(a - b) > 1 ? Math.max(a, b) : Math.min(a, b), (Number(minutes[0]![1]) * 5) % 60);
    };
    const byTime = (before: string, after: string): string | null => {
        // Câu sau hỏi chính giờ trên hình ("Lan đi học lúc 7 giờ. 🕓 Bây giờ là {{1}} giờ."), hay câu trước là mẫu trả lời: giữ hình.
        if (after.split(/[.?!\n]/).some((x) => /(?:\}\}|mấy) (?:giờ|o['’]clock)|what time/iu.test(x) && !/nữa|(?<!\p{L})sau(?!\p{L})|later|\bin \d/iu.test(x))) return null;
        const said = /([^.?!\n]+)[.!:\s]*$/u.exec(before)?.[1] ?? "";
        if (/ví dụ|mẫu|for example|e\.g|mỗi|every/iu.test(said)) return null;
        const times = [...said.matchAll(/(?<![\d:])(\d{1,2})(?::(\d{2})(?!\d)| giờ(?! (?:nữa|sau|trước|liền|đồng hồ))(?: (\d{1,2})(?= phút)| (rưỡi)| (kém))?(?!\p{L})| o['’]clock)|half past (\d{1,2})/giu)];
        if (times.length !== 1) return null;
        const m = times[0]!;
        return draw(Number(m[1] ?? m[6]), m[4] || m[6] ? 30 : m[5] ? 1 : Number(m[2] ?? m[3] ?? 0));
    };
    const plain = (x: string) => x.replace(/[*$]/g, "");
    let last = 0;
    return text.replace(CLOCK_FACE, (m, at: number) => {
        const before = plain(text.slice(last, at));
        last = at + m.length;
        return byHands(plain(text)) ?? byHands(before) ?? byTime(before, plain(text.slice(last))) ?? m;
    });
}

/** Lời giải của MCQ, NUMERIC: nhận dài hơn mức app cho, `contentProblem` bắt viết lại hoặc bỏ. */
const EXPLANATION_DRAFT_MAX = 30_000;
type Builder = (o: Record<string, unknown>, rng: () => number, input: ActivityGenerateRequestT) => Record<string, unknown>;

const EN_UNITS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const EN_TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
/** Từ dùng để viết số bằng chữ, Anh và Việt. Không có "không": còn là phủ định. */
const SPOKEN_NUMBER = new Set([...EN_UNITS, ...EN_TENS, ..."and hundred thousand million một mốt hai ba bốn tư năm lăm sáu bảy bẩy tám chín mười mươi linh lẻ trăm nghìn ngàn triệu".split(" ")]);
/** Số 0–99: chữ tiếng Anh ("twenty-five") ↔ chữ số ("25"); không phải số thì null. */
export function enNumberForm(answer: string): string | null {
    const s = answer.trim().toLowerCase();
    if (/^\d{1,2}$/.test(s)) {
        const n = Number(s);
        return n < 20 ? EN_UNITS[n]! : EN_TENS[Math.floor(n / 10)]! + (n % 10 ? `-${EN_UNITS[n % 10]}` : "");
    }
    const m = /^([a-z]+)(?:[- ]([a-z]+))?$/.exec(s);
    if (!m) return null;
    if (!m[2]) {
        const unit = EN_UNITS.indexOf(m[1]!);
        const tens = EN_TENS.indexOf(m[1]!);
        return unit >= 0 ? String(unit) : tens >= 2 ? String(tens * 10) : null;
    }
    const tens = EN_TENS.indexOf(m[1]!);
    const unit = EN_UNITS.indexOf(m[2]);
    return tens >= 2 && unit >= 1 && unit <= 9 ? String(tens * 10 + unit) : null;
}

/** Bài nghe: trần của POST /tts `lines` (một file mp3). */
const LISTENING_MAX_LINES = 20;
export const LISTENING_MAX_CHARS = 1500;

/** Câu điền của bài đọc có đáp số là số không in trong bài: học sinh phải tính. */
export function computedFills(content: Record<string, unknown>, passage: string, language: string): { id: string; prompt: string; value: number }[] {
    const text = words(passage);
    return (content.questions as { id: string; prompt: string; answers: string[] | null }[]).flatMap((q) => {
        const first = q.answers?.[0] ?? "";
        const value = BARE_NUMBER.test(first) && !text.includes(words(first)) ? mathValue(first, language === "vi") : null;
        return value === null ? [] : [{ id: q.id, prompt: q.prompt, value }];
    });
}

/**
 * Câu con của PASSAGE và LISTENING (MCQ/TFNG/FILL), hợp đồng V2 trang 11: câu con có đủ trường, trường không thuộc dạng của nó để null/false.
 * Đáp án điền phải chép từ `heard` (bài đọc, hay lời băng): học sinh chỉ có nó để tìm.
 */
function readingQuestions(raw: unknown, rng: () => number, input: ActivityGenerateRequestT, heard: string, place: string, max: number) {
    const fills = (Array.isArray(raw) ? raw : []).filter((q) => (q as C | null)?.kind === "FILL" && Array.isArray((q as C).answers));
    const unmarked = acceptsUnmarked(input, heard, fills.map((q) => (q as C).answers as unknown[]));
    const questions = list(raw, "questions", 1, max).map((x, i) => {
        const q = obj(x, `questions[${i}]`);
        const f = `questions[${i}]`;
        const out = { id: `q${i + 1}`, kind: q.kind, prompt: str(q.prompt, `${f}.prompt`, 500), options: null as unknown[] | null, multiple: false, answer: null as string | null, answers: null as string[] | null, caseSensitive: false };
        if (q.kind === "MCQ") {
            out.multiple = q.multiple === true;
            out.options = choices(q.options, `${f}.options`, 2, 6, out.multiple, rng, String(q.prompt));
        } else if (q.kind === "TFNG") {
            // Bài nghe chỉ có câu đúng/sai: model hay ghi theo khuôn MCQ, options "True"/"False" có correct, không có answer (28/12: 4/16 lượt thành 422).
            const ticked = (Array.isArray(q.options) ? q.options : []).filter((o) => (o as C | null)?.correct === true) as C[];
            const answer = String(q.answer ?? (ticked.length === 1 ? ticked[0]!.text : "")).trim().toUpperCase().replace(/[\s-]+/g, "_");
            if (answer !== "TRUE" && answer !== "FALSE" && answer !== "NOT_GIVEN") throw new Error(`${f}.answer must be TRUE, FALSE or NOT_GIVEN`);
            out.answer = answer;
        } else if (q.kind === "FILL") {
            out.answers = withTypedForms(list(q.answers, `${f}.answers`, 1, 10).map((a, j) => str(a, `${f}.answers[${j}]`, 100)), input.content_language, undefined, unmarked);
            out.caseSensitive = q.caseSensitive === true;
            // Một ô trả lời mà câu có hai chỗ trống ("Mia wanted to ___ the boats in the ___.", answers ["see", "sea"], prod 27/12): máy nhận "see" hay "sea" đều đúng.
            // "Mia lives in ___ ___." (đáp án "New York") là một chỗ trống; "__init__" không phải chỗ trống.
            const gapsIn = (x: string) => x.match(/(?<![\p{L}\p{N}_])_{2,}(?:(?:[ \t]+|-)_{2,})*(?![\p{L}\p{N}_])/gu) ?? [];
            const gaps = gapsIn(out.prompt);
            if (gaps.length > 1 && ((out.answers?.length ?? 0) > 1 || out.prompt.split(/[.!?]\s/).some((x) => gapsIn(x).length > 1))) throw new Error(`${f} has ${gaps.length} gaps but the learner types one answer: keep only one gap in each FILL question and write the other words out`);
        } else {
            throw new Error(`${f}.kind must be MCQ, TFNG or FILL`);
        }
        return out;
    });
    // Bài đọc Toán, khoa học hỏi số phải tính ("Giá sau khi giảm là ___ đồng"): nhận, `writeActivity` cho giải lại (27/12: bài phần trăm 3/10 lượt thành 422).
    const computed = place === "passage" && solvable(input.subject) ? computedFills({ questions }, heard, input.content_language) : [];
    // Đáp án "$\alpha$" chép đúng từ bài đã thành "α": so cả bản chữ thuần của bài (thiếu thì 422 oan).
    const text = `${words(heard)} ${words(displayPlain(heard))}`;
    const missing = questions.filter((q) => q.answers && !text.includes(words(q.answers[0] ?? "")) && !computed.some((c) => c.id === q.id)).map((q) => q.id);
    if (missing.length) throw new Error(`the first answer of FILL question ${missing.join(", ")} is not in the ${place}; copy it exactly from the ${place}`);
    return questions;
}

// Học sinh chỉ nghe, không đọc và không thấy hình. Không dùng \b: JS coi chữ có dấu là ký tự ngoài từ.
// "on the table", "find it on the map", "nhìn bảng" (bảng lớp), "hình tròn" là nội dung bình thường (bài giới từ chỉ vị trí): chỉ bắt cụm bảo nhìn hình/bảng biểu.
const READ_REF = /(?<![\p{L}])(?:the passage|according to the text|in the text|read the text|bài đọc|đoạn văn)(?![\p{L}])/iu;
const SHAPE = "(?! (?:tròn|vuông|tam giác|chữ nhật|thoi|bình hành|thang|lục giác|ngũ giác|ngôi sao|trái tim|dạng))";
const LOOK_REF = new RegExp(`(?<![\\p{L}])(?:(?:look at|in) (?:the|this) (?:picture|photo)s?|look at (?:the|this) (?:table|chart|map)|in the (?:table|chart)|nhìn (?:vào )?(?:bức )?(?:tranh|hình)${SHAPE}|trong (?:bức )?tranh|trong hình${SHAPE})(?![\\p{L}])`, "iu");

/** LISTENING: lỗi mềm khi câu hỏi bảo đọc bài, hay lời băng/câu hỏi nhắc hình học sinh không thấy. */
function listeningProblem(c: Record<string, unknown>, pictured = false): string | null {
    const prompts = (c.questions as { prompt: string }[]).map((q) => q.prompt);
    const read = prompts.map((p) => READ_REF.exec(p)?.[0]).find(Boolean);
    if (read) return `the learner only listens to the script and never reads it: do not write "${read}" in a question; say what the speakers say or what the learner hears`;
    // Lời băng: chỉ dòng người dẫn (speaker null) kiểu lời dặn đề thi; nhân vật nói "Look at this photo!" với nhau là chuyện thường.
    const look = pictured ? undefined : [...(c.script as { speaker: string | null; text: string }[]).filter((l) => l.speaker === null).map((l) => l.text), ...prompts].map((t) => LOOK_REF.exec(t)?.[0]).find(Boolean);
    if (look) return `no picture, photo, table or map comes with this listening activity, so do not mention one ("${look}"); say in words what the speakers see`;
    return null;
}

const BUILDERS: Record<SupportedType, Builder> = {
    MCQ(o, rng, input) {
        const multiple = o.multiple === true;
        const options = choices(o.options, "options", 2, 8, multiple, rng, String(o.question));
        const language = subjectKind(input.subject) === "language";
        const written = dropListedOptions(str(o.question, "question", 4000), options);
        const reopened = language ? reopenGaps(written, options) : written;
        const question = language && input.content_language === "en" ? dropPrintedAnswer(reopened, options) : reopened;
        const stress = !multiple && language ? fixStressQuestion(question, options, input.content_language === "vi", rng, requestedCount("MCQ", input.instructions) ? 0 : 4) : null;
        if (stress) {
            const content = { prompt: [{ type: "TEXT", markdown: stress.question }], options: stress.options.map((x, i) => ({ id: "abcdefgh"[i]!, ...x })), multiple, explanation: stress.explanation, answer_expression: null };
            computedMcq.add(content);
            return content;
        }
        const spelled = multiple ? null : fixSpellingOptions(question, options, bankInitials(input).length ? bankInitials(input) : rulePair(input, question, options));
        const certain = !multiple && ruleSpelled(input, question, options);
        // "...ính (dụng cụ cắt giấy)" (đo 27/12: 4/24 gợi nghĩa sai): luật chính tả đủ để chọn, bỏ lời gợi nghĩa trong ngoặc.
        const shown = certain ? question.replace(/((?:\.{2,}|_+|…)\**\s?\p{L}+\**)\s*\([^()\n]*\)/u, "$1") : question;
        // Đọc lời giải sau cùng: bài trọng âm, chính tả có lời giải do code viết nên model để trống cũng được. "Which reply is NOT polite?" thì "No, thank you." là lựa chọn sai đúng nghĩa.
        const offer = language && !multiple && input.content_language === "en" && OFFER.test(question) && !/\bnot\b|n['’]t\b|\bwrong\b|\bincorrect\b|\bexcept\b/i.test(question);
        const reason = () => {
            const draft = nameOptions(str(o.explanation, "explanation", EXPLANATION_DRAFT_MAX), question, o.options);
            return offer ? fixReplies(question, options, draft) : draft;
        };
        const explanation = spelled ?? reason();
        const content = {
            prompt: [{ type: "TEXT", markdown: (language ? markedLetters : (q: string) => q)(unboldAnswer(fixVerseQuestion(shown, options.filter((x) => x.correct).map((x) => x.text)), options), options) }],
            options,
            multiple,
            explanation,
            // Chỉ để contentProblem kiểm đáp số (không bắt buộc); toActivity xoá trước khi trả BE.
            answer_expression: multiple ? null : typeof o.answer_expression === "number" ? String(o.answer_expression) : typeof o.answer_expression === "string" ? o.answer_expression.slice(0, 300) : null,
        };
        if (certain) computedMcq.add(content);
        return content;
    },
    FILL_BLANK(o, _rng, input) {
        // "\\frac{{12}}{{18}}" với 3 ô: ngoặc của \\frac viết đôi chứ không phải ô 12, 18 (prod 27/12: 422); "\\frac{{{{2}}}}{{{{3}}}}" là ô viết thừa ngoặc.
        const count = Array.isArray(o.blanks) ? o.blanks.length : 0;
        // "2^{\\{1\\}}": model thoát ngoặc của mọi ô (đo 27/12: 422).
        const typed = str(o.text, "text", 1000);
        const fractions = (/\{\{\d+\}\}/.test(typed) ? typed : typed.replace(/(?<=(?:\^|frac|\})\{?)\\\{(?:\\\{)?(\d+)\\\}(?:\\\})?/g, "{{$1}}")).replace(/\{{4}(\d+)\}{4}/g, (_, n: string, at: number, whole: string) => (/(?:\\[dt]?frac(?:\{[^{}]*\}|\{{2,4}\d+\}{2,4})?|\^)$/.test(whole.slice(0, at)) ? `{{{${n}}}}` : `{{${n}}}`))
            .replace(/(\\[dt]?frac)\{{2,3}(\d+)\}{2,3}\{{2,3}(\d+)\}{2,3}/g, (span, op: string, a: string, b: string) => (Number(a) > count && Number(b) > count ? `${op}{${a}}{${b}}` : span));
        let text = unmathBlanks(fractions, input.content_language, mathsText(input.subject));
        // Đáp án hiện cho học sinh viết dấu nhân như sách ("2 × 3"); model hay gõ "2 x 3" (web prod 08/12: 6/10 ô).
        // Có tài liệu thì giữ cách viết của tài liệu (đáp án đầu phải chép từ tài liệu). Ô điền chính dấu "×" thì nhận "x", "*".
        const product = (a: string) => /^\d+(?:\s*[×xX*]\s*\d+)+$/.test(a.trim());
        const bookTimes = (a: string) => (!input.source?.text?.trim() && product(a) ? a.trim().replace(/\s*[×xX*]\s*/g, " × ") : a);
        const sign = (answers: string[]) => (answers.some((a) => a.trim() === "×") ? [...answers, "x", "*"] : answers);
        const unmarked = acceptsUnmarked(input, text, (Array.isArray(o.blanks) ? o.blanks : []).map((b) => (Array.isArray((b as C | null)?.answers) ? ((b as C).answers as unknown[]) : [])));
        const blanks = list(o.blanks, "blanks", 1, 20).map((x, i) => {
            const b = obj(x, `blanks[${i}]`);
            const answers = list(b.answers, `blanks[${i}].answers`, 1, 10).map((a, j) => str(a, `blanks[${i}].answers[${j}]`, 100));
            // Bài "điền chữ cái còn thiếu": model để nguyên câu đố làm đáp án ("v_t", prod 26/12) → em gõ "vet" bị chấm sai. Bài lập trình có tên biến "diem_so" nên chỉ bắt ở môn ngôn ngữ.
            const puzzle = subjectKind(input.subject) === "language" ? answers.find((a) => /\p{L}_|_\p{L}/u.test(a)) : undefined;
            if (puzzle) throw new Error(`the answer of blank ${i + 1} is the puzzle "${puzzle}", so a learner who types the whole word is marked wrong; write the whole word as the answer and show the puzzle in the text just before the blank, for example "v_t: {{${i + 1}}}" with the answer "vet"`);
            return { answers: sign(withTypedForms(answers, input.content_language, bookTimes, unmarked)).slice(0, 10), caseSensitive: b.caseSensitive === true };
        });
        // Từ gốc viết dính vào ô: "The scientist made a discover{{1}}" (đáp án "discovery", đo 27/12) đọc thành "discoverdiscovery" → "{{1}} (discover)".
        // Đáp án là phần còn lại của chữ ("tr{{1}}" → "âu") thì không bắt đầu giống chữ đó.
        text = text.replace(/(?<![\p{L}\p{M}])(\p{L}{3,})\{\{(\d+)\}\}(?!\p{L})(\s*\([^()]*\))?/gu, (span, word: string, n: string, base?: string) =>
            blanks[Number(n) - 1]?.answers[0]?.toLowerCase().startsWith(word.slice(0, 3).toLowerCase()) ? `{{${n}}}${base ?? ` (${word})`}` : span);
        const placeholders = () => [...text.matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1]));
        // Lỗi live hay gặp của qwen3.7 (2/4 lần, kể cả khi thử lại kèm lý do): khai đủ blanks nhưng quên đặt {{k}},
        // viết thẳng đáp án vào câu. Đáp án xuất hiện ĐÚNG 1 lần → che chữ đó thành {{k}}: bài vẫn đúng mà khỏi gọi lại LLM.
        // Xuất hiện ≥2 lần thì không sửa (che 1 chỗ vẫn lộ đáp án chỗ khác) → để luồng thử lại / 422 xử lý.
        blanks.forEach((b, i) => {
            if (placeholders().includes(i + 1)) return;
            // Bản không dấu không dùng để dò: "ba" (của "bà") trùng chữ khác trong câu.
            for (const answer of b.answers.filter((a) => !b.answers.some((o) => o !== a && noMarks(o) === a))) {
                const escaped = answer.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
                const re = new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, b.caseSensitive ? "gu" : "giu");
                if ((text.match(re) ?? []).length === 1) {
                    text = text.replace(re, `{{${i + 1}}}`);
                    return;
                }
            }
        });
        // Câu phép tính lặp một ô mà mọi ô trong câu đã được hỏi ở câu khác với cùng đáp án → bỏ câu đó, nó chỉ hỏi lại số đã hỏi
        // (prod 25/12 bài 28.5, 3/4 lượt 422: "Mỗi bạn nhận được {{1}} chiếc. Kiểm tra: {{1}} + {{1}} + {{1}} + {{1}} = 12.").
        const places = [...text.matchAll(/\{\{(\d+)\}\}/g)].map((m) => ({ n: Number(m[1]), span: sentenceAround(text, m.index ?? 0) }));
        const groups = [...new Set(places.map((p) => p.span[0]))].map((start) => places.filter((p) => p.span[0] === start));
        const checks = groups.filter((g) => new Set(g.map((p) => p.n)).size < g.length);
        const outside = places.filter((p) => !checks.some((g) => g.includes(p))).map((p) => blanks[p.n - 1]?.answers[0]);
        // Chỉ câu phép tính trọn vẹn: có "=", bắt đầu sau một câu kết thúc thật và không dừng ở "..": "..." hay xuống dòng giữa phép tính làm sentenceAround
        // cắt đôi câu, dòng "Kiểm tra:" đứng riêng thì bỏ câu sau sẽ sót dòng đó (review 25/12).
        const redundant = checks.filter((g) => {
            const [start, end] = g[0]!.span;
            return text.slice(start, end).includes("=") && !text.startsWith("..", end) && /(?:^|[^.][.!?]["”’'»)]*)\s*$/.test(text.slice(0, start))
                && g.every((p) => outside.includes(blanks[p.n - 1]?.answers[0]));
        });
        let rest = text;
        for (const [start, stop] of redundant.map((g) => g[0]!.span).sort((x, y) => y[0] - x[0])) {
            let end = stop;
            while (/^[.!?…"”’'»)]$/.test(rest[end + 1] ?? "")) end++;
            rest = rest.slice(0, start) + rest.slice(end + 1);
        }
        // Số của câu bỏ đi phải còn ở phần giữ lại ("= 12" ↔ "Có 12 chiếc"), kẻo câu đó là chỗ duy nhất cho biết đáp án ("Lan có {{1}} kẹo. Biết {{1}} + {{1}} = 12.").
        const digits = (s: string) => s.replace(/\{\{\d+\}\}/g, " ").match(/\d+/g) ?? [];
        const keptDigits = new Set(digits(rest));
        // Còn câu lặp ô không bỏ được thì bài vẫn hỏng: để nguyên chữ model viết cho lời nhắn làm lại khớp.
        if (redundant.length && redundant.length === checks.length && places.every((p) => p.n >= 1 && p.n <= blanks.length) && blanks.every((_, i) => places.some((p) => p.n === i + 1))
            && redundant.every((g) => digits(text.slice(...g[0]!.span)).every((d) => keptDigits.has(d)))) {
            text = rest.replace(/[ \t]{2,}/g, " ").replace(/\n{3,}/g, "\n\n").trim();
            const keep = [...new Set(placeholders())];
            const kept = keep.map((n) => blanks[n - 1]!);
            text = text.replace(/\{\{(\d+)\}\}/g, (_, k: string) => `{{${keep.indexOf(Number(k)) + 1}}}`);
            blanks.splice(0, blanks.length, ...kept);
        }
        // Một ô đặt hai lần ("… lùi về {{1}}. Vậy dừng ở số {{1}}." = cùng đáp án ở hai chỗ; Stage 1 24/12 bài 15.3: 2/2 lượt) mà ô nào cũng có mặt:
        // đánh số lại theo thứ tự trong câu (moov-app liệt kê đáp án theo số ô), chỗ lặp chép đáp án, khỏi làm lại cả bài.
        // Thiếu ô, có số lạ, hay ô lặp trong cùng một câu ("{{1}} + {{1}} = 16": tách ra thì "7 + 9" cũng đúng mà máy chấm sai) → để lỗi bên dưới báo model.
        const all = placeholders();
        // Trừ ô lặp ở mẫu số hay sau "=" khi câu trước đã hỏi số đó ("The common multiple is {{1}}. So, 2/3 becomes 8/{{1}} and 3/4 becomes 9/{{1}}.", đo 27/12: 422): mỗi chỗ vẫn một đáp án.
        const clash = [...text.matchAll(/\{\{(\d+)\}\}/g)].some((m, i, at) => {
            const start = sentenceAround(text, m.index)[0];
            const same = at.slice(0, i).filter((x) => x[1] === m[1]);
            const repeats = same.filter((x) => x.index >= start);
            // "√25 = {{1}} vì {{1}}² = 25": vế trước dấu "=" đã cho đáp án.
            const before = (x: { index: number }, sign: RegExp) => sign.test(text.slice(0, x.index));
            const after = (x: { index: number; 0: string }, sign: RegExp) => sign.test(text.slice(x.index + x[0].length));
            const known = repeats.length < same.length || (repeats.length > 0 && before(repeats[0]!, /=\s*$/) && [...repeats.slice(1), m].every((x) => after(x, /^(?:²|\^2)\s*=/)));
            return repeats.length > 0 && !(known && [...repeats, m].every((x) => (before(x, /[/=]\s*$/) && !after(x, /^\s*[-+×:·*/]/)) || (before(x, /\p{L}\s+$/u) && after(x, /^(?:²|\^2)\s*=/))));
        });
        if (all.length > blanks.length && all.length <= 20 && all.every((n) => n >= 1 && n <= blanks.length) && blanks.every((_, i) => all.includes(i + 1)) && !clash) {
            let k = 0;
            text = text.replace(/\{\{\d+\}\}/g, () => `{{${++k}}}`);
            blanks.splice(0, blanks.length, ...all.map((n) => ({ ...blanks[n - 1]!, answers: [...blanks[n - 1]!.answers] })));
        }
        // Đáp án khai thừa, không ô nào trỏ tới ("{{1}} {{2}} {{4}} {{5}} {{6}}" mà blanks có 6; sách Fun for Movers 26/12, làm lại vẫn vậy → 422): bỏ đáp án thừa, đánh số lại.
        // Quá một phần ba bị thừa thì là viết hỏng chứ không phải sót → báo model. Lượt kiểm bài điền đứng sau vẫn soát từng đáp án với ô của nó.
        const placed = placeholders();
        if (new Set(placed).size === placed.length && placed.every((n) => n >= 1 && n <= blanks.length) && placed.length < blanks.length && placed.length * 3 >= blanks.length * 2
            // Ô viết hỏng ("{{ 3 }}", "{3}", "___") mới là chỗ của đáp án thừa → báo model, kẻo học sinh thấy ký hiệu đó (review 27/12).
            && !/[{}]/.test(text.replace(/\{\{\d+\}\}/g, "")) && !GAP.test(text.replace(/\{\{\d+\}\}/g, "x"))) {
            text = text.replace(/\{\{(\d+)\}\}/g, (_, k: string) => `{{${placed.indexOf(Number(k)) + 1}}}`);
            blanks.splice(0, blanks.length, ...placed.map((n) => blanks[n - 1]!));
        }
        const used = placeholders();
        const expected = blanks.map((_, i) => i + 1);
        if (used.length !== expected.length || expected.some((n) => !used.includes(n))) {
            // Lỗi live hay gặp: khai 2 blanks nhưng chỉ đặt {{1}}, đáp án ô 2 viết thẳng vào text → nói rõ để model sửa đúng chỗ.
            throw new Error(
                `text has placeholders [${used.join(", ")}] but blanks has ${expected.length} entries; ` +
                    `put each of {{1}}..{{${expected.length}}} exactly once in text where its answer goes`,
            );
        }
        if (articleLesson(input)) text = dropWordless(text, blanks);
        // Ô so sánh hai số/hai lượng chỉ nhận "bé hơn" mà gợi ý/lời giải nói "nhỏ hơn", "ít hơn" (prod 22/12): em gõ theo gợi ý bị chấm sai → nhận cả nhóm.
        // Làm SAU bước che ô: thêm "<" trước đó thì bước che ô dò thấy "<" một lần và che nó, lộ đáp án ở chữ "bé hơn" còn lại (review 22/12).
        blanks.forEach((b, i) => {
            const extra = [...compareSynonyms(text, i + 1, b.answers, input.content_language), ...(input.content_language === "vi" && solvable(input.subject) ? chemSynonyms(b.answers, text) : [])];
            if (extra.length) b.answers = [...new Set([...b.answers, ...withTypedForms(extra, input.content_language, (a) => a, unmarked)])].slice(0, 10);
        });
        // Bài từ láy lặp chữ có chủ đích ("xanh {{1}}" đáp án "xanh") thì không bỏ.
        const reduplication = /từ láy|tu lay|láy/iu.test([input.topic, input.objective, teacherInstructions(input.instructions)].join(" "));
        // Bài luyện dấu thanh: server tự viết lại lời giải (contentProblem), model viết dài quá trần (đo 09/12: 1/4 bài) cũng không sao.
        const explanation = practisedTones(input).length && input.content_language === "vi" && typeof o.explanation === "string" ? o.explanation.slice(0, 1000) : o.explanation;
        const title = typeof o.title === "string" ? o.title : "";
        const letters = letterLesson(input, title);
        // "Cái {{1}}ế (gh)" (đo 27/12: 1/60 bài): ngoặc chép luôn đáp án của ô.
        const closed = letters ? text.replace(/(\{\{(\d+)\}\}\p{L}+)\s*\(([^()\n]*)\)/gu, (m, word: string, n: string, inner: string) => (blanks[Number(n) - 1]?.answers.some((a) => a.toLowerCase() === inner.trim().toLowerCase()) ? word : m)) : text;
        const shown = reduplication ? closed : dropEchoes(closed, blanks, letters);
        const initials = lessonInitials(input, title);
        const spelled = letters ? blankInitials(shown, blanks, initials, bankInitials(input).length > 0) : shown;
        // "Con {{4}}ười" đáp án "ngh" (đo 27/12): chữ đứng sau ô cho biết chắc phải viết chữ nào.
        // Đáp án viết hoa, chữ k ("{{1}}on Tum", "{{1}}a-ki") có thể là tên riêng hay từ mượn: giữ.
        const rests = blanks.map((_, i) => new RegExp(String.raw`(?<!\p{L})\{\{${i + 1}\}\}(\p{L}+)(?![-\p{L}])`, "u").exec(spelled.normalize("NFC"))?.[1]?.toLowerCase() ?? "");
        if (letters && ruleLesson(input)) blanks.forEach((b, i) => {
            const pair = RULE_PAIRS.find((p) => p[0] === b.answers[0] || p[1] === b.answers[0]);
            if (!pair || !VI_RHYME.test(toneless(rests[i]!)) || (pair[0] === "g" && rests[i]!.normalize("NFD").startsWith("i"))) return;
            const answer = /^[iey]/.test(rests[i]!.normalize("NFD")) ? pair[1] : pair[0];
            if (answer !== b.answers[0] && b.answers[0] !== "k") b.answers = [answer];
        });
        const asked = [...new Set(blanks.map((b) => b.answers[0]!.toLowerCase()))];
        // "Nước {{1}}iếng" (gi), "{{1}}on Tum" (tên riêng) không theo luật này.
        const exempt = blanks.some((b, i) => (b.answers[0] === "g" && rests[i]!.normalize("NFD").startsWith("i")) || (/^k$/i.test(b.answers[0]!) && breaksRule(`k${rests[i]}`)));
        const rule = exempt ? null : letters && asked.every((x) => initials.includes(x)) ? spellingRule(initials) : ruleLesson(input) ? spellingRules(asked) : null;
        const puzzle = gapLesson(input) ? dropLeaks(printGaps(spelled, blanks), blanks, [input.topic, input.objective, teacherInstructions(input.instructions)].join(" "), requestedCount("FILL_BLANK", input.instructions) ?? 2) : null;
        // "Beach Spelling Practice" mà hỏi "beach".
        if (puzzle && shownWord(title, "", puzzle.blanks)) o.title = "Spelling Practice";
        const printed = puzzle ? puzzle.text : proofreads(input) ? printProof(spelled, blanks) : input.content_language === "en" ? fitBeVerb(spelled, blanks) : spelled;
        if (printed.length > 1000) throw new Error(`text is too long: write shorter sentences, at most ${1000 - (printed.length - spelled.length)} characters in all`);
        return { text: printed, blanks: puzzle?.blanks ?? blanks, explanation: rule ?? str(explanation, "explanation", 1000) };
    },
    MATCH(o, _rng, input) {
        let pairs = list(o.pairs, "pairs", 2, 10).map((x, i) => {
            const p = obj(x, `pairs[${i}]`);
            return { left: str(p.left, `pairs[${i}].left`, 300), right: str(p.right, `pairs[${i}].right`, 300) };
        });
        // Cặp trùng vế với cặp trước (Stage 1 24/12 bài 13.4: hai phép trừ cùng nối "11") → bỏ cặp sau khi còn ≥ 2 cặp. Bản đã bỏ chỉ là bài dự phòng:
        // toActivity báo lỗi mềm để model làm lại một lượt trước (review 24/12: bỏ ngay thì bài 10 cặp "cộng ra 10/20" còn 2 cặp).
        // Trùng từ hai cặp chỉ sửa khi mọi cặp là số ở cả hai vế ("17 − 6" ↔ "11", prod 24/12: ba phép trừ cùng "11", lượt làm lại vẫn y nguyên);
        // cặp chữ trùng nhiều là nối theo nhóm (model hiểu sai dạng bài). Có cặp tính sai ("18 − 6 → 11", kể cả cặp sẽ bỏ: lời giải có thể còn nhắc) → không sửa.
        // Bỏ cả trong o.pairs: attachMedia đọc ảnh "left_image" theo vị trí cặp trong output model.
        const seen = new Set<string>();
        const vi = input.content_language === "vi";
        // "1/2 ↔ 2/4" và "4/8 ↔ 1/2" (đo 27/12: 2/2 bài "ghép phân số bằng nhau"): vế nào cũng nối được với nhau mà app chỉ nhận một cách. Chỉ xét cặp
        // bằng nhau có một vế là số trơn: "2 + 2 + 2 ↔ 2 × 3" và "3 + 3 ↔ 3 × 2" cùng bằng 6 mà vẫn phân biệt được.
        const bareValue = (p: { left: string; right: string }) => {
            const [l, r] = [mathValue(p.left, vi), mathValue(p.right, vi)];
            return l !== null && r !== null && Math.abs(l - r) < 1e-9 && [p.left, p.right].some((x) => BARE_NUMBER.test(x)) ? l : null;
        };
        let keep = pairs.map((p) => {
            const value = bareValue(p);
            const keys = [`L${choiceKey(p.left)}`, `R${choiceKey(p.right)}`, ...(value === null ? [] : [`V${value.toFixed(9)}`])];
            if (keys.some((k) => seen.has(k))) return false;
            keys.forEach((k) => seen.add(k));
            return true;
        });
        const miscalculated = (p: { left: string; right: string }) => {
            const [l, r] = [mathValue(p.left, vi), mathValue(p.right, vi)];
            return l !== null && r !== null && Math.abs(l - r) > 1e-9;
        };
        const gone = pairs.filter((_, i) => !keep[i]);
        // Phép tính giáo viên dặn hay tài liệu cho thì không tự đổi số.
        const squash = (t: string) => t.replace(/=\s*\?\s*$/, "").replace(/\\(?:times|cdot)/g, "×").replace(/\\div|÷/g, ":").replace(/[–−]/g, "-").replace(/[\s$]+/g, "").replace(/[x*]/g, "×");
        const given = squash([input.topic, input.objective, input.instructions, input.source?.text].join("\n"));
        // Mọi phép cùng một kết quả thường là ý của bài ("Các số có tổng bằng mười", "Making ten"): không đổi. Riêng phép chia, AI hay tự viết
        // "4 : 2, 6 : 3, 8 : 4, 10 : 5" đều bằng 2 (đo 27/12: 18/24 bài lớp 1): đổi được, trừ khi chủ đề nêu đúng số đó hay nói "cùng kết quả".
        const asked = plain([input.topic, input.objective, input.instructions].filter(Boolean).join("\n"));
        const total = new Set(pairs.map((p) => choiceKey(p.right))).size === 1 ? pairs[0]!.right.match(/\d+/)?.[0] : undefined;
        const meant = gone.some((p) => given.includes(squash(p.left))) || (total && (!pairs.every((p) => /[:÷]|\\div/.test(p.left)) || new RegExp(`(?<!\\d)${total}(?!\\d)`).test(asked) || /cung (?:mot )?(?:ket qua|dap so|gia tri|thuong)|bang nhau|same/.test(asked)));
        const range = Number(/pham vi (\d+)/.exec(asked)?.[1] ?? Infinity);
        const refilled = gone.length && !meant && !pairs.some(miscalculated) ? refillCalcs(pairs, keep, range) : null;
        if (refilled) [pairs, keep] = [refilled, keep.map(() => true)];
        const dropped = keep.filter((k) => !k).length;
        const numeric = pairs.every((p) => mathValue(p.left, vi) !== null && mathValue(p.right, vi) !== null);
        const repair = dropped > 0 && (dropped === 1 || numeric) && pairs.length - dropped >= 2 && !pairs.some(miscalculated);
        // Không bỏ bớt cặp được thì vẫn báo lỗi mềm: "1/2 ↔ 2/4, 3/6 ↔ 4/8, 5/10 ↔ 6/12" vế nào cũng nối được với nhau.
        const clash = sameValue(pairs.map(bareValue));
        const note = repair || clash ? `${[repeats(pairs.map((p) => p.left), "pairs left"), repeats(pairs.map((p) => p.right), "pairs right")].filter(Boolean).join("; ") || clash}: replace each repeated pair with a new pair instead of deleting it` : "";
        if (repair) {
            o.pairs = (o.pairs as unknown[]).filter((_, i) => keep[i]);
            pairs = pairs.filter((_, i) => keep[i]);
        }
        const sorted = !numeric && pairs.length >= 4 && new Set(pairs.map((p) => choiceKey(p.right))).size * 2 <= pairs.length;
        // "/g/ hay /dʒ/": xếp từ vào nhóm không làm được bằng ghép cặp, báo "must not repeat" thì model viết lại y cũ (27/12: 3/3 lượt 422).
        if (sorted) throw new Error(`${repeats(pairs.map((p) => p.right), "pairs right")}; this activity joins one left item to one right item, so it cannot sort words into groups: pair each word with its own short meaning instead, and say in the explanation which group each word belongs to`);
        unique(pairs.map((p) => p.left), "pairs left");
        unique(pairs.map((p) => p.right), "pairs right");
        const content = {
            pairs: pairs.map((p, i) => ({ id: `p${i + 1}`, left: p.left, leftImageMediaId: null, right: p.right })),
            explanation: pairsExplanation(pairs, str(o.explanation, "explanation", 1000), repair || refilled ? gone : [], vi),
        };
        if (repair || clash) repairedPairs.set(content, { note, before: keep.length, clash: !repair });
        return content;
    },
    ORDER(o, _rng, input) {
        // Chấp nhận cả ["The", …] lẫn [{text: "The"}, …]: model hay trả dạng thứ hai, lệch nhỏ không đáng một lượt thử lại.
        // Trần 16 trước khi ghép ("grandmother" 11 chữ cái), trần 10 của app xét lại sau khi ghép.
        const many = Array.isArray(o.items) && o.items.length > 10 && o.items.length <= 16;
        const written = list(o.items, "items", 2, many ? 16 : 10).map((x, i) =>
            str(x && typeof x === "object" ? (x as { text?: unknown }).text : x, `items[${i}]`, 300),
        );
        const counted = requestedCount("ORDER", input.instructions) !== null || /mảnh|cụm|phần|đoạn|(?<!\p{L})vế(?!\p{L})|\b(?:chunk|phrase|part|piece|hal(?:f|ve))s?\b/iu.test(teacherInstructions(input.instructions));
        const items = subjectKind(input.subject) === "language"
            ? orderPieces(written, [input.topic, o.title, o.explanation].join(" "), input.content_language === "en", counted) : written;
        list(items, "items", 2, 10);
        const repeated = repeats(items, "items", true);
        if (repeated) throw new Error(`${repeated}; in a sentence or a word join a repeated piece to the one beside it; leave out only a repeated step`);
        const content = { items: items.map((text, i) => ({ id: `w${i + 1}`, text })), explanation: str(o.explanation, "explanation", 1000) };
        writtenItems.set(content, Math.min(written.length, 10));
        return content;
    },
    FLASHCARD(o, _rng, input) {
        const cards = list(o.cards, "cards", 1, 60).map((x, i) => {
            const c = obj(x, `cards[${i}]`);
            // V2: phiên âm + câu ví dụ hiện trong Sổ tay từ vựng. `id` để trống: moov-app tự suy từ mặt trước như thẻ giáo viên tự tạo.
            // Phiên âm chỉ cho từ của ngôn ngữ đang học: thẻ tiếng Việt trong khoá tiếng Việt mà ghi IPA thì sai và vô ích (prod 27/12).
            const phonetic = input.content_language === "vi" && !/tieng (?!viet)|ngoai ngu|english/.test(plain(input.subject ?? "")) && (/[ăđơưạ-ỹ]/iu.test(String(c.front).normalize("NFC")) || /tieng viet|ngu van/.test(plain(input.subject ?? ""))) ? null : optionalStr(c.phonetic, `cards[${i}].phonetic`, 100);
            const example = optionalStr(c.example, `cards[${i}].example`, 500);
            return {
                front: str(c.front, `cards[${i}].front`, 300),
                back: str(c.back, `cards[${i}].back`, 300),
                ...(phonetic && { phonetic }),
                ...(example && { example }),
                imageMediaId: null,
                audioMediaId: null,
            };
        });
        unique(cards.map((c) => c.front), "cards front");
        return { cards };
    },
    CONTENT(o) {
        return { blocks: textBlocks(o.blocks, "blocks", 30) };
    },
    NUMERIC(o) {
        const answer = typeof o.answer === "string" && /^\s*-?\d+(\.\d+)?\s*$/.test(o.answer) ? Number(o.answer) : o.answer;
        if (typeof answer !== "number" || !Number.isFinite(answer)) throw new Error('answer must be a JSON number without unit (put the unit in "unit")');
        const tolerance = o.tolerance ?? 0;
        if (typeof tolerance !== "number" || !Number.isFinite(tolerance) || tolerance < 0) throw new Error("tolerance must be a number >= 0");
        const expression = str(o.answer_expression, "answer_expression", 300);
        let computed: number;
        try {
            // Đề ghi "lấy π = 3,14" (sách Việt) thì tính π bằng 3,14 như đề (review 12/12).
            computed = evalArithmetic(typeof o.question === "string" && /3[.,]14/.test(o.question) ? expression.replace(/pi|π/gi, "(3.14)") : expression, true);
        } catch (error) {
            throw new Error(`answer_expression "${expression}" ${(error as Error).message}; write it with numbers, + - * / ^ ( ), sqrt() and pi only (a percentage as 20/100; // and % only as the integer division and remainder of a programming language)`, { cause: error });
        }
        // Đáp số được làm tròn tới số chữ số nó ghi (6 ↔ 5,9 thì sai; 28,27 ↔ 28,274 thì đúng) hoặc tới sai số đề cho.
        const decimals = (String(answer).split(".")[1] ?? "").length;
        if (Math.abs(computed - answer) > Math.max(tolerance, 0.5 * 10 ** -decimals) + 1e-9 * Math.max(1, Math.abs(answer))) {
            throw new Error(`answer_expression "${expression}" equals ${+computed.toPrecision(12)}, but answer is ${answer}; redo the calculation step by step and make answer, answer_expression and explanation agree`);
        }
        return {
            prompt: [{ type: "TEXT", markdown: str(o.question, "question", 4000) }],
            answer,
            tolerance,
            unit: optionalStr(o.unit, "unit", 20),
            explanation: str(o.explanation, "explanation", EXPLANATION_DRAFT_MAX),
            answer_expression: expression,
        };
    },
    DIALOGUE(o, rng, input) {
        const partnerName = str(o.partnerName, "partnerName", 100);
        let turnText = "";
        let explanation = str(o.explanation, "explanation", 1000);
        let previous: { speaker: string; correct?: string } | null = null;
        const turns = list(o.turns, "turns", 2, 20).map((x, i) => {
            const t = obj(x, `turns[${i}]`);
            if (t.speaker === "PARTNER") {
                const text = str(t.text, `turns[${i}].text`, 300);
                const said = previous?.correct;
                // Hợp đồng V2 trang 9: lời PARTNER không nhắc lại câu đúng của lượt trước. Câu đáp 1–2 từ ("Blue.") thì chỉ bắt khi trùng hẳn.
                if (said && (words(text) === words(said) || (said.split(/\s+/).length >= 3 && words(text).includes(words(said))))) {
                    throw new Error(`turns[${i}] (PARTNER) repeats the correct reply of the STUDENT turn before it; react to that reply without repeating it`);
                }
                previous = { speaker: "PARTNER" };
                turnText = text;
                return { id: `t${i + 1}`, speaker: "PARTNER", text, audioMediaId: null, options: [] as unknown[] };
            }
            if (t.speaker !== "STUDENT") throw new Error(`turns[${i}].speaker must be PARTNER or STUDENT`);
            if (previous?.speaker === "STUDENT") throw new Error(`turns[${i - 1}] and turns[${i}] are both STUDENT; put a PARTNER turn between them`);
            const options = choices(t.options, `turns[${i}].options`, 2, 4, false, rng, null);
            if (input.content_language === "en" && previous?.speaker === "PARTNER") explanation = fixReplies(turnText, options, explanation);
            previous = { speaker: "STUDENT", correct: options.find((x) => x.correct)?.text };
            return { id: `t${i + 1}`, speaker: "STUDENT", text: null, audioMediaId: null, options: options as unknown[] };
        });
        if (!turns.some((t) => t.speaker === "STUDENT")) throw new Error("turns need at least one STUDENT turn");
        return { partnerName, turns, explanation };
    },
    WRITING(o, _rng, input) {
        const guide = input.writing_guide;
        // Đề thi có số từ TỐI THIỂU nằm trong đề; maxWords là trần hiển thị nên để trống.
        const maxWords = guide ? null : (o.maxWords ?? null);
        if (maxWords !== null && !(Number.isInteger(maxWords) && (maxWords as number) >= 1 && (maxWords as number) <= 2000)) {
            throw new Error("maxWords must be an integer 1-2000 or null");
        }
        // Các câu server thêm (độ dài/thời gian ≤ 52 ký tự + mục tiêu giáo viên ≤ 27) vẫn phải dưới trần 4000 ký tự của khối chữ moov-app.
        const toeicRequest = guide?.task_type === "TOEIC_W_WRITTEN_REQUEST";
        let task = toeicRequest ? "" : str(o.task, "task", guide ? 3900 : 4000);
        // Đề luyện thi có câu phải giữ (câu mở đầu truyện B1, thư bạn gửi): chỉ xoá câu mẫu ở đề thường.
        if (!guide) {
            task = dropSampleSentences(task);
            if (!/\p{L}/u.test(task)) throw new Error('"task" must say what to write, not only an example');
        }
        const words = guide ? WRITING_TASKS[writingTaskKey(guide)] : null;
        // Ý bắt buộc gửi lại cho writing/grade (moov-app WritingGuide: ≤ 6 ý, ≤ 300 ký tự).
        // Truyện B1 thật không có ý bắt buộc, chỉ câu mở đầu; ý model tự thêm ("tả nhân vật phản ứng ra sao") làm máy chấm trừ điểm oan → bỏ.
        const story = guide?.task_type === "STORY";
        const cut = (!guide || story || toeicRequest ? [] : list(o.content_points ?? [], "content_points", 1, 6))
            .map((x, i) => str(x, `content_points[${i}]`, 300).replace(EXAMPLE_CLAUSE, "").replace(/\s+/g, " ").replace(/\s+([.,;:!?])/g, "$1").replace(/[,;:]+$/, "").trim())
            .filter((x) => /\p{L}/u.test(x));
        // moov-app tách ý theo dòng: mỗi ý một dòng, không trùng (cắt ví dụ có thể làm hai ý thành một).
        let points: string[] = [...new Map(cut.map((x) => [choiceKey(x), x])).values()];
        if (guide && !points.length && !story && !toeicRequest) throw new Error("content_points must restate what the task asks the learner to do, not only examples");
        if (toeicRequest) {
            const e = o.email && typeof o.email === "object" ? (o.email as Record<string, unknown>) : null;
            if (!e) throw new Error('for TOEIC_W_WRITTEN_REQUEST return "email": {"from", "to", "subject", "body"} instead of "task"; the server writes the directions');
            const email = Object.fromEntries((["from", "to", "subject", "body"] as const).map((k) => [k, str(e[k], `email.${k}`, k === "body" ? 3000 : 120)]));
            // Ý chấm = đúng các việc trong chỉ dẫn.
            points = [...toeicReplyTasks(input)];
            // Chỉ dẫn gọi tên người trả lời: phải có tên trước dấu phẩy (", Office Manager" ra "as if you are .").
            const name = /^([^,]*\p{L}[^,]*),\s*\S/u.exec(email.to!)?.[1]!.trim();
            if (!name) throw new Error('"email.to" must be "name, job title" of the person who answers the e-mail');
            task = toeicRequestTask(email, name, points);
        }
        if (guide) {
            // "Name <a@b.com>" trong thư TOEIC thành link mailto bấm được ở trang làm bài (người thật xem 24/12): chỉ giữ tên.
            task = task.replace(/\s*<[^\s<>@]+@[^\s<>]+>/g, "");
            if (words) {
                // Học sinh chỉ thấy đề (không thấy aiGuide): đề phải ghi độ dài của dạng đề thi; ghi số khác thì đổi thành số của dạng đề.
                const stated = [...task.matchAll(STATED_WORDS)];
                if (!stated.length) task = `${task}\n\n${lengthLine(guide.rubric, words)}`;
                else if (!stated.some((m) => Number(m[1]) === words)) task = task.replace(STATED_WORDS, String(words));
            } else if (!/\bminutes?\b/i.test(task)) {
                // Thư TOEIC không có số từ: thời gian của đề thật là chỉ dẫn độ dài duy nhất.
                task = `${task}\n\nYou have 10 minutes to read and answer the e-mail.`;
            }
            // Giáo viên dặn dài hơn chuẩn của đề ("viết 200 từ" cho thư IELTS 150 từ): giữ câu chuẩn, thêm mục tiêu của giáo viên. Dưới 20 từ không phải độ dài ("2 từ nối").
            const asked = Math.max(...Object.values(statedLengths(teacherInstructions(input.instructions))));
            if (asked > Math.max(words ?? 0, 20) && asked <= 2000 && !new RegExp(`(?<!\\d)${asked}(?!\\d)`).test(task)) task = `${task}\n\nAim for about ${asked} words.`;
            // Đề thật luôn cho sẵn lời chào; model quên ở khoảng nửa số thư, soạn lại chưa chắc nhớ (prod 28/12).
            if (guide.task_type === "IELTS_TASK_1" && !/\bdear\b|\b(?:begin|start) (?:your letter|the letter|with)\b/i.test(task)) task = `${task}\n\nBegin your letter as follows:\n\nDear ....................,`;
        }
        const content: C = { prompt: [{ type: "TEXT", markdown: task }], maxWords };
        if (guide) {
            content.aiGuide = { rubric: guide.rubric, taskType: guide.task_type, ...(points.length ? { contentPoints: points } : {}) };
        }
        return content;
    },
    SPEAKING(o) {
        const sentences = list(o.sentences, "sentences", 1, 20).map((x, i) => {
            const text = str(x && typeof x === "object" ? (x as { text?: unknown }).text : x, `sentences[${i}]`, 200);
            if (UNREADABLE.test(text)) throw new Error(`sentences[${i}] has a URL, math, symbol or emoji that cannot be read aloud; use plain words`);
            return text;
        });
        unique(sentences, "sentences");
        const instruction = optionalStr(o.instruction, "instruction", 4000);
        return {
            prompt: instruction ? [{ type: "TEXT", markdown: instruction }] : null,
            sentences: sentences.map((text, i) => ({ id: `s${i + 1}`, text, audioMediaId: null })),
        };
    },
    TALK(o, _rng, input) {
        const guide = talkTask(input);
        const spec = TALK_TASKS[writingTaskKey(guide)]!;
        let question = dropSampleSentences(str(o.question, "question", 1200));
        const card = guide.task_type === "IELTS_PART_2";
        // Model có lúc viết cả thẻ vào "question" như đề giấy: tách ra. moov-app tự in "You should say:" trên các ý.
        const [topic = "", points] = card ? question.split(/\s*\**you should say:?\**:?\s*/i) : [];
        if (points !== undefined) question = topic.trim();
        if (!/\p{L}/u.test(stripMarks(question))) throw new Error('"question" must ask something, not only give an example or the points');
        const cues = card
            ? list(Array.isArray(o.cues) && o.cues.length ? o.cues : points?.split("\n").filter((l) => /\p{L}/u.test(l)), "cues", 3, 6).map((x, i) => str(x, `cues[${i}]`, 200).replace(/^[-*•–\s]+/, ""))
            : [];
        unique(cues, "cues");
        let info: string | null = null;
        if (guide.task_type === "TOEIC_S_RESPOND_WITH_INFO") {
            // Server dựng trang thông tin: model tự viết thì có trang không ghi phòng mà người gọi lại hỏi phòng (đo thật 26/12).
            const page = obj(o.info, "info");
            const line = (v: unknown, field: string) => str(v, `info.${field}`, 160).replace(/^[-*•–\s]+/, "").replace(/\*\*/g, "");
            // Chỉ bỏ năm ở ngày và cuối tên trang: "Room 2024", "$2000" trong các dòng là dữ kiện.
            const noYear = (v: string) => v.replace(/,?\s*\b20\d\d\s*$/, "");
            const rows = list(page.rows, "info.rows", 3, 8).map((x, i) => line(x, `rows[${i}]`));
            unique(rows, "info.rows");
            const [title, date, place] = [line(page.title, "title"), line(page.date, "date"), line(page.place, "place")];
            info = `**${noYear(title)}**\n\nDate: ${noYear(date)}\n\nPlace: ${place}\n\n${rows.map((r) => `- ${r}`).join("\n")}`;
            // Người gọi hỏi điều trang không có thì em không trả lời được: mỗi điều hỏi phải kèm dòng có câu trả lời.
            const flat = (t: string) => ` ${t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
            const facts = flat(["title", title, "date", date, "place", place, ...rows].join("\n"));
            for (const [i, x] of list(o.answers, "answers", 1, 4).entries()) {
                const from = str(obj(x, `answers[${i}]`).line, `answers[${i}].line`, 200);
                // Model gộp hai chỗ của trang vào một dòng ("Friday, October 20, Room 5"): từng phần phải có trên trang.
                if (!/[\p{L}\p{N}]/u.test(from) || !from.split(/[,;]|:(?!\d)/).every((x) => !/[\p{L}\p{N}]/u.test(x) || facts.includes(flat(x)))) throw new Error(`answers[${i}].line "${from.slice(0, 80)}" is not on the page: the caller may only ask for facts written in "info"`);
            }
        }
        const times = talkTimes(input.instructions);
        return {
            rubric: guide.rubric,
            taskType: guide.task_type,
            prompt: [{ type: "TEXT", markdown: spec.lead }, { type: "TEXT", markdown: question }],
            ...(card ? { cues } : {}),
            ...(info ? { info: [{ type: "TEXT", markdown: info }] } : {}),
            prepSeconds: times.prep ?? spec.prep,
            talkSeconds: times.talk ?? spec.talk,
        };
    },
    PASSAGE(o, rng, input) {
        const blocks = textBlocks(o.passage, "passage", 30);
        const questions = readingQuestions(o.questions, rng, input, blocks.map((b) => b.markdown).join("\n"), "passage", 15);
        return { blocks, questions, explanation: str(o.explanation, "explanation", 1000) };
    },
    LISTENING(o, rng, input) {
        const voices = new Map<string, string>();
        const script = list(o.script, "script", 1, LISTENING_MAX_LINES).map((x, i) => {
            const l = obj(x, `script[${i}]`);
            const speaker = l.speaker == null || String(l.speaker).trim() === "" ? null : str(l.speaker, `script[${i}].speaker`, 40);
            if (l.voice !== "female" && l.voice !== "male") throw new Error(`script[${i}].voice must be "female" or "male"`);
            // Một người nói một giọng suốt bài: dòng sau ghi giọng khác thì theo dòng đầu của người đó.
            const voice = voices.get(speaker ?? "") ?? l.voice;
            voices.set(speaker ?? "", voice);
            // Emoji không đọc thành lời (máy đọc cũng bỏ): bỏ luôn khỏi lời băng.
            const text = stripEmoji(str(l.text, `script[${i}].text`, 500)).replace(/\s+/gu, " ").trim();
            if (!text) throw new Error(`script[${i}].text is empty`);
            return { id: `l${i + 1}`, speaker, voice, text };
        });
        if (voices.size > 2) throw new Error(`use at most 2 speakers, you used ${voices.size}: keep one woman or girl and one man or boy; when the task is about more people (who likes what, who does what), these two talk about the others by name and the others never speak`);
        if (voices.size === 2 && new Set(voices.values()).size === 1) throw new Error("the two speakers need different voices: make one female and one male so learners can tell them apart");
        const chars = script.reduce((n, l) => n + l.text.length, 0);
        if (chars > LISTENING_MAX_CHARS) throw new Error(`the script is ${chars} characters, more than ${LISTENING_MAX_CHARS}; shorten it`);
        // Học sinh chỉ nghe lời thoại, không nghe tên người nói: đáp án điền phải nằm trong lời được đọc.
        const questions = readingQuestions(o.questions, rng, input, script.map((l) => l.text).join("\n"), "script", 10);
        // Số nghe được thì em gõ chữ số hay chữ đều đúng ("four" ↔ "4"); shortcut: chỉ tiếng Anh 0–99, ngôn ngữ khác thì model tự liệt kê.
        if (input.content_language === "en") {
            for (const q of questions) {
                if (!q.answers) continue;
                const have = new Set(q.answers.map((a) => a.toLowerCase()));
                q.answers = [...q.answers, ...[...new Set(q.answers.map(enNumberForm))].filter((f): f is string => !!f && !have.has(f))].slice(0, 10);
            }
        }
        // moov-app đọc `script` thành mp3 (POST /tts `lines`) rồi điền audioMediaId; mặc định cho nghe 2 lần.
        return { script, audioMediaId: null, maxPlays: 2, questions, explanation: str(o.explanation, "explanation", 1000) };
    },
    CODE_GRID(o, _rng, input) {
        // Lưới lệch hàng → server bù ô trống chứ không bắt vẽ lại; lời giải server tự tìm nên vẫn khớp lưới.
        let rows = checkRows(padRows(o.rows));
        if (coinsIn(rows) > 6) throw new Error("use at most 6 coins (o)");
        const asked = list(o.allowedBlocks, "allowedBlocks", 1, 8);
        if (asked.some((b) => !ALL_BLOCKS.includes(b as BlockType)) || new Set(asked).size !== asked.length) {
            throw new Error(`allowedBlocks must list different blocks from ${ALL_BLOCKS.join(", ")}`);
        }
        let allowed = new Set(asked as string[]);
        const taught = gridTopicBlocks(input);
        for (const b of taught) allowed.add(b);
        // Chỉ cho một chiều quay mà đường ngắn nhất cần chiều kia thì học sinh phải quay trái 3 lần thay cho quay phải (đo 27/12): bài dạy rẽ trái thì lật lưới
        // trên xuống dưới (đề nói vị trí trên/dưới thì không lật được, để lượt kiểm báo model vẽ lại), còn lại thì cho thêm chiều kia.
        const turns = (["TURN_LEFT", "TURN_RIGHT"] as const).filter((t) => allowed.has(t));
        if (turns.length === 1) {
            const one = turns[0]!;
            const other = one === "TURN_LEFT" ? "TURN_RIGHT" : "TURN_LEFT";
            const free = solveGrid(rows, new Set([...allowed, other]));
            const own = solveGrid(rows, allowed);
            const only = ONE_TURN_ONLY.test(`${input.topic ?? ""}\n${teacherInstructions(input.instructions)}\n${String(o.task)}`);
            if (free?.includes(other) && !(own && own.length <= free.length)) {
                if (taught.includes(one) && !free.includes(one) && !UP_DOWN.test(String(o.task).replace(/pick up|pick them up|pick it up/gi, ""))) rows = flipRows(rows);
                else if (!only) allowed.add(other);
            }
        }
        if (taught.includes("IF_OBSTACLE")) rows = faceForIf(rows);
        // Lời giải do server tìm, không lấy của model: model rất kém đếm ô trên lưới, mà lời giải sai thì moov-app từ chối lúc lưu.
        let moves = solveGrid(rows, allowed);
        if (!moves) {
            const fixed = repairGrid(rows, allowed);
            logger.info({ removed: fixed.removed, added: [...fixed.allowed].filter((b) => !allowed.has(b)) }, "code grid repaired");
            rows = fixed.rows;
            allowed = fixed.allowed;
            moves = solveGrid(rows, allowed)!;
        }
        // Số xu giáo viên gõ ("nhat 3 xu") → server đặt đúng số đó trên đường đi, không bắt model vẽ lại.
        const askedCoins = /(\d+)\s*(?:đồng xu|dong xu|xu|coins?)(?![\p{L}])/iu.exec(teacherInstructions(input.instructions));
        // Đề bảo nhặt xu mà lưới không có xu nào (đo 27/12: 2/12 bài) → đặt 2 xu lên đường đi.
        const wanted = askedCoins ? Math.min(Number(askedCoins[1]), 6) : !coinsIn(rows) && MENTIONS_COINS.test(String(o.task)) && !BLOCK_LIMIT.test(teacherInstructions(input.instructions)) ? 2 : null;
        if (wanted !== null && coinsIn(rows) !== wanted) {
            rows = setCoins(rows, moves, wanted);
            if (wanted > 0) allowed.add("PICK");
        }
        // Bài dạy khối nào thì khối đó phải có trong khay; bài dạy câu lệnh nếu thì lời giải mẫu dùng khối nếu khi lưới cho phép.
        // Lời giải có khối nếu cần ít nhất 4 khối: giáo viên giới hạn ít hơn thì giữ lời giải ngắn, không để thành lỗi cứng.
        const typed = TEACHER_MAX_BLOCKS.exec(teacherInstructions(input.instructions));
        const teacherMax = typed ? Number(typed[1] ?? typed[2]) : null;
        // Đề tự ghi số khối ("dùng tối đa 3 khối") thì giới hạn là maxBlocks của model.
        const cap = teacherMax ?? (BLOCK_LIMIT.test(String(o.task)) && typeof o.maxBlocks === "number" ? o.maxBlocks : MAX_BLOCKS);
        const solve = (map: string[]) => {
            const found = taught.includes("IF_OBSTACLE") ? solveWithIf(map) : null;
            const withIf = found && countBlocks(found) > cap ? null : found;
            return withIf ?? toProgram(solveGrid(map, allowed)!, allowed.has("REPEAT") || taught.includes("REPEAT"));
        };
        let sampleSolution = solve(rows);
        // Vượt số khối giáo viên cho: bớt xu (còn ít nhất 1, đề có nói tới xu), bản đồ một hàng thì bớt ô cỏ, rồi mới bắt model vẽ lại; giáo viên gõ số xu thì giữ đủ xu.
        while (teacherMax !== null && countBlocks(sampleSolution) > teacherMax) {
            const swap = (kind: string, by: string) => rows.flatMap((r, y) => [...r].flatMap((cell, x) => (cell === kind ? [rows.map((row, i) => (i === y ? row.slice(0, x) + by + row.slice(x + 1) : row))] : [])));
            const maps = !askedCoins && coinsIn(rows) > 1 ? swap("o", ".") : rows.length === 1 ? swap(".", "") : [];
            if (!maps.length) break;
            rows = maps.reduce((best, m) => (countBlocks(solve(m)) < countBlocks(solve(best)) ? m : best));
            sampleSolution = solve(rows);
        }
        for (const b of [...taught, ...usedBlocks(sampleSolution)]) allowed.add(b);
        const starBlocks = countBlocks(sampleSolution);
        if (starBlocks > MAX_BLOCKS) throw new Error(`the solution needs ${starBlocks} blocks, more than ${MAX_BLOCKS}; use a smaller grid or allow REPEAT`);
        const roomy = Math.min(MAX_BLOCKS, starBlocks + 3);
        let maxBlocks = teacherMax ?? (o.maxBlocks == null ? roomy : o.maxBlocks);
        if (!Number.isInteger(maxBlocks) || (maxBlocks as number) > MAX_BLOCKS) throw new Error(`maxBlocks must be an integer up to ${MAX_BLOCKS}`);
        if ((maxBlocks as number) < starBlocks) {
            // Model đếm khối kém (prod 25/12: 2/4 bài "Loops with REPEAT" 422 vì maxBlocks nhỏ hơn lời giải server tìm, lượt sửa vẫn nhỏ):
            // không ai ghi số khối thì server nới như khi model để trống; giáo viên hay đề có ghi thì bắt model vẽ đường ngắn hơn, không nới quá số đó.
            if (BLOCK_LIMIT.test(teacherInstructions(input.instructions))) {
                throw new Error(`the shortest solution needs ${starBlocks} blocks but maxBlocks is ${maxBlocks}; the block limit written in the instructions or the task must stay, so make the path shorter or more repetitive`);
            }
            if (typeof o.task === "string" && BLOCK_LIMIT.test(o.task)) {
                throw new Error(`the shortest solution needs ${starBlocks} blocks but maxBlocks is ${maxBlocks}; make the path shorter or more repetitive, or remove the block count from the task`);
            }
            logger.info({ from: maxBlocks, to: roomy }, "code grid maxBlocks raised");
            maxBlocks = roomy;
        }
        checkProgram(sampleSolution, allowed, maxBlocks as number);
        const run = runGrid(rows, starBlocks, sampleSolution);
        if (!run.reached || run.coins !== run.coinsTotal) throw new Error("internal: sample solution does not solve the grid");
        return {
            prompt: [{ type: "TEXT", markdown: nameGridBlocks(str(o.task, "task", 4000), input.content_language) }],
            rows,
            allowedBlocks: ALL_BLOCKS.filter((b) => allowed.has(b)),
            maxBlocks,
            starBlocks,
            sampleSolution,
            explanation: describeProgram(sampleSolution, input.content_language),
        };
    },
    CODE_TEXT(o) {
        if (o.language !== "PYTHON" && o.language !== "JAVASCRIPT") throw new Error('language must be "PYTHON" or "JAVASCRIPT"');
        // Code giữ nguyên khoảng trắng (thụt lề là cú pháp), không trim như chữ thường.
        const code = (v: unknown, field: string, empty: boolean) => {
            if (typeof v !== "string" || (!empty && !v.trim())) throw new Error(`${field} must be ${empty ? "a string" : "a non-empty string"}`);
            if (v.length > 20_000) throw new Error(`${field} exceeds 20000 characters`);
            return v;
        };
        const timeLimitSeconds = o.timeLimitSeconds ?? 2;
        if (!Number.isInteger(timeLimitSeconds) || (timeLimitSeconds as number) < 1 || (timeLimitSeconds as number) > 10) throw new Error("timeLimitSeconds must be an integer 1-10");
        const tests = list(o.tests, "tests", 1, 20).map((x, i) => {
            const t = obj(x, `tests[${i}]`);
            if (typeof t.input !== "string" || t.input.length > 2_000) throw new Error(`tests[${i}].input must be text up to 2000 characters (may be empty)`);
            if (typeof t.expected !== "string" || !t.expected.trim() || t.expected.length > 2_000) throw new Error(`tests[${i}].expected must be non-empty text up to 2000 characters`);
            return { id: `t${i + 1}`, input: t.input, expected: t.expected, hidden: t.hidden === true };
        });
        if (tests.every((t) => t.hidden)) throw new Error('at least one test must be visible ("hidden": false)');
        unique(tests.map((t) => t.input.trim()), "tests input", true);
        const sampleSolution = code(o.sampleSolution, "sampleSolution", false);
        return {
            prompt: [{ type: "TEXT", markdown: str(o.task, "task", 4000) }],
            language: o.language,
            starterCode: hideSolution(code(o.starterCode ?? "", "starterCode", true), sampleSolution),
            timeLimitSeconds,
            tests,
            sampleSolution,
            explanation: str(o.explanation, "explanation", 1000),
        };
    },
    APP_BUILDER(o) {
        const components = checkDesign(obj(o.design, "design").components);
        const rubric = checkRubric(o.rubric, components);
        const solved = countAppBlocks(o.solutionBlocks);
        if (solved < 1) throw new Error("solutionBlocks must hold the blocks of the finished app (event handlers and their statements)");
        // minBlocks không vượt số khối lời giải mẫu của chính model (đếm như AppProjects): học sinh không phải thêm khối thừa cho đủ điểm.
        rubric.minBlocks = Math.min(rubric.minBlocks, solved);
        return {
            prompt: [{ type: "TEXT", markdown: str(o.task, "task", 4000) }],
            design: { components },
            blocks: [],
            rubric,
            imageMediaIds: [],
            audioMediaIds: [],
            explanation: str(o.explanation, "explanation", 1000),
        };
    },
    BLOCK_STAGE(o, _rng, input) {
        const task = str(o.task, "task", 4000);
        return { prompt: [{ type: "TEXT", markdown: task }], starterMediaId: null, rubric: checkStageRubric(o.rubric, task, input.learner_age), explanation: str(o.explanation, "explanation", 1000) };
    },
    BLOCK_JR(o, _rng, input) {
        const task = str(o.task, "task", 4000);
        return { prompt: [{ type: "TEXT", markdown: task }], starterMediaId: null, rubric: checkJrRubric(o.rubric, task, input.learner_age), explanation: str(o.explanation, "explanation", 1000) };
    },
};

export interface Activity {
    type: SupportedType;
    title: string;
    points: number | null;
    section: string | null;
    content: Record<string, unknown>;
}

/** Output model (đã parse) → Activity đúng hợp đồng. Sai luật → throw kèm lý do (gửi lại cho model ở lượt thử lại). */
export const VI_MARKS = /[ăâđêôơưàảãáạằẳẵắặầẩẫấậèẻẽéẹềểễếệìỉĩíịòỏõóọồổỗốộờởỡớợùủũúụừửữứựỳỷỹýỵ]/i;
// Qwen thỉnh thoảng chen chữ Trung/Nhật/Hàn vào câu tiếng Việt → chặn chung cho mọi output.
export const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
/** Mã ngôn ngữ là tiếng Trung/Nhật/Hàn (kể cả "zh-TW"): chữ CJK là ngôn ngữ đích, không coi là lỗi. */
export const isCjkLanguage = (code: string) => ["zh", "ja", "ko"].includes(code.toLowerCase().split("-")[0]!);
/** Tỉ lệ từ có dấu tiếng Việt trong các đoạn chữ. */
export const viShare = (texts: string[]) => {
    const words = texts.join(" ").split(/\s+/).filter(Boolean);
    return words.filter((w) => VI_MARKS.test(w)).length / Math.max(1, words.length);
};
type C = Record<string, unknown>;
/** Phần người học đọc và trả lời (viết theo content_language). */
function learnerTexts(type: SupportedType, c: C): string[] {
    // Khối IMAGE (sau khi gắn ảnh) không có chữ.
    const markdown = (v: unknown) => ((v ?? []) as { markdown?: unknown }[]).filter((b) => typeof b?.markdown === "string").map((b) => b.markdown as string);
    const texts = (v: unknown) => ((v ?? []) as { text: string | null }[]).map((x) => x.text ?? "");
    switch (type) {
        case "MCQ": return [...markdown(c.prompt), ...texts(c.options)];
        case "FILL_BLANK": return [String(c.text), ...(c.blanks as { answers: string[] }[]).flatMap((b) => b.answers)];
        case "MATCH": return (c.pairs as { left: string }[]).map((p) => p.left);
        case "ORDER": return texts(c.items);
        case "FLASHCARD": return (c.cards as { front: string }[]).map((x) => x.front);
        // Trang lý thuyết cũng viết theo content_language như mọi phần khác.
        case "CONTENT": return [];
        case "NUMERIC": case "WRITING": case "CODE_GRID": case "APP_BUILDER": case "CODE_TEXT": case "BLOCK_STAGE": case "BLOCK_JR": return markdown(c.prompt);
        case "SPEAKING": return texts(c.sentences);
        case "TALK": return [...markdown(c.prompt).slice(1), ...((c.cues ?? []) as string[]), ...markdown(c.info)];
        case "DIALOGUE": return (c.turns as { text: string | null; options: unknown }[]).flatMap((t) => [t.text ?? "", ...texts(t.options)]);
        case "LISTENING": return [
            ...(c.script as { text: string }[]).map((l) => l.text),
            ...(c.questions as { prompt: string; options: unknown; answers: string[] | null }[]).flatMap((q) => [q.prompt, ...texts(q.options), ...(q.answers ?? [])]),
        ];
        case "PASSAGE": return [
            ...markdown(c.blocks),
            ...(c.questions as { prompt: string; options: unknown; answers: string[] | null }[]).flatMap((q) => [q.prompt, ...texts(q.options), ...(q.answers ?? [])]),
        ];
    }
}
const words = (s: string) => ` ${s.normalize("NFC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;

// Tổng lặp đứng riêng ("4 + 4 + 4", không phải một phần của "5 + 4 + 4 + 4") và phép nhân 2 số.
// Ranh giới số: "2,5" và "2.5" là số thập phân, còn dấu chấm/phẩy cuối câu ("… là 4 × 2.") thì không.
const REPEATED_SUM = /(?<!\d|\d[.,]|\+\s*)(\d+)(?:\s*\+\s*\1(?!\d|[.,]\d))+(?!\s*\+)/g;
const PRODUCT = /(?<!\d|\d[.,])(\d+)\s*×\s*(\d+)(?![\d!^]|[.,]\d)/g;
/** Một đoạn có đúng 1 tổng lặp và phép nhân của đúng 2 số đó mà chỉ viết ngược ("2 + 2 + 2 + 2" với "4 × 2") → lời nhắc; còn lại null. */
function mulOrderSlip(text: string): [a: string, n: string] | null {
    const t = text.replace(/\\times|\\cdot|[·*]/g, "×").replace(/(\d)\s*[xX]\s*(?=\d)/g, "$1×");
    const sums = [...new Set([...t.matchAll(REPEATED_SUM)].map((m) => `${m[1]}:${m[0].split("+").length}`))];
    if (sums.length !== 1) return null;
    const [a, n] = sums[0]!.split(":") as [string, string];
    if (a === n) return null;
    const products = new Set([...t.matchAll(PRODUCT)].map((m) => `${m[1]} × ${m[2]}`));
    if (!products.has(`${n} × ${a}`) || products.has(`${a} × ${n}`)) return null;
    return [a, n];
}
/** Sách Toán 2 viết "2 + 2 + 2 + 2 = 2 × 4"; model hay viết ngược (demo 07/12). Xét từng cụm học sinh đọc cùng nhau: câu hỏi + đáp án đúng, cặp nối, thẻ, câu điền đã lấp, lời giải. */
function mulOrderPair(type: string, c: C): [a: string, n: string] | null {
    const md = (v: unknown) => ((v ?? []) as { markdown: string }[]).map((b) => b.markdown).join(" ");
    const units: string[] = [typeof c.explanation === "string" ? c.explanation : ""];
    if (type === "MCQ") units.push(`${md(c.prompt)} | ${(c.options as { text: string; correct: boolean }[]).filter((o) => o.correct).map((o) => o.text).join(" | ")}`);
    if (type === "MATCH") units.push(...(c.pairs as { left: string; right: string }[]).map((p) => `${p.left} | ${p.right}`));
    if (type === "FLASHCARD") units.push(...(c.cards as { front: string; back: string }[]).map((x) => `${x.front} | ${x.back}`));
    if (type === "FILL_BLANK") units.push(String(c.text).replace(/\{\{(\d+)\}\}/g, (_, i: string) => (c.blanks as { answers: string[] }[])[Number(i) - 1]?.answers[0] ?? ""));
    if (type === "NUMERIC" || type === "CONTENT") units.push(md(type === "NUMERIC" ? c.prompt : c.blocks));
    for (const unit of units) {
        const slip = mulOrderSlip(unit);
        if (slip) return slip;
    }
    return null;
}
export function mulOrderProblem(type: string, c: C): string | null {
    const pair = mulOrderPair(type, c);
    if (!pair) return null;
    const [a, n] = pair;
    return `write repeated sums the way Vietnamese textbooks do, (the repeated number) × (how many times): ${Array(Number(n)).fill(a).join(" + ")} = ${a} × ${n} ("${a} được lấy ${n} lần"), not ${n} × ${a}; use this order everywhere in the activity, and ${n} × ${a} means ${Array(Number(a)).fill(n).join(" + ")}`;
}
/**
 * Làm lại vẫn viết ngược (prod 09/12: "2 + 2 + 2 + 2 + 2" đánh dấu đúng "5 × 2"): đổi đúng cặp số đó thành a × n ở chữ học sinh đọc
 * (câu hỏi, lựa chọn đúng, câu điền, đáp án, cặp nối, thẻ, lời giải). Lựa chọn sai giữ nguyên; đổi xong mà trùng một lựa chọn sai thì không đổi.
 */
export function fixMulOrder(type: string, c: C, source?: string | null): boolean {
    const pair = mulOrderPair(type, c);
    if (!pair) return false;
    const [a, n] = pair;
    const product = new RegExp(String.raw`(?<![\d.,])${n}(\s*)(×|\\times|\\cdot|[xX*·])(\s*)${a}(?![\d!^]|[.,]\d)`, "g");
    const swap = (s: string) => s.replace(product, `${a}$1$2$3${n}`);
    const flat = (t: string) => t.normalize("NFC").toLowerCase().replace(/\s+/g, "");
    // Bài nối, thẻ: nhiều mục độc lập ("3 × 2" ở cặp khác có thể đúng) → chỉ đổi mục bị viết ngược; đổi xong trùng mục khác thì thôi.
    if (type === "MATCH" || type === "FLASHCARD") {
        const items = (type === "MATCH" ? (c.pairs as { left: string; right: string }[]).map((p) => [p.left, p.right]) : (c.cards as { front: string; back: string }[]).map((x) => [x.front, x.back])) as [string, string][];
        const next = items.map(([x, y]) => (mulOrderSlip(`${x} | ${y}`) ? [swap(x), swap(y)] : [x, y]) as [string, string]);
        if (new Set(next.map((i) => flat(i[0]))).size < next.length || (type === "MATCH" && new Set(next.map((i) => flat(i[1]))).size < next.length)) return false;
        if (type === "MATCH") (c.pairs as { left: string; right: string }[]).forEach((p, i) => ([p.left, p.right] = next[i]!));
        else (c.cards as { front: string; back: string }[]).forEach((x, i) => ([x.front, x.back] = next[i]!));
        return true;
    }
    if (type === "MCQ") {
        const options = c.options as { text: string; correct: boolean }[];
        const next = options.map((o) => (o.correct ? swap(o.text) : o.text));
        if (new Set(next.map(flat)).size < next.length) return false;
        options.forEach((o, i) => (o.text = next[i]!));
    }
    // Đáp án ô điền phải chép từ tài liệu: tài liệu viết ngược thì không đổi.
    const blanks = (c.blanks ?? []) as { answers: string[] }[];
    const calc = (t: string) => t.normalize("NFC").toLowerCase().replace(/\\times|[xX*·]/g, "×").replace(/\s+/g, "");
    if (source && blanks.some((b) => b.answers[0] !== swap(b.answers[0]!) && !calc(source).includes(calc(swap(b.answers[0]!))))) return false;
    if (typeof c.explanation === "string") c.explanation = swap(c.explanation);
    for (const field of ["prompt", "blocks"]) for (const b of (c[field] ?? []) as { markdown: string }[]) b.markdown = swap(b.markdown);
    if (typeof c.text === "string") c.text = swap(c.text);
    for (const b of blanks) b.answers = [...new Set(b.answers.map(swap))];
    return true;
}

// Bộ dấu của một chữ (cả "đ"), không kể vị trí: "hòa" và "hoà" cùng bộ dấu, "năm" và "nắm" khác.
const marks = (w: string) => [...w.normalize("NFD")].filter((ch) => /\p{M}|đ/u.test(ch)).sort().join("");

/**
 * Đáp án đầu tiên chỉ khác tài liệu ở dấu ("khi cacbonic" khi tài liệu ghi "khí cacbonic") → lấy đúng chữ trong tài liệu.
 * Model hay chép theo cách giáo viên gõ không dấu; bắt làm lại thì có lần 2 lượt liền vẫn sai (eval 2026-11-30).
 * `unmarked`: bài nhận gõ không dấu → giữ bản không dấu của chữ mới.
 */
function fixBlankSpelling(c: C, source: string, unmarked: boolean) {
    const src = words(source);
    const srcWords = source.normalize("NFC").match(/[\p{L}\p{N}]+/gu) ?? [];
    const bare = srcWords.map((w) => noMarks(w.toLowerCase()));
    for (const b of c.blanks as { answers: string[] }[]) {
        const first = b.answers[0] ?? "";
        if (src.includes(words(first))) continue;
        const typed = first.normalize("NFC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
        const target = typed.map(noMarks);
        if (!target.length) continue;
        for (let i = 0; i + target.length <= bare.length; i++) {
            // Chữ gõ không dấu lấy dấu của tài liệu; chữ có dấu phải cùng bộ dấu (prod 25/12: "năm" bị đổi thành "nắm" vì tài liệu có "Nắm vững").
            // Cùng bộ dấu mà dấu đặt khác chỗ ("hòa" / "hoà") vẫn lấy chữ tài liệu.
            if (target.every((t, k) => bare[i + k] === t && (typed[k] === t || marks(srcWords[i + k]!.toLowerCase()) === marks(typed[k]!)))) {
                const found = srcWords.slice(i, i + target.length).join(" ");
                const fixed = first === first.toLowerCase() ? found.toLowerCase() : found;
                b.answers = [...new Set([fixed, ...(unmarked ? [noMarks(fixed)] : []), ...b.answers.slice(1).filter((a) => words(a) !== words(fixed))])].slice(0, 10);
                break;
            }
        }
    }
}

// Số lượng giáo viên gõ trong instructions ("3 cho trong", "~6 the", "10 đáp án", "5 cap") và trần theo loại bài.
// sum: PASSAGE "5 câu trắc nghiệm + 3 câu điền từ" = 8 câu con; loại khác lấy số đầu tiên.
const COUNT: Partial<Record<SupportedType, { unit: RegExp; scriptLength?: true; max: number; list: string; name: string; sum?: boolean }>> = {
    MCQ: { unit: /(?:đáp án|dap an|lựa chọn|lua chon)(?! (?:sai|nhiễu|nhieu)(?!\p{L}))|options?|choices?/u, max: 8, list: "options", name: "options" },
    FILL_BLANK: { unit: /chỗ trống|cho trong|ô trống|o trong|ô|o(?=\s*(?:$|[.,;]))|blanks?|gaps?/, max: 20, list: "blanks", name: "blanks" },
    MATCH: { unit: /cặp|cap|pairs?/, max: 10, list: "pairs", name: "pairs" },
    ORDER: { unit: /mục|muc|bước|buoc|từ|items?|steps?|words?/, max: 10, list: "items", name: "items" },
    FLASHCARD: { unit: /thẻ|the|cards?|flashcards?/, max: 60, list: "cards", name: "cards" },
    DIALOGUE: { unit: /lượt|luot|turns?/, max: 20, list: "turns", name: "turns" },
    SPEAKING: { unit: /câu|cau|sentences?/, max: 20, list: "sentences", name: "sentences" },
    PASSAGE: { unit: /câu hỏi|cau hoi|câu|cau|questions?/, max: 15, list: "questions", name: "questions", sum: true },
    // "hội thoại 6 câu, 4 câu hỏi": 6 câu là độ dài lời băng (`SCRIPT_LENGTH`), không phải số câu hỏi.
    LISTENING: { unit: /câu hỏi|cau hoi|câu|cau|questions?/, scriptLength: true, max: 10, list: "questions", name: "questions", sum: true },
    CODE_TEXT: { unit: /bộ test|bo test|tests?/, max: 20, list: "tests", name: "tests" },
};
// Job dựng khoá của moov-app (StudioJobProcessor.instructions) nối sau lời giáo viên "The source is one excerpt (part i of N)…" và
// "These activities already exist in this set, …: <tên các bài đã soạn>". Số trong tên bài ("Khung 10 ô", "Ghép 5 cặp") không phải số lượng
// giáo viên dặn (job Stage 1 24/12: bài điền sau bài "khung 10 ô" bị đòi 10 chỗ trống), "Luyện dấu hỏi" của bài khác không biến bài này thành bài luyện dấu
// → mọi luật đọc lời giáo viên bằng code (đếm, dấu thanh, âm đầu, bài về dấu, từ láy) chỉ đọc phần giáo viên gõ; model vẫn nhận đủ.
// shortcut: dò đúng câu tiếng Anh moov-app ghép, moov-app đổi câu thì sửa ở đây; bỏ khi BE gửi tên bài đã soạn ở trường riêng.
const JOB_NOTE = /\s*(?:The source is one excerpt \(part \d+ of \d+\)|These activities already exist in this set)[\s\S]*$/u;
/** Tên trùng bài đã có trong bài học (khoá Explorer 28/12: 10/36 Unit, dù lời job dặn đặt tên khác) → "Past Ability (2)". */
export function distinctTitle(title: string, instructions: string | null | undefined): string {
    const list = /These activities already exist in this set[^:]*:([\s\S]*)$/u.exec(instructions ?? "")?.[1]?.replace(/\.\s*$/, "");
    const used = new Set((list ?? "").split(/;\s/).map((t) => choiceKey(t.trim())));
    if (!used.has(choiceKey(title))) return title;
    const base = title.replace(/ \(\d+\)$/, "").slice(0, 190);
    let n = 2;
    while (used.has(choiceKey(`${base} (${n})`))) n++;
    return `${base} (${n})`;
}
export const teacherInstructions = (s: string | null | undefined) => (s ?? "").normalize("NFC").replace(JOB_NOTE, "");

// Bài nghe: "hội thoại 6 câu", "lời băng khoảng 8 câu", "6 câu thoại" nói độ dài lời băng.
const SCRIPT_LENGTH = {
    before: /(?:thoại|thoai|dialogue|conversation|script|lời băng|loi bang)\s*(?:gồm|gom|có|co|dài|dai|khoảng|khoang|~)?\s*$/iu,
    after: /^\s*(?:lời\s*)?(?:thoại|thoai)(?![\p{L}])/iu,
};

// Bài đọc: "bài đọc 3 câu ngắn, 2 câu hỏi" có 3 câu là độ dài bài (prod 27/12 ra 5 câu hỏi); "bài đọc 5 câu trắc nghiệm" thì vẫn là câu hỏi.
const PASSAGE_LENGTH = {
    before: /(?<!\p{L})(?:bài đọc|bai doc|bài nghe|bai nghe|bài văn|bai van|đoạn|doan|văn bản|van ban|truyện|truyen|passage|text)(?: (?:văn|van|đọc|doc|trích|trich))?\s*(?:ngắn |ngan )?(?:gồm|gom|có|co|dài|dai|khoảng|khoang|~|of)?\s*$/iu,
    after: /^\s*(?:ngắn|ngan|văn|van)(?!\p{L})/iu,
};
// Số từ của bài đọc: cả vế phải khớp như các mẫu ở `requestClauses` ("mỗi đoạn 50 từ", "học 20 từ mới", "bài viết 100 từ" thì không).
const PASSAGE_WORDS = /^(?:(?:hay|nho|viet|soan|tao|cho|em|mot|1 (?:bai|doan|van)|bai|doc|hieu|doan|van|ban|truyen|tieng (?:anh|viet)|ngan|dai|co|gom|do|la|phai|khoang|tam|chung|tu|write|make|create|a|an|the|short|long|reading|passage|text|story|paragraph|of|with|about|around|between|length|please) )*(?:(it nhat|toi thieu|(?:khong|ko|k) duoi|tren|hon|at least|minimum|more than|over)|(toi da|(?:khong|ko|k) qua|duoi|at most|up to|no more than|max|maximum|under) )? ?(?:khoang )?(\d{2,4})(?: ?(?:-|–|den|toi|to|and) ?(\d{2,4}))?(?: ?(?:tu|chu|words?)|-word)(?:( tro len| or more)|( tro xuong| or less)|(?: (?:reading|short|passage|text|story|paragraph|long|nhe|thoi|cho bai doc|in length))*)(?: (?:va |voi |co |gom |kem |and |with )?\d+ (?:cau|questions?)(?: .*)?|( (?:ve|about|on|trinh do|level|cho (?:lop|hoc sinh|hs|be)) .*))?$/u;
const PASSAGE_NOUN = /(?<!\p{L})(?:bai doc|bai van|doan|van ban|truyen|passage|text|story|reading|paragraph)(?!\p{L})/u;
// Vế nói con số thuộc về phần khác đã bị cắt rời ("từ vựng: 50 từ", "giải thích ngắn gọn, không quá 50 từ"): chỉ nhận vế có ghi rõ là bài đọc. Bài học sinh phải viết thì không bao giờ (review 28/12).
const OTHER_LENGTH = /(?<!\p{L})(?:tom tat|summary|summari[sz]e|tu vung|tu moi|giai thich|tra loi|dap an|moi|tung|cau|vocabulary|explanations?|answers?|each|per)(?!\p{L})/u;
const LEARNER_WRITES = /(?<!\p{L})(?:cau (?:hoi )?cuoi|viet lai|sau (?:do|khi)|hoc sinh viet|hs viet|last question|rewrite)(?!\p{L})/u;
/** Khoảng số từ giáo viên dặn cho bài đọc AI tự viết. Có tài liệu thì bài đọc chép từ tài liệu; tiếng không cách giữa các từ thì không đếm được: không xét. */
export function passageWords(input: Pick<ActivityGenerateRequestT, "requested_type" | "instructions" | "source" | "content_language">): { min: number; max: number; aim: number } | null {
    if (input.requested_type !== "PASSAGE" || input.source?.text?.trim() || /^(?:zh|ja|th|lo|km|my)(?![a-z])/i.test(input.content_language) || /\d[.,]\d{3}(?!\d)/.test(input.instructions ?? "")) return null;
    const clauses = requestClauses((input.instructions ?? "").replace(/(\d)\s*[-–]\s*(?=\d)/g, "$1-").replace(/~\s*(?=\d)/g, "khoảng "));
    const found = clauses.map((x) => PASSAGE_WORDS.exec(x)).filter((x) => x !== null);
    const m = found[0];
    // Hai độ dài ("đoạn 1: 100 từ, đoạn 2: 150 từ") thì không biết cả bài bao nhiêu.
    if (!m || found.length > 1 || clauses.some((x) => LEARNER_WRITES.test(x))) return null;
    const named = PASSAGE_NOUN.test(m[0]);
    if (!named && clauses.some((x) => x !== m[0] && OTHER_LENGTH.test(x.replace(/^\d+ cau(?: hoi)?(?!\p{L}).*$/u, "")))) return null;
    // Vế trống chủ ("lời giải: 50 từ", "gợi ý: 30 từ") thuộc về vế ngay trước: chỉ nhận khi vế đó là bài đọc, "độ dài" hay số câu hỏi.
    const prev = clauses[clauses.indexOf(m[0]) - 1];
    if (!named && prev && !PASSAGE_NOUN.test(prev) && !/^(?:do dai|length|\d+ (?:cau|questions?)(?: .*)?)$/u.test(prev)) return null;
    // "bài đọc ngắn, 5 câu hỏi, viết đoạn văn 50 từ": đã có bài đọc thì đoạn văn là phần học sinh viết.
    if (/^(?:(?:hay|nho|em) )*(?:viet|write) /u.test(m[0]) && clauses.some((x) => x !== m[0] && /(?<!\p{L})(?:bai doc|reading|passage)(?!\p{L})/u.test(x))) return null;
    const n = Number(m[3]), to = Number(m[4] ?? 0);
    // "bài đọc có 30 từ về động vật" là từ vựng.
    if (Math.max(n, to) > 1000 || n < 30 || (to && to < n) || (m[7] && (!named || n < 80))) return null;
    if (to) return { min: n, max: to, aim: Math.round((n + to) / 2) };
    if (m[1] || m[5]) return { min: n, max: Math.round(n * 1.4), aim: Math.round(n * 1.15) };
    if (m[2] || m[6]) return { min: Math.round(n * 0.6), max: n, aim: Math.round(n * 0.85) };
    return { min: Math.round(n * 0.85), max: Math.round(n * 1.15), aim: n };
}
const passageLength = (c: C) => (c.blocks as { markdown: string }[]).map((b) => b.markdown).join(" ").split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
/** Lỗi duy nhất của lượt đó là độ dài bài đọc (`passageLengthProblem` đứng cuối cùng). */
const onlyLength = (message: string) => /^the passage has \d+ words/.test(message);
/** Bài đọc lệch số từ giáo viên dặn → lỗi mềm. Đứng ngoài `contentProblem`: bước bỏ câu tranh cãi gọi lại hàm đó và sai là 422, lệch vài từ thì không đáng (đo 28/12: 1/18 lượt). */
function passageLengthProblem(input: ActivityGenerateRequestT, c: C): { soft: boolean; message: string } | null {
    const size = passageWords(input);
    if (!size) return null;
    const wrote = passageLength(c);
    if (wrote >= size.min && wrote <= size.max) return null;
    return { soft: true, message: `the passage has ${wrote} words but the teacher asked for ${size.min} to ${size.max}; ${wrote < size.min ? `add about ${size.aim - wrote} words of new detail to the passage` : `cut about ${wrote - size.aim} words from the passage`} and keep every question answerable from it` };
}
// "bài đọc 5 câu" chỉ là độ dài khi hết vế ở đó: "bài đọc 4 câu dễ, 2 câu khó" là 6 câu hỏi.
const LENGTH_ENDS = /^\s*(?:(?:ngắn|ngan|văn|van|dài|dai|đơn giản|don gian)\s*)?(?:$|[.,;:(\n]|(?:và|va|gồm|gom)(?!\p{L}))/iu;
const TRUE_FALSE = /^(?:(?:bai|bai doc|bai nghe|dang|kieu|chi|toan|use|su dung|gom|co|ra|cho|viet|soan|tao|tra loi|chon|xac dinh|danh dau|only|all|make|write|\d+|cau|hoi|menh de|nhan dinh|questions?|statements?) )*(?:true ?(?:or |and |[/-] ?)?false|t ?\/ ?f|dung ?(?:hay |hoac |va |[/-] ?)?sai)(?: (?:questions?|statements?|thoi|only))*$/u;
/** Giáo viên dặn dạng đúng/sai mà không nhắc "không có thông tin": không ép có câu NOT_GIVEN (27/12: bài nghe "3 câu hỏi true false" phải soạn lại, 1/3 lượt thành 422). */
export const trueFalseOnly = (instructions: string | null | undefined): boolean => {
    const asked = requestClauses(instructions);
    return asked.some((x) => TRUE_FALSE.test(x)) && !asked.some((x) => /(?<!\p{L})(?:khong|ko|k|chua|thieu|not?|n[gi]?|doesn'?t|unknown|cannot|can'?t|ielts)(?!\p{L})/u.test(x));
};
// Dặn lấy câu có sẵn trong tài liệu: "chọn 4 câu trong bài", "lấy nguyên câu".
const SOURCE_SENTENCES = /^(?:(?:hay|please|luyen|cho|hoc sinh|hs|cac em|em|be) )*(?:(?:(?:chon|lay|trich|chep|use|doc)(?: (?:to|lai|ra|dung|nguyen|van|cac|nhung|\d+|vai|may|mot so)){0,4} cau(?: (?:van|mau|co|san|ngan|hay)){0,3}|(?:giu |chep |lay |doc |use )?nguyen (?:cau|van)) (?:o )?(?:trong|tu|cua) (?:bai(?: doc| hoc| hoi thoai)?|truyen|cau chuyen|doan(?: van)?|sach|tai lieu|van ban|hoi thoai)|(?:giu |chep |lay |doc |use )?nguyen (?:cau|van)|(?:choose|pick|select|use|take|copy|read)(?: (?:the|\d+|some|a few|exact|short)){0,3} sentences? (?:from|in|of) (?:the |this )?(?:text|passage|story|book|dialogue|conversation|source|document))(?: (?:cho|de) (?:(?:hoc sinh|hs|cac em|em|be|tre) )?(?:(?:luyen|tap) )?doc(?: to| theo)?| to read(?: aloud)?)?$/u;
const REWORDED = /(?<!\p{L})(?:viet lai|rut gon|sua|don gian hoa|rewrite|simplif\p{L}+|shorten|paraphrase)(?!\p{L})/u;
/** Bài đọc to phải chép đúng câu trong tài liệu: trả tài liệu, không thì null (27/12: model viết lại câu 7/18 lượt). */
function sentenceSource(input: Pick<ActivityGenerateRequestT, "requested_type" | "instructions" | "source">): string | null {
    if (input.requested_type !== "SPEAKING") return null;
    const asked = requestClauses(input.instructions);
    return asked.some((x) => SOURCE_SENTENCES.test(x)) && !asked.some((x) => REWORDED.test(x)) ? scrubSource(input.source?.text)?.trim() || null : null;
}
const CORRECT = /^(?:(?:tao|phai|trong do|\d (?:lua chon|dap an|options?)|cau hoi|moi cau|cau|trac nghiem|co|chi|can|gom|voi|exactly|only|with|has|have) )*(?:(?:co dung )?(\d) (?:dap an|lua chon|phuong an|cau tra loi) dung|chon ([12]) (?:dap an|phuong an)(?: dung)?|(?:choose|pick|select) ([12]) (?:correct )?answers?|(\d) (?:correct|right) (?:answers?|options?))(?: (?:thoi|trong (?:so )?\d+ (?:dap an|lua chon|phuong an)|out of \d+(?: options?)?|nhe|duy nhat))?$/u;
const CORRECT_SPAN = /(?<!\d)\d (?:đáp án|dap an|lựa chọn|lua chon|phương án|phuong an|câu trả lời|cau tra loi) (?:đúng|dung)(?!\p{L})|(?<!\p{L})(?:chọn|chon|choose|pick|select) \d (?:correct )?(?:đáp án|dap an|phương án|phuong an|answers?)(?!\p{L})|(?<!\d)\d (?:correct|right) (?:answers?|options?)(?!\p{L})/iu;
/** Số đáp án đúng giáo viên dặn cho câu trắc nghiệm: "2 đáp án đúng", "chọn 2 đáp án", "2 correct answers". "Chọn 4 đáp án" thường là 4 lựa chọn nên không tính. */
export function correctCount(instructions: string | null | undefined): number | null {
    const m = requestClauses(instructions).map((x) => CORRECT.exec(x)).find(Boolean);
    return m ? Number(m[1] ?? m[2] ?? m[3] ?? m[4]) || null : null;
}
export function requestedCount(type: SupportedType, instructions: string | null | undefined): number | null {
    const spec = COUNT[type];
    if (!spec) return null;
    // "2 đáp án đúng" là số đáp án đúng (`correctCount`), không phải số lựa chọn.
    const text = type === "MCQ" && correctCount(instructions) !== null ? teacherInstructions(instructions).replace(CORRECT_SPAN, " ") : teacherInstructions(instructions);
    const before = (m: RegExpExecArray) => text.slice(0, m.index);
    const after = (m: RegExpExecArray) => text.slice(m.index + m[0].length);
    const isLength = (m: RegExpExecArray, length: { before: RegExp; after: RegExp }) => /^(?:câu|cau)$/iu.test(m[2]!) && (length.before.test(before(m)) || length.after.test(after(m)));
    let found = [...text.matchAll(new RegExp(`(\\d+)\\s*(${spec.unit.source})(?![\\p{L}])`, "giu"))]
        .filter((m) => !(spec.scriptLength && isLength(m, SCRIPT_LENGTH)));
    // "10 câu trắc nghiệm, trong đó 3 câu khó": số đầu đã là tổng.
    if (spec.sum && found.length > 1 && /^[^.;:\d]{0,30}(?<!\p{L})(?:trong đó|trong do|gồm|gom)(?:\s+(?:có|co))?\s*\d/iu.test(after(found[0]!)) && found.slice(1).reduce((n, m) => n + Number(m[1]), 0) <= Number(found[0]![1])) found = [found[0]!];
    if (type === "PASSAGE" || type === "LISTENING") {
        const questions = found.filter((m) => !(LENGTH_ENDS.test(after(m)) && isLength(m, PASSAGE_LENGTH)));
        if (questions.length) found = questions;
    }
    const numbers = found.map((m) => Number(m[1]));
    if (!numbers.length) return null;
    const sum = numbers.reduce((a, b) => a + b, 0);
    // "10 câu: 5 câu trắc nghiệm, 5 câu điền": số đầu đã là tổng.
    const total = spec.sum && !(numbers.length > 2 && numbers[0] === sum - numbers[0]! && /^\s*(?:[:,(]|gồm|gom|bao gồm|bao gom|là|$)/iu.test(after(found[0]!))) ? sum : numbers[0]!;
    return Math.min(total, spec.max);
}

/**
 * Luật ngôn ngữ và nguồn mà model hay bỏ qua với tài liệu thật (test 27 file 2026-11-30, tài liệu tiếng Anh, giáo viên Việt):
 * 54% title và 40% explanation viết tiếng Anh, 12% bài viết phần học sinh đọc bằng tiếng Việt, đáp án điền từ lấy ngoài tài liệu.
 */
/** Số dòng trong đề MCQ dạng "A) <chữ của một lựa chọn>" / "1. …": đề đang chép lại danh sách lựa chọn. */
export function listedOptions(c: C): number {
    const norm = (s: string) => s.normalize("NFC").replace(/\*\*/gu, "").trim().replace(/[.。]$/u, "").toLowerCase();
    const options = new Set((c.options as { text: string }[]).map((o) => norm(o.text)));
    const prompt = ((c.prompt ?? []) as { markdown?: string }[]).map((b) => b.markdown ?? "").join("\n");
    return [...prompt.matchAll(/^\s*(?:[-*]\s*)?(?:\(?[A-Ha-h]\)|[A-Ha-h][.:]|\(?[1-8]\)|[1-8][.:])\s+(.+?)\s*$/gmu)].filter((m) => options.has(norm(m[1]!))).length;
}

const ORDER_DIRECTION = /smallest|largest|biggest|greatest|least|lowest|highest|shortest|longest|lightest|heaviest|fewest|earliest|latest|oldest|newest|ascending|descending|increasing|decreasing|chronolog|(?:small|big|short|long|light|heavy|low|high|few|early|old)\w* to |(?:bé|nhỏ|lớn|to|ngắn|dài|nhẹ|nặng|thấp|cao|ít|nhiều|sớm|muộn|xưa)\s+(?:đến|tới|nhất)|(?:tăng|giảm|lớn|bé|nhỏ) dần|thời gian|\d+\s*(?:đến|tới|to)\s*\d+/iu;
export function contentProblem(input: ActivityGenerateRequestT, type: SupportedType, title: string, c: C): { message: string; soft: boolean } | null {
    // Sai ngôn ngữ = "mềm": thử lại 1 lần, vẫn sai thì vẫn trả bài (chặn cứng làm 45/120 lượt test thật thành 422).
    const soft = (message: string) => ({ message, soft: true });
    // Sửa đề trước mọi lỗi khác: bài nào có lỗi mềm cũng có thể thành bài dự phòng.
    const form = type === "NUMERIC" ? fitNumericBox(c, input.content_language) : null;
    if (type === "NUMERIC" && oddMinutes((c.prompt as { markdown: string }[])[0]!.markdown, c.answer as number) && !/phút|minute/iu.test(String(c.unit ?? ""))) {
        return { soft: false, message: `the time asked for is not a whole hour, and the answer box takes only one number. Keep the same story but give the hour and ask only for the minutes, with ${input.content_language === "vi" ? 'unit "phút", for example "Bây giờ là 8 giờ bao nhiêu phút?" (answer 30)' : 'unit "minutes", for example "It is 8 o\'clock and how many minutes?" (answer 30)'}; never ask "${input.content_language === "vi" ? "mấy giờ" : "what time"}" and never invent a way to type a time as one number` };
    }
    if (type === "NUMERIC") {
        // Đo 27/12: "kết thúc lúc 8 giờ bao nhiêu phút?" lưu 135; "kim phút chỉ số mấy?" lưu 30.
        const question = (c.prompt as { markdown: string }[])[0]!.markdown.replace(/[*$]/g, "");
        if ((c.answer as number) > 59 && /\d giờ (?:bao nhiêu|mấy) phút|o['’]clock and how many minutes/iu.test(question)) return { soft: false, message: "the minutes of a clock time must be 0 to 59: put the right hour in the question and work out the answer again" };
        // "Phim dài 45 phút và kết thúc lúc 10 giờ bao nhiêu phút?": không cho giờ nào để tính (đo 27/12: 2/16).
        if (/lúc \d+ giờ (?:bao nhiêu|mấy) phút/iu.test(question) && (question.match(/(?:\d+|(?<!\p{L})(?:một|hai|ba|bốn|năm|sáu|bảy|tám|chín|mười)) ?(?:giờ|h(?!\p{L}))|\d:\d\d/giu) ?? []).length === 1 && !/kim|đồng hồ|trưa|nửa đêm/iu.test(question)) return { soft: false, message: "the question gives no clock time to start from, so it cannot be solved: state the start time (or the end time) fully, and ask for the minutes of the other one" };
        if ((c.answer as number) > 12 && !/tổng|cộng|\bsum\b/iu.test(question) && /kim (?:phút|dài|giờ|ngắn) (?:đang )?(?:chỉ|ở)(?: đúng| vào)* số (?:mấy|nào)|which number (?:does|is) the (?:minute|hour|long|short) hand/iu.test(question)) return { soft: false, message: "a clock hand points to a number from 1 to 12, and the answer is not one: ask for that number, or ask for the minutes without mentioning where the hand points" };
    }
    // moov-app nhận lời giải tới 1.000 ký tự. Bài tính lớp 12 hay viết dài hơn: làm lại, vẫn dài thì trả bài không có lời giải thay vì 422.
    // Lời giải tự sửa lời mình cũng vậy (prod 27/12: "Wait, let me re-calculate… My previous calculation was wrong" hiện cho học sinh).
    const long = typeof c.explanation === "string" && c.explanation.length > 1000;
    // Model tự nhận đề của nó sai rồi viết đề khác vào lời giải ("12/18 … tối giản là 3/4", "Sửa lại đề bài chuẩn xác:", đo 27/12): sai ở đề, bỏ lời giải không đủ.
    // Môn ngôn ngữ, lập trình có bài "sửa lại câu hỏi", "sửa lỗi trong bài": không xét.
    const admits = typeof c.explanation === "string" && mathsText(input.subject) ? unquoted(c.explanation).match(ADMITS_WRONG)?.[0] : undefined;
    if (admits) return { soft: false, message: `the explanation says the exercise itself is wrong (found "${admits.trim()}"): write a new exercise whose text, numbers and answers agree, and an explanation that only solves it` };
    const aloud = typeof c.explanation === "string" ? c.explanation.match(THINKING_ALOUD)?.[0] : undefined;
    if (long || aloud) c.explanation = null;
    // Đáp số sai là lỗi cứng: kiểm trước mọi lỗi mềm, kẻo lượt cuối vướng lỗi mềm báo trước thì bài sai đáp án vẫn được trả.
    const wrong = type === "MCQ" ? wrongMcqAnswer(c, input.content_language === "vi") : null;
    if (wrong && !wrong.soft) return wrong;
    // Bài bé không làm được nặng hơn lỗi chữ: kiểm trước các lỗi mềm khác (mỗi lượt chỉ báo một lỗi, chỉ làm lại một lần).
    if (type === "BLOCK_JR") {
        const off = JR_OFF_FEATURE.exec([title, String(c.explanation ?? ""), ...learnerTexts(type, c)].join("\n").normalize("NFC"));
        if (off) return soft(`this app cannot record sound or use the camera ("${off[0]}"): rewrite the title, the task and the explanation: use a sound the character already has (the play sound block) instead of a recording, a ready-made character instead of a photo, and never mention recording, the microphone or the camera`);
    }
    // Qwen thỉnh thoảng chen chữ Trung/Nhật/Hàn vào bài không phải ngôn ngữ đó → chặn trước luật title tiếng Việt.
    if (!isCjkLanguage(input.content_language) && (CJK.test(title) || (typeof c.explanation === "string" && CJK.test(c.explanation)))) {
        // Lượt cuối vẫn lẫn thì trả bài không có lời giải (đo 27/12: "vị trí紧邻 Biển Đông").
        if (typeof c.explanation === "string" && CJK.test(c.explanation)) c.explanation = null;
        return soft(`write the title and explanation only in ${languageName(input.content_language)}, without Chinese, Japanese or Korean characters`);
    }
    if (!isCjkLanguage(input.content_language) && learnerTexts(type, c).some((t) => CJK.test(t))) {
        return soft(`write what the learner reads only in ${languageName(input.content_language)}, without Chinese, Japanese or Korean characters`);
    }
    if (input.content_language === "vi") {
        if (!VI_MARKS.test(title)) return soft('write "title" in Vietnamese (content_language "vi"), even when the source is in another language');
        if (typeof c.explanation === "string" && !VI_MARKS.test(c.explanation)) return soft('write "explanation" in Vietnamese (content_language "vi"), quoting content-language words when needed');
    }
    // "...ê (nơi ở)" đáp án "q" (đo 27/12: 2/30): ghép lại thành "qê".
    if (type === "MCQ") {
        const options = c.options as { text: string; correct: boolean }[];
        const rest = gapRest(input, (c.prompt as { markdown?: string }[]).map((b) => b.markdown ?? "").join("\n"), options);
        const word = rest && options.find((o) => o.correct)!.text.trim().toLowerCase() + rest;
        if (word && (breaksRule(word) || word === "qu")) return soft(`the correct option put into the gap gives "${word}", which is not a Vietnamese word: write everything that follows the letter right after the gap ("...uê" for "quê") and check which letter is correct`);
    }
    // Chỉ xét phần dạy kiến thức: lựa chọn sai của trắc nghiệm có thể cố ý nêu luật ngược.
    const taught = type === "CONTENT" ? (c.blocks as { markdown?: string }[]).map((b) => b.markdown ?? "") : type === "FLASHCARD" ? (c.cards as { back?: string; example?: string | null }[]).flatMap((x) => [x.back ?? "", x.example ?? ""]) : [];
    const misrule = ruleLesson(input) ? taught.map(wrongSpellingRule).find(Boolean) : null;
    if (misrule) return soft(`the spelling rule "${misrule}" is wrong: k is written before i, y, e, ê; gh and ngh before i, e, ê; c, g and ng before every other vowel`);
    // IELTS Task 2 nêu hai phe mà câu hỏi không phải "discuss both views": người học không biết bàn hai phe hay chỉ nêu ý mình (người thật xem 24/12; server chọn kiểu câu hỏi + luật prompt vẫn lọt).
    if (type === "WRITING" && input.writing_guide?.task_type === "IELTS_TASK_2") {
        const task = learnerTexts(type, c).join("\n");
        const asked = askedIeltsQuestion(input);
        if (asked && !asked[2].test(task)) return soft(`the teacher asked for the question type "${asked[1]}", your task asks something else; write the statement and the question for that type`);
        if (TWO_VIEWS.test(task) && !BOTH_VIEWS.test(task)) return soft('the question does not ask the learner to discuss both views, so the statement must not give two opposing views ("while others think ..."): give only the one view, trend or problem that the question is about');
    }
    // Giáo viên dặn "mo bai than bai ket bai" mà đề ra "một đoạn văn 5-7 câu" (prod 27/12, 3/4 lượt gõ không dấu).
    if (type === "WRITING" && input.content_language === "vi" && THREE_PARTS.test(teacherInstructions(input.instructions)) && !/kết (?:bài|luận)|phần kết/i.test(learnerTexts(type, c).join("\n").normalize("NFC"))) {
        return soft('the teacher asks for a whole essay: ask for "một bài văn" (not "đoạn văn") and list its three parts: Mở bài, Thân bài, Kết bài');
    }
    // Eval 12/12: lời giải bài Bé ghi 'onclick', 'say' — trẻ không đọc được tên khối thô.
    if (type === "BLOCK_STAGE" || type === "BLOCK_JR") {
        const r = c.rubric as { requiredOpcodes: string[]; requiredEvents?: string[] };
        const raw = rawBlockName([String(c.explanation ?? ""), ...learnerTexts(type, c)], [...r.requiredOpcodes, ...(r.requiredEvents ?? [])]);
        if (raw) return soft(`do not write the block id "${raw}" in the task or the explanation; call each block by the words printed on it (for example "move 10 steps", "when green flag clicked", "nói"/"say")`);
    }
    // Test thật: "3 cho trong" có lúc ra 1–2 ô, "15 chỗ trống" ra 8–10 ô.
    const asked = requestedCount(type, input.instructions);
    const spec = COUNT[type];
    const got = spec ? (repairedPairs.get(c)?.before ?? writtenItems.get(c) ?? (c[spec.list] as unknown[]).length) : 0;
    if (spec && asked && got !== asked) return soft(`the teacher asked for ${asked} ${spec.name}, you wrote ${got}${type === "MCQ" ? " different ones" : ""}; write exactly ${asked}`);
    const correct = type === "MCQ" ? correctCount(input.instructions) : null;
    const marked = correct ? (c.options as { correct: boolean }[]).filter((o) => o.correct).length : 0;
    // "4 lựa chọn, 4 đáp án đúng": không còn chỗ cho lựa chọn sai, không ép.
    if (correct && correct < (asked ?? 8) && marked !== correct) return soft(`the teacher asked for ${correct} correct options, you marked ${marked}; write a question with exactly ${correct} correct options and at least one wrong option${correct > 1 ? ', and set "multiple" to true' : ""}`);
    // "I wake up at 8:00. | I take a shower. | I brush my teeth.": chỉ mục đầu có giờ thì các việc sau vẫn đổi chỗ được (đo 28/12: 6/20 bài về một ngày). Lịch sử thì giờ phải thật nên bỏ qua.
    if (type === "ORDER" && !/lich su|history/.test(plain(input.subject ?? ""))) {
        const items = (c.items as { text: string }[]).map((x) => x.text);
        const timed = items.filter((t) => CLOCK.test(t)).length;
        if (timed && timed < items.length && items.every((t) => t.trim().split(/\s+/).length > 2) && items.filter((t) => SEQUENCED.test(t)).length < items.length / 2) return soft("only some items have a clock time. If the items are what somebody does in a day, write a clock time in every item, each later than the one before; otherwise keep the items as they are and add no times");
    }
    if (type === "ORDER") {
        const target = orderTarget(input.topic ?? "");
        const items = (c.items as { text: string }[]).map((x) => x.text);
        if (target && orderWords(items.join(" ")) !== orderWords(target)) return soft(`the topic asks to put the words of the sentence "${target}" in order: the items must be exactly the words of that sentence (one word per item, or short chunks), in its order, and nothing else; do not write a different sentence or steps`);
    }
    if (type === "ORDER" && (c.items as unknown[]).length < 3 && asked === null) return soft("an ORDER activity needs at least 3 items forming a real sequence (steps, events in time, stages of a process, words of a sentence); write 3 or more");
    // Bộ TFNG kiểu IELTS luôn có đủ 3 đáp án; model gần như không bao giờ tự viết câu NOT_GIVEN dù giáo viên gõ "khong co thong tin" (test file thật 2026-12-01).
    // Máy chấm phát âm đọc "1969" không chắc ra "nineteen sixty-nine": số phải viết bằng chữ (eval 2026-12-01 lọt 1/3 lần chỉ nhờ prompt).
    if (type === "SPEAKING" && (c.sentences as { text: string }[]).some((x) => /\d/.test(x.text))) {
        return soft("write every number in the sentences as words (for example \"nineteen sixty-nine\", not \"1969\")");
    }
    const copyFrom = sentenceSource(input);
    if (copyFrom) {
        const bare = (t: string) => ` ${t.normalize("NFC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
        // Câu gốc có số ("Tom has 2 cats.") thì bản viết số bằng chữ vẫn là chép đúng: so phần còn lại khi bỏ hết số ở cả hai bên.
        const wordsOnly = (t: string) => ` ${bare(t).split(" ").filter((w) => w && !/\d/.test(w) && !SPOKEN_NUMBER.has(w)).join(" ")} `;
        const source = bare(copyFrom), numbered = /\d/.test(copyFrom), rest = wordsOnly(copyFrom);
        const spelled = (t: string) => numbered && (!/^(?:en|vi)(?![a-z])/i.test(input.content_language) || !wordsOnly(t).trim() || rest.includes(wordsOnly(t)));
        const own = (c.sentences as { text: string }[]).filter((x) => !source.includes(bare(x.text)) && !spelled(x.text));
        if (own.length) return soft(`the teacher wants sentences that are already in source_text; these are not in it: ${own.map((x) => `"${x.text}"`).join(", ")}. Copy sentences of source_text word for word instead`);
    }
    const tfng = type === "PASSAGE" || type === "LISTENING" ? (c.questions as { kind: string; answer: string | null }[]).filter((q) => q.kind === "TFNG").map((q) => q.answer) : [];
    if (trueFalseOnly(input.instructions)) {
        if (tfng.length >= 3 && new Set(tfng).size < 2) return soft(`all ${tfng.length} statements have the answer ${tfng[0]}; rewrite one or two so the learner meets both TRUE and FALSE`);
    } else if (tfng.length >= 3 && new Set(tfng).size < 3) {
        return soft(`with ${tfng.length} TFNG questions use each of TRUE, FALSE and NOT_GIVEN at least once (you used ${[...new Set(tfng)].join(", ")}); rewrite one or two statements so their answer is the missing one, NOT_GIVEN meaning the ${type === "LISTENING" ? "script" : "passage"} does not say whether it is true`);
    }
    if (input.content_language !== "vi") {
        if (viShare([title, ...(typeof c.explanation === "string" ? [c.explanation] : [])]) > 0.3) {
            return soft(`write the title and explanation in ${languageName(input.content_language)}, not in Vietnamese; translate the Vietnamese source`);
        }
        // Vế phải, mặt sau thẻ cũng theo content_language (user chốt 18/12: "Apple" → "Quả táo" ở khoá tiếng Anh là sai).
        const meanings = type === "MATCH" ? (c.pairs as { right: string }[]).map((p) => p.right) : type === "FLASHCARD" ? (c.cards as { back: string; example?: string | null }[]).flatMap((x) => [x.back, x.example ?? ""]) : [];
        if (viShare([...learnerTexts(type, c), ...meanings]) > 0.3) {
            return soft(`write what the learner reads and answers in ${languageName(input.content_language)}, not in Vietnamese; translate the Vietnamese source`);
        }
    }
    // Web prod 09/12: "Chính tả: phân biệt dấu hỏi, dấu ngã" ra ô "chợ", "dọn", "ăn" — không ô nào luyện đúng dấu đang học.
    const tones = type === "FILL_BLANK" && input.content_language === "vi" ? practisedTones(input) : [];
    if (tones.length) {
        const problem = fitToneLesson(c as { text: string; blanks: { answers: string[] }[]; explanation?: unknown }, tones, input.content_language);
        if (problem) return { message: problem, soft: false };
    }
    // Live 18/12: đề tự liệt kê "A) Apple\nB) Banana…" trong khi app hiện lựa chọn thành nút bên dưới và xáo thứ tự → chữ cái trong đề lệch nút.
    if (type === "MCQ" && listedOptions(c) >= 2) return soft("do not list the options (A) ..., B) ...) in the question: the app shows them as buttons below the question, in a shuffled order");
    // Demo 07/12: "4 + 4 + 4 viết thành phép nhân nào?" có cả 3 × 4 (đúng) và 4 × 3 (sai) — học sinh chọn cái nào cũng cãi được.
    if (type === "MCQ") {
        const vi = input.content_language === "vi";
        const options = (c.options as { text: string; correct: boolean }[]).map((o) => ({ ...o, value: mathValue(o.text, vi) }));
        const right = options.filter((o) => o.correct && o.value !== null).map((o) => o.value as number);
        const twin = options.find((o) => !o.correct && o.value !== null && right.some((v) => Math.abs(v - (o.value as number)) < 1e-9));
        if (twin) {
            // Làm lại vẫn trùng (web prod 08/12: 2/5 câu) thì lượt cuối đổi số cuối của lựa chọn trùng (4 × 3 → 4 × 4) để giữ đủ số lựa chọn;
            // đổi không được mới bỏ. Không trả bài có 2 đáp án cùng đúng.
            const taken = options.flatMap((o) => (o.value === null ? [] : [o.value]));
            // Số mới không lấy số có trong đáp án đúng: câu hỏi về dạng ("thừa số thứ hai là 3") thì 3 × 2 → 3 × 3 thành đúng nốt.
            const avoid = options.filter((o) => o.correct).flatMap((o) => (o.text.match(/\d+/g) ?? []).map(Number));
            const fixed = options.flatMap((o) => {
                if (o.correct || o.value === null || !right.some((v) => Math.abs(v - (o.value as number)) < 1e-9)) return [o];
                const next = shiftLastNumber(o.text, taken, avoid);
                if (!next) return [];
                taken.push(next.value);
                return [{ ...o, text: next.text }];
            });
            const message = `the wrong option "${twin.text}" has the same value as a correct option, so a learner could argue it is also right (like 3 × 4 and 4 × 3); give every wrong option a different value`;
            if (fixed.length < 2) return { message, soft: false };
            c.options = fixed.map((o, i) => ({ id: "abcdefgh"[i], text: o.text, correct: o.correct }));
            // Dừng sớm ở đây thì bước kiểm thứ tự phép nhân bên dưới không chạy: sửa luôn cho bài lượt cuối.
            if (vi) fixMulOrder(type, c, input.source?.text);
            return soft(message);
        }
    }
    const latexBlank = type !== "FILL_BLANK" ? undefined : blankInMath(String(c.text))[0]
        ?? (!mathsText(input.subject) ? undefined : displayPlain(String(c.text)).split("\n").find((line) => /\{\{\d+\}\}/.test(line) && /\\(?:[a-zA-Z]{2,}|[()[\]])/.test(line))?.slice(0, 200));
    if (latexBlank !== undefined) return soft(`put every {{n}} outside $...$ math (found "$${latexBlank}$"): the app draws the blank separately, so write the expression around a blank as plain text, for example "2 × {{1}} = 6"`);
    const mulOrder = input.content_language === "vi" ? mulOrderProblem(type, c) : null;
    if (mulOrder) {
        // Lượt cuối trả bài này: sửa sẵn thứ tự cho đúng sách thay vì trả bài viết ngược.
        fixMulOrder(type, c, input.source?.text);
        return soft(mulOrder);
    }
    // Đề thi bốc ngẫu nhiên từ ngân hàng câu → câu không được nhắc tới câu/phần khác (BE 12/12 mục 7). PASSAGE gồm nhiều câu của cùng bài đọc nên được.
    if (input.lesson_kind === "EXAM" && type !== "PASSAGE" && type !== "LISTENING") {
        const ref = [...learnerTexts(type, c), ...(typeof c.explanation === "string" ? [c.explanation] : [])].map((t) => OTHER_QUESTION.exec(t.normalize("NFC"))?.[0]).find(Boolean);
        if (ref) return soft(`this is an exam question drawn at random, so it must stand alone: do not refer to another question or part (found "${ref}"); restate whatever it needs inside this question`);
    }
    if (type === "LISTENING") {
        // shortcut: ảnh ở một câu hỏi con tha câu nhắc hình ở mọi câu của bài; ghép theo từng câu nếu đo thấy câu không ảnh nhắc hình lọt.
        const problem = listeningProblem(c, hasPicture(c) || hasPartPicture(c));
        if (problem) return soft(problem);
    } else if (type !== "PASSAGE") {
        const texts = [title, ...(typeof c.explanation === "string" ? [c.explanation] : []), ...learnerTexts(type, c), ...(type === "CONTENT" ? (c.blocks as { markdown: string }[]).map((b) => b.markdown) : [])];
        // Bài nói về chính thứ đó (khóa Word "Tạo mục lục tự động", "Định dạng văn bản") thì "trong mục lục", "văn bản cho biết" là nội dung.
        const lesson = [input.topic, input.objective].filter(Boolean).join(" ").normalize("NFC").toLowerCase().replace(/\s+/g, " ");
        const aboutIt = (m: string) => [...m.toLowerCase().matchAll(REF_NOUN)].some((n) => lesson.includes(n[0].replace(/\s+/g, " ")));
        // Bài có dấu ảnh của chính nó (T7): "Based on the picture, …" trỏ vào hình học sinh thấy, không phải tài liệu.
        const pictured = texts.some((t) => /\[\s*(?:IMAGE|ẢNH)\s*:?\s*m\d+\s*\]/iu.test(t));
        const match = texts.flatMap((text) => [...text.normalize("NFC").matchAll(SOURCE_REF_ALL)].map((m) => m[0])).find((m) => !aboutIt(m) && !(pictured && /picture|image/i.test(m)));
        if (match) return soft(`do not point the learner to the uploaded document (found "${match}"): the learner never sees it or its lesson numbers, sections, pages, figures, table of contents, preface or appendix; state each fact directly`);
        // Mô tả màu/sắc/vị trí chỉ kiểm với khoá tiếng Việt (nguồn giáo trình Việt hay bị mất hình).
        // Bài lưới, sân khấu, app có màn hình riêng học sinh nhìn thấy: "ô bên trái", "nút màu đỏ" không phải hình bị mất của tài liệu.
        if (input.source?.text && input.content_language === "vi" && !["CODE_GRID", "APP_BUILDER", "BLOCK_STAGE", "BLOCK_JR"].includes(type)) {
            // Mô tả ảnh tài liệu gửi kèm (T7) cũng là nguồn: bài gắn ảnh được nói màu/vị trí có trong ảnh.
            const src = [input.source.text, ...mediaLabels(input.available_media, input.source.text).map((l) => l.description ?? "")].join(" ").normalize("NFC").toLowerCase().replace(/\s+/g, " ");
            const seen = texts.flatMap((text) => [...text.normalize("NFC").toLowerCase().matchAll(VISUAL)].map((m) => m[0].replace(/\s+/g, " ")));
            const visual = seen.find((v) => !src.includes(v));
            if (visual) return soft(`the pictures of the source were lost when it was read: do not write a colour, a place on the screen or a direction that its words do not state (found "${visual}"); name the thing instead, or leave that detail out`);
        }
    }
    // Đáp án điền từ phải chép từ tài liệu. Chỉ bắt khi phần lớn ô chữ đã khớp tài liệu: không ô nào khớp thường là tài liệu khác ngôn ngữ bài tập.
    if (type === "FILL_BLANK" && input.source?.text && !proofreads(input)) {
        // Công thức của tài liệu còn ở dạng LaTeX, đáp án đã đổi ra chữ thường ("\\alpha" → "α"): so với cả hai bản.
        const src = `${words(input.source.text)} ${words(displayPlain(input.source.text))}`;
        // Đáp án đầu tiên là đáp án app hiện cho học sinh: phải đúng chính tả như tài liệu ("khi cacbonic" khi tài liệu ghi "khí cacbonic").
        // Ô âm đầu "{{1}}âu" đáp án "tr": so cả chữ "trâu" với tài liệu (review 21/12).
        // Khớp đáp án hoặc cả chữ ("15 {{1}}cm" đáp án "15" vẫn so "15"; review 21/12).
        // Ô không khớp tài liệu mà khớp chữ của chủ đề/mục tiêu thì tha (đoạn cuối nguồn bị cắt ghi "lùi (backward)", chủ đề dàn bài ghi "lùi lại"; Stage 1 24/12 bài 30.4: 2/2 lượt),
        // trừ đáp án tiếng Việt không dấu (giáo viên gõ chủ đề không dấu, model hay chép theo). Có kiểm hay không vẫn chỉ đếm theo tài liệu (review 24/12).
        const fill = c as { text: string; blanks: { answers: string[] }[] };
        const brief = words(`${input.topic ?? ""} ${input.objective ?? ""}`);
        const inBrief = (a: string) => (input.content_language !== "vi" || noMarks(a) !== a) && brief.includes(words(a));
        // Chỉ báo ô chữ không có số: đáp án dấu ("ta dùng phép tính {{3}}" đáp án "-", words() rỗng nên không bao giờ khớp; Stage 1 24/12 bài 13.3) hay có số
        // ("11", "11 hình dán": kết quả tính ra) không có chính tả để chép. Phần lớn: ô số/dấu lệch tài liệu vẫn tính là lệch như trước (luật không gắt hơn),
        // ô số khớp tài liệu thì không tính (số không cho biết tài liệu cùng ngôn ngữ bài tập; review 24/12).
        const wordy = (i: number) => /\p{L}/u.test(fill.blanks[i]!.answers[0] ?? "") && !/\d/.test(fill.blanks[i]!.answers[0] ?? "");
        const hit = (i: number) => src.includes(words(fill.blanks[i]!.answers[0] ?? "")) || src.includes(words(blankWord(fill, i)));
        const all = fill.blanks.map((_, i) => i);
        const off = all.filter((i) => !hit(i));
        const counted = all.filter((i) => wordy(i) || !hit(i));
        const missing = off.filter((i) => wordy(i) && !inBrief(fill.blanks[i]!.answers[0] ?? "") && !inBrief(blankWord(fill, i))).map((i) => i + 1);
        if (missing.length && off.length * 2 < counted.length) {
            // Luật này giữ dấu tiếng Việt; tiếng Anh chia động từ khác tài liệu ("missed", "am") không sai → chỉ nhắc một lần (sách Fun for Movers 26/12: 5/115 đề thành 422).
            return { message: `the first answer of blank ${missing.join(", ")} does not appear in source_text; the first answer of every blank must be copied exactly from the source (same spelling and tone marks), other spellings may follow it. Keep the same number of blanks and change only those answers`, soft: input.content_language !== "vi" };
        }
    }
    // Các lỗi mềm này đứng cuối để không che lỗi cứng nào ở trên.
    if (wrong) return wrong;
    // Từ lớp 6 đã có lượt giải lại; số ngoài đề ở đó thường đúng (22,4 lít, 8% = 0,08, cận 0): bắt làm lại oan 15/68 bài (đo 27/12).
    const stray = (type === "MCQ" || type === "NUMERIC") && !solvedAgain(input) ? strayNumber(c, input.source?.text, input.content_language === "vi") : null;
    // Không bảo model "bỏ số đó": số đúng mà đề quên ghi (hình lập phương 6 mặt) thì sửa phép tính là làm sai đáp án (review 12/12).
    if (stray !== null) return soft(`answer_expression uses ${stray}, a number the question does not give: make the question and the calculation use the same numbers (write ${stray} into the question if the calculation needs it, otherwise fix the calculation), then make the answer and the explanation agree`);
    // "whose underlined part is pronounced differently" mà không chữ nào được đánh dấu (đo 27/12: 3/52 câu phát âm). Đề in đậm chính cụm "underlined part" thì chưa phải đánh dấu.
    if (type === "MCQ" && subjectKind(input.subject) === "language") {
        const question = (c.prompt as { markdown: string }[]).map((b) => b.markdown).join("\n");
        const marked = [...question.matchAll(/\*\*([^*]+)\*\*/g)].some((m) => !/underlined|bold|part|letter|sound|vowel|pronounc|differ|gạch chân|in đậm|phần|phát âm|khác/iu.test(m[1]!));
        if (!marked && /pronounc|pronunciation|phát âm/iu.test(question) && /(?:underlined|\bbold) (?:\w+ )?(?:letters?|parts?|vowels?|consonants?|sounds?)\b|(?:phần|chữ|âm) (?:được )?(?:gạch chân|in đậm)/iu.test(question)) {
            return soft('the question speaks of marked letters but no letters are marked: end the question with one line that lists the words of the options with only those letters in bold, for example "h**o**me · n**o**se · d**o**g · g**o**", and keep the options as plain words');
        }
    }
    if (form) return soft(form);
    const skill = type === "MCQ" || type === "NUMERIC" ? offSkill(c, input.topic, input.content_language === "vi") : null;
    if (skill) return soft(skill);
    const draft = type === "MATCH" ? (c.pairs as { left: string; right: string }[]).flatMap((p) => [p.left, p.right]).find((x) => DRAFT_NOTE.test(x)) : undefined;
    if (draft) return soft(`write only the final text of each pair, without a note to yourself (found "${draft}"); replace that pair with a right one`);
    if (long) return soft("explanation exceeds 1000 characters; keep only the steps the learner needs");
    if (aloud) return soft(`write the explanation as a clean final solution for the learner, without thinking aloud or correcting yourself (found "${aloud.trim()}")`);
    if (type === "FILL_BLANK" && articleLesson(input) && wordless(String(c.text), c.blanks as { answers: string[] }[]).length) {
        return soft("the blanks need no word, so the learner cannot know what to type there: blank the article or the noun where a real word is missing");
    }
    if (type === "FILL_BLANK" && gapLesson(input)) {
        const shown = shownWord(title, String(c.text), c.blanks as { answers: string[] }[]);
        if (shown) return soft(`the title or a sentence already shows the practised word "${shown}", so the learner only copies it: describe it in other words`);
    }
    if (type === "FILL_BLANK" && letterLesson(input, title)) {
        // Ô chỉ có phụ âm đầu ("tr") mà đứng riêng như một chữ (tester 21/12: "Con {{2}} là bạn của em"): học sinh không biết chữ nào cần điền.
        const text = String(c.text);
        const alone = (c.blanks as { answers: string[] }[]).findIndex((b, i) => {
            const tag = `{{${i + 1}}}`;
            const at = text.indexOf(tag);
            return consonantsOnly((b.answers[0] ?? "").trim()) && at >= 0 && !/\p{L}/u.test(text[at - 1] ?? "") && !/\p{L}/u.test(text[at + tag.length] ?? "");
        });
        if (alone >= 0) return soft(`blank {{${alone + 1}}} holds only the first letters of a word but stands alone: write the rest of that word right after it, with no space (for example "Con {{${alone + 1}}}âu gặm cỏ." for "trâu"), in a sentence that makes sense`);
    }
    if (type === "FILL_BLANK") {
        // "Số 3 bé hơn số {{1}}" (tester 21/12): mọi số lớn hơn 3 đều đúng mà máy chỉ nhận một số. Cùng dòng có cả "lớn hơn" lẫn "bé hơn" thì ô chỉ còn một số.
        const text = String(c.text).normalize("NFC");
        const open = (c.blanks as { answers: string[] }[]).findIndex((b, i) => {
            const at = text.indexOf(`{{${i + 1}}}`);
            const [start, end] = sentenceAround(text, Math.max(0, at));
            const sentence = text.slice(start, end + 1);
            const tag = String.raw`\{\{${i + 1}\}\}`;
            const count = String.raw`(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten)`;
            const compared = new RegExp(String.raw`(?:(?:bé|nhỏ|lớn|to)\s+hơn(?:\s+số)?|(?<!${count}\s*)(?:greater|less|bigger|smaller|more|fewer)\s+than)\s+${tag}(?!\s*\d)|${tag}\s+(?:(?:bé|nhỏ|lớn)\s+hơn|(?:is\s+)?(?:greater|less|bigger|smaller)\s+than)`, "iu");
            const bothSides = /(?:lớn|to)\s+hơn|greater|bigger|more\s+than/iu.test(sentence) && /(?:bé|nhỏ)\s+hơn|(?<!\p{L})(?:less|smaller|fewer)(?!\p{L})/iu.test(sentence);
            // Có nói lệch bao nhiêu ("lớn hơn số {{1}} là 3 đơn vị", "greater than {{1}} by 3") thì chỉ một đáp án.
            const gap = new RegExp(String.raw`đơn vị|(?<!\p{L})by\s+${count}(?!\p{L})`, "iu").test(sentence);
            return /^\s*-?\d+(?:[.,]\d+)?\s*$/.test(b.answers[0] ?? "") && compared.test(sentence) && !bothSides && !gap;
        });
        if (open >= 0) return soft(`blank {{${open + 1}}} has many correct answers (every number on that side fits) but only one is accepted: ask for one exact number instead (for example "the number just after 3 is {{${open + 1}}}"), or make the learner fill the comparison sign`);
    }
    if (type === "ORDER") {
        // Xếp số mà tên bài không nói chiều (tester 21/12): bé xếp 15 → 11 bị chấm sai mà không hiểu vì sao.
        const items = (c.items as { text: string }[]).map((it) => it.text);
        const amounts = items.filter((t) => /^\s*-?\d+(?:[.,]\d+)?\s*\p{L}{0,4}\.?\s*$/u.test(t) && !/^\s*\d+(?:st|nd|rd|th)\s*$/i.test(t)).length;
        if (amounts * 2 > items.length && !ORDER_DIRECTION.test(title.normalize("NFC"))) {
            return soft('the items are numbers or amounts: say the direction in the title, for example "Xếp các số từ bé đến lớn" or "Order the numbers from smallest to largest"');
        }
    }
    if (type === "CODE_GRID") {
        const used = usedBlocks(c.sampleSolution as GridNode[]);
        const missing = gridTopicBlocks(input).filter((b) => !used.includes(b));
        if (missing.length) {
            const how: Partial<Record<BlockType, string>> = {
                IF_OBSTACLE: 'draw one row where every crate or puddle has a free cell on both sides (for example [">.B..~.*"]), so "repeat: if there is an obstacle ahead jump over it, otherwise move forward" reaches the flag',
                REPEAT: "make a straight run of at least 4 cells or a path that repeats the same moves",
                JUMP: "put a crate or puddle on the only way to the flag, with a free cell behind it",
                TURN_LEFT: 'put the flag where the robot must turn left (for example ["...*", "....", ">..."])',
                TURN_RIGHT: 'put the flag where the robot must turn right (for example [">...", "....", "...*"])',
            };
            if (missing.some((b) => b.startsWith("TURN")) && gridTopicBlocks(input).filter((b) => b.startsWith("TURN")).length === 2) {
                return soft(`the topic teaches turning left and turning right, but the shortest way through this grid never uses ${missing.join(" and ")}: trees must force one turn each way, for example [">.TT", "T..*"] (turn right, then left) or ["T..*", ">.TT"] (turn left, then right); draw a longer path like that and list both turns in allowedBlocks`);
            }
            return soft(`the topic teaches ${missing.join(" and ")}, but the shortest way through this grid never uses it: ${missing.map((b) => how[b]).join("; ")}`);
        }
        const task = (c.prompt as { markdown: string }[]).map((b) => b.markdown).join("\n");
        if ((c.rows as string[]).some((r) => r.length > 2 && /[^.]/.test(r) && task.includes(r)) || /(?:^|[\s(])(['"`])[.=~BTo*^<>v]\1/m.test(task)) {
            return soft('the learner sees a drawn map, not the characters of "rows": remove the map and the explanation of its characters from the task and only say what the robot must do');
        }
    }
    // Sau mọi lỗi cứng: bài lỗi mềm thành bài dự phòng và được trả khi lượt làm lại hỏng, nên lỗi cứng phải được kiểm trước (review 22/12).
    if (type === "MCQ" || type === "NUMERIC" || type === "FILL_BLANK") {
        const blocks = (Array.isArray(c.prompt) ? c.prompt : []) as { type?: string; markdown?: string }[];
        const question = [...blocks.map((b) => b.markdown ?? ""), typeof c.text === "string" ? c.text : ""].join("\n");
        const options = Array.isArray(c.options) ? (c.options as { text?: unknown }[]).map((o) => String(o?.text ?? "")) : [];
        const missing = missingPicture(question, String(c.explanation ?? ""), options, hasPicture(c) || hasMediaMark(question), hasPartPicture(c));
        if (missing) return soft(missing);
        // Đề trắc nghiệm "Look at the family on the beach. What are they doing?" (issue 25) không có hình thì em không trả lời được. Bài điền không xét:
        // "Look at the boys. They {{1}} (play) football." là câu luyện, phần sau đã đủ để điền (review 30/12).
        const look = type === "MCQ" && !hasPicture(c) && !hasPartPicture(c) && !hasMediaMark(question) ? lookAtThing(question) : null;
        if (look) return soft(`the question asks the learner to look at something ("${look}"), but no picture comes with it: say in words what the learner needs to know, or ask something they can answer without a picture`);
    }
    if (type === "TALK") {
        // Dòng gợi ý từ vựng không phải câu hỏi.
        const question = (c.prompt as { markdown: string }[]).at(-1)!.markdown.replace(/\n+\W*useful words\b[^\n]*/i, "");
        if (!hasPicture(c) && (writingPicture(question) || /\b(?:the|this|these|following)\s+(?:\w+\s+)?(?:picture|photo|image|drawing)s?\b/i.test(question))) return soft("the question asks the learner to look at a picture, but no picture comes with it: ask about the learner's own life, experience or opinion instead");
        if (c.taskType === "IELTS_PART_2" ? !/^\W*describe\b/i.test(question) || question.includes("?") : (question.match(/\?/g) ?? []).length > 2) {
            return soft(c.taskType === "IELTS_PART_2" ? '"question" must be the topic line of the card only, starting with "Describe"; the points go in "cues"' : "the learner records one short answer: ask one question, with at most one short follow-up such as \"Why?\"");
        }
        if (/\b(?:full name|(?:your|home|email) address|phone number|name of your school|(?:which|what) school (?:do|did|are|is)|where do you go to school)\b/i.test(question) && !c.info) return soft("the answer is recorded: never ask a child for a full name, address, school name or phone number; ask about likes, habits or experiences instead");
        if (c.taskType === "TOEIC_S_RESPOND_WITH_INFO" && !question.includes("?")) return soft('"question" must be what the caller says, ending with the question about the schedule');
        // Câu trả lời được bằng "yes" hay một từ mà câu dẫn không đòi lý do ("Do you like pets or wild animals?"): em nói hai giây là hết.
        const lead = (c.prompt as { markdown: string }[])[0]!.markdown;
        if (!/reason|why|information|interview|speaking time/i.test(lead) && !/\b(?:why|tell me|describe)\b/i.test(question) && /(?:^|[.!?\n]\s*)(?:do|does|did|is|are|was|were|have|has|can|could|would|will|should)\s[^.?!]*\?\W*$|\bwhat(?:'s|\s+is|\s+are)\s[^.?!]*\bnames?\s*\?\W*$/i.test(question)) {
            return soft('the question can be answered with one word: make it an open question ("What …", "How …", "Tell me about …") or add a short "Why?" after it');
        }
    }
    if (type === "WRITING") {
        const blocks = (Array.isArray(c.prompt) ? c.prompt : []) as { type?: string; markdown?: string }[];
        const task = blocks.map((b) => b.markdown ?? "").join("\n");
        if (!hasPicture(c) && !hasMediaMark(task) && writingPicture(task)) {
            return soft('the task asks the learner to look at a picture, but no picture comes with it: never mention a picture, scene or photo; ask the learner to write about their own or an imagined place, people or things instead (for example "Imagine your kitchen at home.")');
        }
    }
    // Dạng khác (issue 25: đề thi Starters "Look at the family on the beach" mà không có hình): lời dặn bảo nhìn hình thì bài phải có hình. Chỉ xét lời dặn
    // (tên bài, `prompt`, trang lý thuyết, câu hỏi bài đọc): lời nhân vật ("Look at that dog!"), câu luyện nói, thẻ từ ("in the picture") là nội dung bài. Bài lập trình nói về sân khấu app vẽ sẵn: không xét.
    if (["ORDER", "DIALOGUE", "SPEAKING", "CONTENT", "PASSAGE", "MATCH", "FLASHCARD"].includes(type) && !hasPicture(c) && !(type === "PASSAGE" && hasPartPicture(c))) {
        const lines = (v: unknown) => (Array.isArray(v) ? (v as { markdown?: unknown }[]).map((b) => b?.markdown).filter((t): t is string => typeof t === "string") : []);
        const asks = type === "PASSAGE" ? (c.questions as { prompt?: unknown }[]).map((q) => q.prompt).filter((t): t is string => typeof t === "string") : [];
        const shown = [title, ...lines(c.prompt), ...(type === "CONTENT" ? lines(c.blocks) : []), ...asks];
        const said = [...shown, ...lines(c.blocks)].some(hasMediaMark) ? null : shown.map(pictureTalk).find(Boolean);
        if (said) return soft(`no picture comes with this activity, but the text asks the learner to look at one ("${said}"): never mention a picture, scene or photo; say in words what the learner needs to know`);
    }
    // Trình bày (emoji) xếp cuối cùng: lỗi nhẹ nhất, không được che các lỗi mềm ở trên.
    const emoji = emojiProblem(type, c);
    if (emoji) return soft(emoji);
    // Cuối cùng: chỉ đổi tiêu đề, nên bản sửa bài ORDER mơ hồ vẫn được dùng khi chỉ còn lỗi này (review 29/12).
    const leaked = titleAnswer(type, title, c, input.topic ?? "");
    if (leaked) return soft(`${TITLE_LEAK} "${title}" gives away the answer "${leaked}": write a title that names the skill or the topic without any answer`);
    return null;
}

export function toActivity(input: ActivityGenerateRequestT, raw: unknown, rng: () => number = Math.random): Activity {
    const type = input.requested_type as SupportedType;
    const o = obj(raw, "output");
    const content = BUILDERS[type](o, rng, input);
    if (type === "BLOCK_STAGE" || type === "BLOCK_JR") {
        for (const block of content.prompt as { markdown: string }[]) block.markdown = nameBlocks(block.markdown, input.content_language, type);
        content.explanation = nameBlocks(String(content.explanation), input.content_language, type);
    }
    // Qwen hay chen đúng chữ này vào lời giải thành ngữ ("Gan vàng dạ sắt"形容 người…, 2/54 bài đo 27/12), làm lại vẫn còn: đổi thẳng, chữ Hán khác thì luật CJK bên dưới bắt.
    if (input.content_language === "vi" && typeof content.explanation === "string") content.explanation = content.explanation.replace(/\s*形容\s*/g, " chỉ ");
    if (ruleLesson(input) && typeof content.explanation === "string") content.explanation = fixSpellingRule(content.explanation);
    // Prompt chưa ngăn được cụm này; xóa trực tiếp rẻ hơn gọi model thử lại.
    if (type !== "PASSAGE" && type !== "LISTENING") {
        if (typeof content.explanation === "string") content.explanation = stripLeadRef(content.explanation);
        const fields = ["MCQ", "NUMERIC", "WRITING", "TALK", "CODE_GRID", "APP_BUILDER", "CODE_TEXT", "BLOCK_STAGE", "BLOCK_JR"].includes(type) ? ["prompt"] : type === "CONTENT" ? ["blocks"] : [];
        for (const field of fields) {
            for (const block of content[field] as { markdown: string }[]) block.markdown = stripLeadRef(block.markdown);
        }
        if (type === "FILL_BLANK" && typeof content.text === "string") content.text = stripLeadRef(content.text);
    }
    const nouns: string[] = [];
    if (type === "FILL_BLANK" && typeof content.text === "string") content.text = clockFaces(dropSentenceCounters(content.text, nouns));
    if (type === "MCQ" || type === "NUMERIC") for (const block of content.prompt as { markdown: string }[]) block.markdown = clockFaces(dropSentenceCounters(block.markdown, nouns));
    if (type === "CONTENT") for (const block of content.blocks as { markdown?: unknown }[]) if (typeof block.markdown === "string") block.markdown = iconLines(dropSentenceCounters(block.markdown));
    // Cụm của kho chép nguyên vào câu: "Chúng ta đi **đi chợ**" (đo 27/12).
    if (type === "CONTENT" && bankInitials(input).length) for (const block of content.blocks as { markdown?: unknown }[]) if (typeof block.markdown === "string") block.markdown = block.markdown.replace(/(?<!\p{L})(\p{L}+) \*\*\1(?= )/gu, "**$1");
    if (!["CODE_TEXT", "CODE_GRID", "APP_BUILDER", "BLOCK_STAGE", "BLOCK_JR"].includes(type)) {
        if (typeof content.explanation === "string") content.explanation = readable(content.explanation);
        for (const field of ["prompt", "blocks"]) {
            if (Array.isArray(content[field]) && type !== "PASSAGE") for (const block of content[field] as { markdown: string }[]) block.markdown = readable(block.markdown);
        }
        if (type === "FILL_BLANK" && typeof content.text === "string") content.text = readable(content.text);
        if (type === "MCQ") for (const o of content.options as { text: string }[]) o.text = readable(o.text);
    }
    // Seed platform_settings (trang 10). Không chặn cứng theo setting thật — BE vẫn kiểm khi lưu.
    const sizeLimit = type === "CODE_TEXT" ? 110_000 : 32_000;
    if (JSON.stringify(content).length > sizeLimit) throw new Error(`content exceeds ${sizeLimit} characters`);
    const title = stripMarks(str(o.title, "title", 200));
    if (type === "FILL_BLANK" && input.source?.text) fixBlankSpelling(content as C, input.source.text, acceptsUnmarked(input, String(content.text), (content.blanks as { answers: string[] }[]).map((b) => b.answers)));
    // Giáo viên gõ "80 từ" mà model vẫn đặt giới hạn 100 dù prompt dặn (eval 2026-12-01) → lấy đúng số giáo viên gõ.
    // writing_guide: đề thi chỉ có số từ TỐI THIỂU, trần hiển thị sẽ tô đỏ bài viết đủ dài (review G1) → giữ maxWords null.
    // Số TỐI THIỂU ("ít nhất 100 từ") cũng vậy: đặt làm trần thì app báo quá dài mọi bài viết đủ (prod 27/12, 3/3).
    if (type === "WRITING" && !input.writing_guide) {
        const task = learnerTexts(type, content as C).join("\n");
        const [asked, topic, written] = [teacherInstructions(input.instructions), input.topic ?? "", task].map(statedLengths) as [Lengths, Lengths, Lengths];
        const min = asked.min || (asked.max ? 0 : topic.min);
        // "ít nhất 150 từ, mỗi đoạn 50 từ": số nhỏ hơn mức tối thiểu là một phần của bài, không phải trần.
        if (asked.max > min) content.maxWords = Math.min(asked.max, 2000);
        else if (min || (written.min && !written.max)) content.maxWords = null;
        const whole = asked.whole || (asked.max || asked.min ? 0 : topic.whole);
        // App nhắc "còn thiếu bao nhiêu từ" theo số này, và từ chối cả bài khi nó lớn hơn maxWords (BE 27/12). Đề model viết ghi mức khác thì không gửi.
        const least = whole || (asked.max || asked.min || topic.min ? 0 : written.whole);
        if (least && least <= ((content.maxWords as number | null) ?? 2000) && (!written.whole || written.whole === least)) content.minWords = least;
        // Bỏ trần thì đề là chỗ duy nhất học sinh thấy độ dài; model có lượt quên ghi. Trần 4000 ký tự của khối chữ moov-app.
        const last = (content.prompt as { markdown?: string }[]).at(-1)!;
        if (whole && content.maxWords === null && last.markdown && last.markdown.length < 3900 && !new RegExp(`(?<!\\d)${whole}(?!\\d)`).test(task) && ["vi", "en"].includes(input.content_language)) {
            last.markdown += input.content_language === "vi" ? `\n\nViết ít nhất ${whole} từ.` : `\n\nWrite at least ${whole} words.`;
        }
    }
    const labels = mediaLabels(input.available_media, input.source?.text);
    const media = mediaProblem(type, content, labels);
    try {
        const trial = structuredClone(content);
        // Chỉ ảnh chung đầu bài: ảnh của một lựa chọn/câu hỏi con không làm câu "How many 🍎?" hay lời dặn "nhìn tranh" có hình (review 30/12).
        if (attachMedia(type, o, trial, labels) > 0) (hasPicture(trial) ? withPicture : withPartPicture).add(content);
    } catch {
        // Đề chỉ có dấu ảnh: lỗi đó báo ở bước gắn ảnh thật bên dưới.
    }
    const found = contentProblem(input, type, title, content as C) ?? (media ? { message: media, soft: true } : null) ?? (type === "PASSAGE" ? passageLengthProblem(input, content as C) : null);
    const repaired = repairedPairs.get(content)?.note;
    // Bài dự phòng vẫn là bản đã xoá icon ("Có 12 chiếc."): câu cụt nhẹ hơn để bé đếm cả icon trong câu.
    const noun = nouns.length ? `name the thing in words after the number (found "${nouns[0]}"): emoji in a sentence are removed because the picture row already shows them, so write for example "12 chiếc bánh quy"` : undefined;
    // Đã bỏ cặp trùng: báo cặp trùng kèm lỗi mềm khác để lượt làm lại sửa hết (review 24/12: chỉ báo cặp trùng thì tên bài tiếng Anh ở lại); lỗi cứng vẫn đứng trước.
    const problem = (repaired || noun) && found?.soft !== false ? { message: [repaired, noun, found?.message].filter(Boolean).join("; also "), soft: true } : found;
    delete content.answer_expression;
    // Sau mọi bước xử lý chữ: dấu "[IMAGE mN]" → khối IMAGE / trường ảnh (T7); dấu sót luôn bị xoá.
    attachMedia(type, o, content, labels);
    // Sau lượt kiểm: tên khối có chữ "cờ xanh", "sang phải" mà luật màu/hướng không được bắt.
    if (type === "BLOCK_STAGE" || type === "BLOCK_JR") {
        const task = (content.prompt as { markdown: string }[]).at(-1)!;
        task.markdown = `${task.markdown.trimEnd()}\n\n${blockList(rubricBlocks(content.rubric), input.content_language)}`;
    }
    const activity: Activity = {
        type,
        title: distinctTitle(title, input.instructions),
        // Loại không chấm tự động: hợp đồng V2 luôn lưu 0. null = BE dùng điểm mặc định của setting.
        points: type === "CONTENT" || type === "FLASHCARD" || type === "WRITING" || type === "TALK" ? 0 : (input.points ?? null),
        section: input.section ?? null,
        content,
    };
    // Lỗi "mềm" mang theo bài đã dựng để lượt cuối vẫn trả được.
    if (problem) throw Object.assign(new Error(problem.message), { soft: problem.soft, activity });
    return activity;
}

// Model hay quên nhân đôi "\" của LaTeX trong JSON: "\text" thành tab + "ext" (demo 07/12), "\frac" thành form feed, "\sqrt" làm JSON.parse ném lỗi.
// Nhân đôi "\" lẻ khi sau nó là lệnh LaTeX trùng ký tự thoát JSON (\t \b \f \n \r), hoặc là ký tự thoát không hợp lệ.
const LATEX_SLASH = /(?<!\\)((?:\\\\)*)\\(?=(?:text(?:bf|it|rm|percent|degree|asciitilde)?|times|frac|dfrac|tfrac|theta|tau|tan|triangle|to(?=\s*[-+]?(?:\\|\d))|ne(?=\s*[-+]?\d)|beta|binom|boxed|begin|bar|bmod|neq|nabla|notin|forall|rho|right|rightarrow|rightleftharpoons)(?![a-zA-Z])|[^"\\/bfnrtu]|u(?![0-9a-fA-F]{4}))/g;

export function parseJson(text: string): unknown {
    const t = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
    return JSON.parse(t.slice(t.indexOf("{"), t.lastIndexOf("}") + 1).replace(LATEX_SLASH, "$1\\\\"));
}

/**
 * Gọi model, thử lại 1 lần kèm lý do nếu output sai luật; vẫn sai → 422 theo hợp đồng.
 * Lỗi gọi LLM (mạng, timeout, hết hạn) ném thẳng ra để runCharged trả 502 và không trừ credit.
 */
/**
 * PASSAGE: một lượt model thứ hai tự trả lời các câu TFNG chỉ từ bài đọc (không thấy đáp án), trả id các câu lệch đáp án đã viết.
 * Eval 2026-12-01: model ghi TRUE cho câu bài đọc không nói tới ("Honeybees are primarily responsible for pollinating…").
 * Output kiểm tra hỏng → coi như không lệch (không chặn bài vì lỗi của bước kiểm).
 */
async function disputedTfng(activity: Activity, usage: { promptTokens: number; completionTokens: number }, signal?: AbortSignal) {
    const c = activity.content as { blocks?: { markdown: string }[]; script?: { speaker: string | null; text: string }[]; questions: { id: string; kind: string; prompt: string; answer: string | null; imageMediaId?: string }[] };
    // Câu có ảnh riêng có thể hỏi điều trong ảnh: lượt kiểm chỉ đọc bài sẽ phán NOT_GIVEN oan.
    const tfng = c.questions.filter((q) => q.kind === "TFNG" && !q.imageMediaId);
    type Disputed = { id: string; statement: string; answer: string | null; checker: string; evidence: string };
    if (!tfng.length) return [] as Disputed[];
    // LISTENING: lời băng làm bài đọc, kèm tên người nói (câu hỏi hay nói "Tom thích…").
    const passage = c.script ? c.script.map((l) => (l.speaker ? `${l.speaker}: ${l.text}` : l.text)).join("\n") : c.blocks!.map((b) => b.markdown).join("\n\n");
    const data = { passage, statements: tfng.map((q) => ({ id: q.id, statement: q.prompt })) };
    const result = await streamChat({
        purpose: "activity-generate",
        messages: [
            { role: "system", content: TFNG_CHECK_PROMPT },
            { role: "user", content: `<data type="tfng_check_input">${JSON.stringify(data).replace(/</g, "\\u003c")}</data>` },
        ],
        thinking: false,
        temperature: 0,
        maxTokens: 3000,
        jsonMode: true,
        signal,
    });
    usage.promptTokens += result.usage.promptTokens;
    usage.completionTokens += result.usage.completionTokens;
    let answers: unknown;
    try {
        answers = (parseJson(result.content) as { answers?: unknown }).answers;
    } catch {
        return [] as Disputed[];
    }
    const got = new Map((Array.isArray(answers) ? answers : []).map((a: { id?: unknown; answer?: unknown; evidence?: unknown }) => [
        String(a?.id),
        { checker: String(a?.answer ?? "").trim().toUpperCase().replace(/[\s-]+/g, "_"), evidence: String(a?.evidence ?? "") },
    ]));
    return tfng.flatMap((q): Disputed[] => {
        const check = got.get(q.id);
        return check && check.checker !== q.answer ? [{ id: q.id, statement: q.prompt, answer: q.answer, ...check }] : [];
    });
}

type McqOption = { id: string; text: string; correct: boolean };
/**
 * PASSAGE/LISTENING: câu trắc nghiệm qua lượt kiểm `disputedOptions` như bài MCQ (26/12), đề = bài đọc/lời băng + câu hỏi (học sinh có đọc/nghe nó, nên không gửi
 * làm `source`). Trả câu có lựa chọn lệch (đánh dấu sai mà cũng đúng, hay đáp án đánh dấu không đúng). Câu/lựa chọn có ảnh riêng bỏ qua: lượt kiểm không thấy ảnh.
 * Lỗi của lượt kiểm không chặn bài.
 */
export async function disputedReadingMcq(activity: Activity, input: Parameters<typeof disputedOptions>[1], usage: Parameters<typeof disputedOptions>[2], signal?: AbortSignal) {
    type Q = { id: string; kind: string; prompt: string; options: (McqOption & { imageMediaId?: string })[] | null; imageMediaId?: string };
    const c = activity.content as { blocks?: { markdown?: string }[]; script?: { speaker: string | null; text: string }[]; questions: Q[] };
    const mcq = c.questions.filter((q) => q.kind === "MCQ" && q.options?.length && !q.imageMediaId && !q.options.some((o) => o.imageMediaId));
    // Bài đọc có khối ảnh: câu có thể hỏi điều trong ảnh mà lượt kiểm không thấy (review 02/01).
    if (!mcq.length || (c.blocks ?? []).some((b) => (b as { type?: string }).type !== "TEXT")) return [];
    const passage = c.script
        ? `The learner listens to this recording:\n${c.script.map((l) => (l.speaker ? `${l.speaker}: ${l.text}` : l.text)).join("\n")}`
        : `The learner reads this text:\n${(c.blocks ?? []).map((b) => b.markdown).filter((t): t is string => typeof t === "string").join("\n\n")}`;
    const checks = mcq.map(async (q) => {
        const found = await disputedOptions({ prompt: [{ type: "TEXT", markdown: `${passage}\n\nQuestion about it: ${q.prompt}` }], options: q.options! }, { ...input, source: undefined }, usage, signal).catch((error: unknown) => {
            if (signal?.aborted) throw error;
            logger.warn({ err: String(error).slice(0, 200) }, "reading MCQ check failed");
            return [];
        });
        return found.length ? [{ id: q.id, why: found.map((o) => `option "${o.text}" ${o.correct ? "is marked right but is not" : "is also right"}${o.why ? ` (${o.why})` : ""}`).join("; ") }] : [];
    });
    return (await Promise.all(checks)).flat();
}
/** Câu TFNG và câu trắc nghiệm của bài đọc/bài nghe mà lượt kiểm ra đáp án khác. */
async function readingDisputes(activity: Activity, input: Parameters<typeof disputedOptions>[1], usage: Parameters<typeof disputedOptions>[2], signal: AbortSignal | undefined, withMcq: boolean) {
    const [tfng, mcq] = await Promise.all([disputedTfng(activity, usage, signal), withMcq ? disputedReadingMcq(activity, input, usage, signal) : []]);
    return { tfng, mcq, ids: [...tfng.map((d) => d.id), ...mcq.map((d) => d.id)] };
}
const SOLVE_MAX_TOKENS = 1500;
// "Lý", "Hoá", "Sinh" đứng một mình chỉ tính ở đầu tên: "Tâm lý", "Văn hoá", "Địa lý" không phải; "Hoa ngữ", "Lý thuyết âm nhạc", "Sinh hoạt" cũng không.
const SOLVED_SUBJECT = /\b(?:physics|chemistry|biology|sciences?|vat l[iy]|hoa hoc|sinh hoc|khoa hoc|khtn|stem|algebra|geometry|calculus|dai so|hinh hoc|giai tich|so hoc)\b|^(?:mon )?(?:l[iy]|hoa|sinh)\b(?! (?:ngu|thuyet|hoat|ton))/;
const NOT_SOLVED_SUBJECT = /\b(?:xa hoi|socials?|political|computer|data|may tinh)\b/;
/** Toán, khoa học tự nhiên, Tin học: phải giải ra mới biết đáp án, nên lượt kiểm tự giải trước (Tin học 27/12: vòng lặp Python tính nhầm 2/55 câu → 0/56). */
const solvable = (subject: string | null | undefined) => {
    const kind = subjectKind(subject), name = plain(subject ?? "").trim();
    return kind === "math" || kind === "coding" || (SOLVED_SUBJECT.test(name) && !NOT_SOLVED_SUBJECT.test(name));
};
/** Bài viết công thức: Toán, khoa học tự nhiên, không gồm lập trình (dấu "\\" ở đó là code). */
const mathsText = (subject: string | null | undefined) => solvable(subject) && subjectKind(subject) !== "coding";
/** Toán, khoa học từ lớp 6 (hay không rõ tuổi): code chỉ kiểm được phép tính model viết ra, không biết phép tính đó có lập đúng theo đề không. */
const solvedAgain = (input: Pick<ActivityGenerateRequestT, "subject" | "learner_age">) => solvable(input.subject) && (input.learner_age ?? 99) >= 11;
/**
 * Một lượt model giải lại đề. Output hỏng, lỗi nhà cung cấp → undefined: không chặn bài vì lỗi của bước kiểm (đo 27/12: 2/88 lượt DashScope báo "Model output
 * became abnormal"). Lượt đầu không suy nghĩ (~2 giây) cũng có khi tính nhầm (1/110, đời con AaBb × Aabb: 3/8 thành 1/4), nên lệch với bài thì nơi gọi hỏi
 * thêm một lượt có suy nghĩ rồi mới kết luận.
 */
const THINK_MS = 15_000;
/** Lượt giải nhanh mất 2–4 giây ở giữa; treo thì bỏ, không để hết giờ mà mất bài đã soạn xong. Viết đầy 1.500 token (= không lựa chọn nào khớp) mất ~12 giây, nên để dài hơn. */
const QUICK_MS = 20_000;
async function solveAgain<T>(system: string, user: string, thinking: boolean, usage: { promptTokens: number; completionTokens: number }, signal: AbortSignal | undefined, read: (o: Record<string, unknown>, overflow: boolean) => T | undefined, limitMs = thinking ? THINK_MS : QUICK_MS): Promise<T | undefined> {
    try {
        const reply = await streamChat({
            purpose: "activity-generate",
            messages: [{ role: "system", content: system }, { role: "user", content: user }],
            thinking,
            ...(thinking ? { thinkingBudget: 4000 } : { jsonMode: true }),
            temperature: 0,
            maxTokens: thinking ? 6000 : SOLVE_MAX_TOKENS,
            // Đề không có đáp án khớp thì model nghĩ tới 50 giây: quá `limitMs` coi như lượt này không có ý kiến.
            signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(limitMs)]),
        });
        usage.promptTokens += reply.usage.promptTokens;
        usage.completionTokens += reply.usage.completionTokens;
        if (!thinking && reply.usage.completionTokens >= SOLVE_MAX_TOKENS) return read({}, true);
        return read(parseJson(reply.content) as Record<string, unknown>, false);
    } catch (error) {
        if (signal?.aborted) throw error;
        return undefined;
    }
}
/**
 * Điền đáp số: một lượt model giải lại đề, không thấy đáp số của bài. Lệch → trả kết quả nó tính (null = đề mâu thuẫn, thiếu số liệu); khớp hay output hỏng → undefined.
 * Hai bên làm tròn khác nhau (√3 ≈ 1,732 hay 1,73) thì lệch dưới 1% vẫn coi là khớp, trừ khi cả hai là số nguyên.
 */
export async function wrongNumber(content: Record<string, unknown>, input: Pick<ActivityGenerateRequestT, "topic" | "objective" | "learner_age" | "source">, usage: { promptTokens: number; completionTokens: number }, signal?: AbortSignal): Promise<{ result: number | null; why: string } | undefined> {
    const c = content as { prompt: { type: string; markdown: string }[]; answer: number; tolerance: number; unit: string | null };
    // Đề có ảnh: lượt kiểm chỉ đọc chữ.
    if (c.prompt.some((b) => b.type !== "TEXT")) return undefined;
    const data = { topic: scrub(input.topic ?? input.objective) ?? null, learner_age: input.learner_age, source_text: scrubSource(input.source?.text) ?? null, question: c.prompt.map((b) => b.markdown).join("\n\n"), unit: c.unit };
    const solve = (thinking: boolean) => solveAgain(NUMERIC_SOLVE_PROMPT, `<data type="numeric_check_input">${JSON.stringify(data).replace(/</g, "\\u003c")}</data>`, thinking, usage, signal, ({ result, why }) =>
        result === null ? { result, why: String(why ?? "the question has no single answer").slice(0, 200) } : typeof result === "number" ? { result, why: "" } : undefined);
    const agrees = ({ result }: { result: number | null }) => {
        if (result === null) return false;
        const slack = Number.isInteger(result) && Number.isInteger(c.answer) ? 0 : 0.01 * Math.abs(c.answer);
        return Math.abs(result - c.answer) <= Math.max(c.tolerance, slack) + 1e-9;
    };
    const first = await solve(false);
    if (!first || agrees(first)) return undefined;
    const second = await solve(true);
    return second && agrees(second) ? undefined : second ?? first;
}
type OrderItem = { id: string; text: string };
export interface OrderIssue { why: string; order: OrderItem[]; swaps: OrderItem[][]; loose: OrderItem[] }
/**
 * Sắp xếp: app chỉ nhận đúng một thứ tự, mà 27/12 đo 13/40 bài xếp sai ("làng nuôi Gióng" sau "bay về trời") hay có hai bước đổi chỗ được (nhánh "nếu nhỏ
 * hơn" và "nếu lớn hơn"). Một lượt model xếp lại các mục đã xáo; khớp hay output hỏng → undefined.
 */
export async function orderIssue(activity: Pick<Activity, "title" | "content">, input: Pick<ActivityGenerateRequestT, "topic" | "objective" | "learner_age" | "source" | "instructions">, thinking: boolean, usage: { promptTokens: number; completionTokens: number }, signal?: AbortSignal, limitMs = thinking ? ORDER_THINK_MS : QUICK_MS): Promise<OrderIssue | undefined> {
    const items = activity.content.items as OrderItem[];
    // Xáo theo bảng chữ cái: không để lộ thứ tự của bài, cùng bài cùng câu hỏi.
    const byId = new Map([...items].sort((a, b) => a.text.localeCompare(b.text)).map((it, i) => [String.fromCharCode(97 + i), it]));
    const data = { title: activity.title, topic: scrub(input.topic ?? input.objective) ?? null, learner_age: input.learner_age, source_text: scrubSource(input.source?.text) ?? null, teacher: scrub(teacherInstructions(input.instructions)) || null, items: [...byId].map(([id, it]) => ({ id, text: it.text })) };
    return solveAgain(ORDER_CHECK_PROMPT, `<data type="order_check_input">${JSON.stringify(data).replace(/</g, "\\u003c")}</data>`, thinking, usage, signal, (o, overflow) => {
        // Nghĩ mãi không xong thì gần như luôn là bài có nhiều cách xếp (2/2 bài tìm kiếm nhị phân).
        if (overflow) return { why: "a careful reader cannot settle on one order", order: [], swaps: [], loose: [] };
        const read = (x: unknown) => [...new Set((Array.isArray(x) ? x : []).flatMap((id) => byId.get(String(id)) ?? []))];
        const loose = read(o.not_step);
        const order = read(o.order).filter((it) => !loose.includes(it));
        if (order.length + loose.length !== items.length) return undefined;
        // Nhóm ba mục trở lên: mọi cặp trong nhóm.
        const swaps = (Array.isArray(o.swappable) ? o.swappable : []).map(read).flatMap((group) => group.flatMap((it, i) => group.slice(i + 1).map((other) => [it, other]))).filter((p) => !p.some((it) => loose.includes(it)));
        const same = items.filter((it) => !loose.includes(it)).every((it, i) => it === order[i]);
        if (same && !loose.length && !swaps.length) return undefined;
        const names = (list: OrderItem[], by: string) => list.map((it) => `"${it.text}"`).join(by);
        const why = [
            same ? "" : `a careful reader puts the items in this order: ${names(order, " → ")}`,
            swaps.length ? `${swaps.map((p) => names(p, " and ")).join("; ")} could change places` : "",
            loose.length ? `${names(loose, ", ")} ${loose.length > 1 ? "are" : "is"} not a step with its own place` : "",
        ].filter(Boolean).join("; also ");
        return { why, order, swaps, loose };
    }, limitMs);
}
/**
 * Sửa bài sắp xếp còn bị nghi sau khi soạn lại: đổi thứ tự chỉ khi hai lượt kiểm giống nhau (riêng lượt nghĩ kỹ xếp sai 1/12 bài giải phương trình); bỏ câu không phải
 * bước; hai bước đứng cạnh nhau mà đổi chỗ được thì gộp một mục (bỏ bớt thì mất "Nhập b" của "Tính a + b"). Mục là chữ rời ("Nam", "and") thì không bỏ, không gộp.
 * Không sửa được hay còn dưới 3 mục → null.
 */
export function repairOrder(items: OrderItem[], quick: OrderIssue, sure: OrderIssue): OrderItem[] | null {
    const agreed = (a: OrderItem[], b: OrderItem[]) => a.length > 0 && b.length > 0 && a.filter((it) => b.includes(it)).every((it, i) => it === b.filter((x) => a.includes(x))[i]);
    const steps = items.reduce((n, it) => n + it.text.trim().split(/\s+/).length, 0) >= 3 * items.length;
    const order = agreed(sure.order, quick.order) && (steps || !sure.loose.length) ? sure.order : items;
    const kept: OrderItem[][] = [];
    for (const it of order) {
        if (steps && sure.loose.includes(it)) continue;
        const last = kept.at(-1);
        const text = [...(last ?? []), it].map((x) => x.text).join("; ");
        // Cụm chữ của một câu ("my little sister Lan" + "and my best friend") không phải hai bước.
        const phrase = /^\p{Ll}/u.test(it.text) || /,\s*$/.test(last?.at(-1)?.text ?? "");
        if (steps && !phrase && last && text.length <= 300 && sure.swaps.some((p) => p.includes(it) && p.includes(last.at(-1)!))) last.push(it);
        else kept.push([it]);
    }
    const fixed = kept.map((group) => (group.length === 1 ? group[0]! : { ...group[0]!, text: group.map((x, i) => (i < group.length - 1 ? x.text.trim().replace(/[.;,]$/, "") : x.text)).join("; ") }));
    return fixed.length < 3 || (fixed.length === items.length && fixed.every((it, i) => it === items[i])) ? null : fixed;
}
/** Lượt nghĩ kỹ của bài sắp xếp mất 19 giây ở giữa (đo 40 bài, không giới hạn), chỉ chạy một lần khi bài soạn lại vẫn bị nghi. */
const ORDER_THINK_MS = 25_000;
/** Chỗ trống trong đề; dấu lửng dính vào chữ ("Trăng ơi… từ đâu đến?") thì không phải. */
const GAP = /_{2,}|(?<![\p{L}\p{M}\p{N}.…])(?:\.{3,}|…[.…]*)/u;
// Không bắt "đọc" đứng một mình: mục tiêu "đọc và viết được giới từ" vẫn là bài luyện từ.
const READING_TOPIC = /\b(?:doc hieu|(?:tap|bai) doc|reading|comprehension|story|stories|truyen|(?:ke|cau) chuyen)\b/;
/**
 * Bài luyện từ (giới từ, màu) khoét một chữ trong câu của tài liệu: "The cat is on the box." → "The cat is ___ the box" (prod 26/12). Lượt kiểm thấy sẵn câu
 * gốc nên cho qua 4/4 lượt, mà học sinh không thấy tài liệu → bỏ câu đó khỏi tài liệu gửi đi. Chỉ môn ngôn ngữ và khi tài liệu có câu cùng mẫu cho các lựa
 * chọn khác ("is under the", "is in the"): "Trường được thành lập năm ___" hay câu đọc hiểu cần câu gốc (bỏ thì báo nhầm 3/3 lượt).
 * shortcut: đề hai chỗ trống thì để nguyên.
 */
function drilledSource(source: string, question: string, options: McqOption[]): string {
    const words = (t: string) => t.normalize("NFC").match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu) ?? [];
    const phrase = (t: string[], flags: string) => new RegExp(`(?<![\\p{L}\\p{N}])${t.join("[^\\p{L}\\p{N}.!?]+")}(?![\\p{L}\\p{N}])`, flags);
    const parts = question.split(GAP);
    if (parts.length !== 2) return source;
    const before = words(parts[0]!.split(/[.!?:\n]/).at(-1)!), after = words(parts[1]!.split(/[.!?(\n]/)[0]!);
    const others = options.filter((o) => !o.correct);
    // Xét chữ ở cả hai bên chỗ trống: "The ___ ran after the ball" trong truyện thì "The cat", "The bird" có mà không cùng mẫu.
    const inFrame = (o: McqOption) => words(o.text).length > 0 && phrase([...before.slice(-1), ...words(o.text), ...after.slice(0, 1)], "iu").test(source);
    if (before.length + after.length < 2 || others.filter(inFrame).length < Math.min(2, others.length)) return source;
    return options.filter((o) => o.correct).reduce((text, o) => text.replace(phrase([...before, ...words(o.text), ...after], "giu"), ""), source);
}
/**
 * MCQ: một lượt model riêng tự xét từng lựa chọn (không thấy đáp án đánh dấu), trả các lựa chọn nó chấm khác với bài. 26/12: "Câu nào có từ
 * chỉ đặc điểm của bông hoa?" (thơm, vàng, đẹp đều đúng), "The dog is ___ the bed" (on, under đều được) → học sinh chọn đúng vẫn bị chấm sai.
 * Output kiểm tra hỏng hay đề có ảnh (lượt kiểm không thấy ảnh) → coi như không lệch (không chặn bài vì lỗi của bước kiểm).
 */
export async function disputedOptions(content: Record<string, unknown>, input: Pick<ActivityGenerateRequestT, "subject" | "topic" | "objective" | "source" | "learner_age"> & { instructions?: string | null }, usage: { promptTokens: number; completionTokens: number }, signal?: AbortSignal) {
    type Disputed = McqOption & { why: string };
    const c = content as { prompt: { type: string; markdown: string }[]; options: McqOption[] };
    // Từ lớp 6 thì phép tính khớp chưa chắc lập đúng ("log = 2 + 3" cho một tổng bằng 6, prod 27/12): vẫn giải lại.
    if (computedMcq.has(content) && !solvedAgain(input)) return [] as Disputed[];
    if (c.prompt.some((b) => b.type !== "TEXT")) return [] as Disputed[];
    const question = c.prompt.map((b) => b.markdown).join("\n\n");
    const source = scrubSource(input.source?.text)?.normalize("NFC");
    const drill = subjectKind(input.subject) === "language" && !READING_TOPIC.test(plain(`${input.topic ?? ""} ${input.objective ?? ""}`));
    const data = {
        topic: scrub(input.topic ?? input.objective) ?? null,
        learner_age: input.learner_age ?? null,
        source_text: source && drill ? drilledSource(source, question, c.options) : source ?? null,
        question,
        options: c.options.map((o) => ({ id: o.id, text: o.text })),
    };
    const user = [`<data type="mcq_check_input">${JSON.stringify(data).replace(/</g, "\\u003c")}</data>`, lessonPoemRules(input)].filter(Boolean).join("\n");
    if (solvable(input.subject)) {
        // Giải mãi không dừng (prod 27/12, bài rơi tự do: tính ra 17,9 m mà không lựa chọn nào bằng) → coi như không lựa chọn nào đúng.
        const solve = (thinking: boolean) => solveAgain(MCQ_SOLVE_PROMPT, user, thinking, usage, signal, ({ result, correct }, overflow) => (overflow ? { result: "", right: [] }
            : Array.isArray(correct) ? { result: String(result ?? "").slice(0, 120), right: correct.map((id) => String(id).toLowerCase()) } : undefined));
        const key = c.options.filter((o) => o.correct).map((o) => o.id);
        const first = await solve(false);
        if (!first || (first.right.length === key.length && key.every((id) => first.right.includes(id)))) return [] as Disputed[];
        // Không lựa chọn nào khớp thì soạn lại luôn: nghĩ thêm chỉ tốn thời gian.
        const second = first.right.length ? await solve(true) : undefined;
        // Đáp án đánh dấu xét theo lượt suy nghĩ; lựa chọn khác chỉ bị coi là đúng khi cả hai lượt cùng ra nó (một lượt thì có thể tính nhầm).
        const { result, right } = second ?? first;
        const why = right.length ? `working it out gives ${result || "another result"}` : result ? `working it out gives ${result}, which is none of the options` : "working it out does not reach any of the options";
        const flagged = c.options.filter((o) => (o.correct ? !right.includes(o.id) : first.right.includes(o.id) && !!second?.right.includes(o.id)));
        // Lượt đầu thấy đáp án đánh dấu cũng đúng mà lượt sau thì không: chưa chắc bên nào, chỉ báo để soạn lại, không để chuyển dấu.
        const unsure = !!second && flagged.some((o) => o.correct && first.right.includes(o.id));
        return flagged.filter((o) => o.correct || !unsure).map((o): Disputed => ({ ...o, why }));
    }
    const result = await streamChat({
        purpose: "activity-generate",
        messages: [
            { role: "system", content: MCQ_CHECK_PROMPT },
            { role: "user", content: user },
        ],
        thinking: false,
        temperature: 0,
        maxTokens: 1000,
        jsonMode: true,
        signal,
    });
    usage.promptTokens += result.usage.promptTokens;
    usage.completionTokens += result.usage.completionTokens;
    try {
        const verdicts = (parseJson(result.content) as { options?: { id?: unknown; verdict?: unknown; why?: unknown }[] }).options ?? [];
        return c.options.flatMap((o): Disputed[] => {
            const v = verdicts.find((x) => String(x?.id).toLowerCase() === o.id);
            const verdict = String(v?.verdict).toLowerCase();
            return (verdict === "right" || verdict === "wrong") && (verdict === "right") !== o.correct ? [{ ...o, why: String(v?.why ?? "").slice(0, 120) }] : [];
        });
    } catch {
        return [] as Disputed[];
    }
}

/**
 * DIALOGUE: mỗi lượt STUDENT qua lượt kiểm trắc nghiệm `disputedOptions` (đề = lời thoại tới đó, không gửi tài liệu). Chỉ trả lựa chọn đánh dấu sai mà cũng đáp
 * được ("How about lemonade?" – "Yes, please." lẫn "That sounds fun!"; soạn lại khoá Explorer 29/12: 9/67 bài). Kiểm cho đáp án đánh dấu là sai thì bỏ qua: chưa chắc bên nào.
 */
export async function disputedReplies(content: Record<string, unknown>, input: Parameters<typeof disputedOptions>[1], usage: Parameters<typeof disputedOptions>[2], signal?: AbortSignal) {
    const turns = content.turns as { id: string; speaker: string; text: string | null; options: McqOption[] }[];
    const name = String(content.partnerName ?? "Partner");
    const checks = turns.map(async (t, i) => {
        if (t.speaker !== "STUDENT") return [];
        const said = turns.slice(0, i).map((x) => (x.speaker === "PARTNER" ? `${name}: ${x.text}` : `Learner: ${x.options.find((o) => o.correct)?.text ?? ""}`));
        const question = `A short conversation in class. The lines so far:\n${said.join("\n")}\n\nWhat can the learner say next?`;
        // Môn phải giải (khoa học, Toán) thì lượt kiểm sẽ "tự giải" lời thoại: kiểm như môn ngôn ngữ. Bước kiểm lỗi thì không chặn bài (review 29/12).
        const found = await disputedOptions({ prompt: [{ type: "TEXT", markdown: question }], options: t.options }, { ...input, subject: "English", source: undefined }, usage, signal).catch((error: unknown) => {
            if (signal?.aborted) throw error;
            logger.warn({ error: String(error), turn: t.id }, "DIALOGUE reply check failed");
            return [] as Awaited<ReturnType<typeof disputedOptions>>;
        });
        // Kiểm cho cả đáp án đánh dấu là sai: chưa chắc bên nào, bỏ lựa chọn khác thì có thể không còn câu đúng.
        return found.some((o) => o.correct) ? [] : found.map((o) => ({ ...o, turn: t.id }));
    });
    return (await Promise.all(checks)).flat();
}

/** Đúng cái học sinh đọc và đáp án mong đợi, cho lượt kiểm `unseenStory`; null = dạng không kiểm, hay đề có ảnh (lượt kiểm không thấy ảnh). */
function learnerView(activity: Activity): { exercise: unknown; answer: unknown } | null {
    const c = activity.content;
    const sorted = (xs: string[]) => [...xs].sort((a, b) => a.localeCompare(b));
    // Có ảnh chung: câu có thể hỏi điều chỉ thấy trong ảnh, mà lượt kiểm không thấy ảnh.
    if (hasPicture(c)) return null;
    if (activity.type === "MCQ") {
        const [prompt, options] = [c.prompt as { type: string; markdown: string }[], c.options as McqOption[]];
        if (prompt.some((b) => b.type !== "TEXT")) return null;
        return { exercise: { question: prompt.map((b) => b.markdown).join("\n\n"), options: options.map((o) => o.text) }, answer: options.filter((o) => o.correct).map((o) => o.text) };
    }
    if (activity.type === "FILL_BLANK") return { exercise: (c.text as string).replace(/\{\{(\d+)\}\}/g, "[$1]"), answer: (c.blanks as { answers: string[] }[]).map((b) => b.answers[0]) };
    if (activity.type === "MATCH") {
        const pairs = c.pairs as { left: string; right: string }[];
        return { exercise: { match: pairs.map((p) => p.left), with: sorted(pairs.map((p) => p.right)) }, answer: pairs.map((p) => `${p.left} = ${p.right}`) };
    }
    if (activity.type === "ORDER") {
        const items = (c.items as { text: string }[]).map((i) => i.text);
        return { exercise: { put_in_order: sorted(items) }, answer: items };
    }
    return null;
}

/**
 * Bài soạn từ tài liệu mà hỏi về câu chuyện, hội thoại học sinh không thấy (sách Fun for Movers trên prod 26/12, 12/55 bài: "What are the names of
 * Mrs Plant's new animals?", "Tom is good at {{1}}"; có bài bịa luôn đáp án). Lượt model riêng chỉ đọc cái học sinh đọc, không thấy tài liệu.
 * Trả phần không trả lời được (bài điền: số các ô), null = ổn; lượt kiểm lỗi mạng hay output hỏng coi như ổn (không bỏ bài đã soạn xong vì lỗi của bước kiểm).
 */
export async function unseenStory(activity: Activity, usage: { promptTokens: number; completionTokens: number }, signal?: AbortSignal): Promise<{ missing: string; blanks: number[] } | null> {
    const view = learnerView(activity);
    if (!view) return null;
    try {
        const result = await streamChat({
            purpose: "activity-generate",
            messages: [
                { role: "system", content: UNSEEN_STORY_PROMPT },
                { role: "user", content: `<data type="unseen_story_input">${JSON.stringify({ type: activity.type, title: activity.title, ...view }).replace(/</g, "\\u003c")}</data>` },
            ],
            thinking: false,
            temperature: 0,
            maxTokens: 400,
            jsonMode: true,
            signal,
        });
        usage.promptTokens += result.usage.promptTokens;
        usage.completionTokens += result.usage.completionTokens;
        const v = parseJson(result.content) as { verdict?: unknown; missing?: unknown; why?: unknown; blanks?: unknown };
        if (String(v.verdict).toLowerCase() !== "story") return null;
        const count = activity.type === "FILL_BLANK" ? (activity.content.blanks as unknown[]).length : 0;
        const named = (Array.isArray(v.blanks) ? v.blanks : []).map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= count);
        // Báo mà không nói ô nào → coi như mọi ô.
        return { missing: (String(v.missing ?? "").trim() || String(v.why ?? "")).slice(0, 200), blanks: named.length ? [...new Set(named)] : Array.from({ length: count }, (_, i) => i + 1) };
    } catch (err) {
        if (signal?.aborted) throw err;
        return null;
    }
}

const WORD_BOX_LABEL: Record<string, string> = { en: "Use each word once", vi: "Dùng mỗi từ một lần", zh: "每个词只用一次", fr: "Utilise chaque mot une seule fois", es: "Usa cada palabra una sola vez", id: "Gunakan setiap kata satu kali" };
const WORD_BOX = new RegExp(`^(?:${Object.values(WORD_BOX_LABEL).join("|")}): [^\\n]*\\n\\n`, "u");
/** Câu điền bỏ khung từ (`withWordBox`): gợi ý, dịch và so câu trùng chỉ xét phần câu. */
export const withoutWordBox = (text: string) => text.replace(WORD_BOX, "");
/** Khung từ cho sẵn như sách bài tập, ở dòng đầu bài điền kể một câu chuyện: em chọn từ hợp nghĩa thay vì phải nhớ truyện. Chữ thường: app không hiện Markdown ở câu điền. */
export function withWordBox(c: Record<string, unknown>, language: string): Record<string, unknown> | null {
    const label = WORD_BOX_LABEL[language.slice(0, 2).toLowerCase()];
    const answers = (c.blanks as { answers: string[] }[]).map((b) => b.answers[0]!);
    // Một từ thì khung là đáp án; hai ô cùng đáp án thì "mỗi từ một lần" sai.
    if (!label || answers.length < 2 || new Set(answers.map((a) => a.toLowerCase())).size < answers.length) return null;
    const text = `${label}: ${[...answers].sort((a, b) => a.localeCompare(b)).join(" · ")}\n\n${withoutWordBox(String(c.text))}`;
    return text.length > 1000 ? null : { ...c, text };
}
/**
 * Sửa bài điền hỏi về truyện học sinh không thấy, không phải soạn lại (đo 26/12: soạn lại vẫn hỏng 13/33): thêm khung từ rồi kiểm lại. Có khung thì ô còn
 * mơ hồ chỉ vì đổi chỗ được với ô khác ("Tom is good at {{1}}. Sam is good at {{2}}.") → điền sẵn các ô đó trừ ô cuối. Không dựng được khung (ngôn ngữ chưa có
 * câu nhắc, hai ô trùng đáp án, còn một ô): điền sẵn các ô phải nhớ truyện. Không còn ô nào → null.
 */
async function rescueStoryBlanks(activity: Activity, blanks: number[], language: string, usage: { promptTokens: number; completionTokens: number }, signal?: AbortSignal): Promise<Activity | null> {
    const boxed = withoutWordBox(String(activity.content.text)) !== activity.content.text;
    const c = { ...activity.content, text: withoutWordBox(String(activity.content.text)) };
    const box = withWordBox(c, language);
    const loose = box && !boxed ? (await unseenStory({ ...activity, content: box }, usage, signal))?.blanks ?? [] : blanks;
    if (box && !loose.length) return { ...activity, content: box };
    const filled = fillInBlanks(c, box && loose.length > 1 ? loose.slice(0, -1) : loose);
    // `blanks` của bài đã có khung là phán lúc có khung: bỏ khung đi thì ô còn lại chưa chắc suy ra được.
    const content = (filled && box ? withWordBox(filled, language) : filled) ?? (boxed ? null : fillInBlanks(c, blanks));
    return content ? { ...activity, content } : null;
}

/** Số ký tự của từng xâu trong bài lập trình về độ dài xâu: model đếm sai ("len("Tin hoc 10")" ra 9, đo 27/12: 3/15 bài điền), nên code đếm rồi đưa cho lượt kiểm. */
export function stringLengths(subject: string | null | undefined, text: string): Record<string, number> | undefined {
    if (subjectKind(subject) !== "coding" || !/\blen(?:gth)?\b|độ dài|k[ýí] tự|\bcharacters?\b/iu.test(text)) return undefined;
    // Xâu có "\\n" hay ô trống bên trong thì độ dài thật khác số chữ nhìn thấy.
    const strings = [...text.matchAll(/"([^"\n]{0,80})"|“([^”\n]{0,80})”|(?<![\p{L}\p{N}])'([^'\n]{0,80})'(?![\p{L}\p{N}])/gu)].map((m) => m[1] ?? m[2] ?? m[3] ?? "").filter((x) => !/\\|\{\{\d+\}\}/.test(x));
    return strings.length ? Object.fromEntries(strings.map((x) => [x, [...x.normalize("NFC")].length])) : undefined;
}
/**
 * MATCH: một lượt model riêng tự nối lại (không thấy cặp), ghi mọi vế phải đúng với từng vế trái. Trả `crossed`: các nhóm cặp nối chéo được cho nhau
 * (27/12: "đẹp ↔ Tính từ" và "nhanh nhẹn ↔ Từ chỉ đặc điểm"): học sinh nối đúng mà app chấm sai; vế phải hợp nhiều vế trái nhưng không đổi chỗ được
 * thì vẫn suy ra được, không tính. `untrue`: cặp mà lượt kiểm không công nhận ("rất ↔ Quan hệ từ"); quá nửa bài như vậy là lượt kiểm thiếu thông tin.
 * `keep`: các cặp còn lại khi bỏ cặp sai và bỏ vừa đủ để không nối chéo được. Bài toàn số (code đã xét), bài lấy cặp từ kho chữ, bài có ảnh, lượt kiểm hỏng → coi như ổn.
 */
export async function crossedPairs(content: Record<string, unknown>, title: string, input: ActivityGenerateRequestT, usage: { promptTokens: number; completionTokens: number }, signal?: AbortSignal): Promise<{ crossed: number[][]; untrue: number[]; keep: number[] }> {
    const pairs = content.pairs as { left: string; leftImageMediaId: string | null; right: string }[];
    const fine = { crossed: [], untrue: [], keep: pairs.map((_, i) => i) };
    const vi = input.content_language === "vi";
    if (wordBank(input) || pairs.some((p) => p.leftImageMediaId) || pairs.every((p) => mathValue(p.left, vi) !== null && mathValue(p.right, vi) !== null)) return fine;
    const order = shuffle(pairs.map((_, i) => i), Math.random);
    const data = {
        title,
        source_text: scrubSource(input.source?.text)?.normalize("NFC") ?? null,
        left: pairs.map((p, i) => ({ n: i + 1, text: p.left })),
        right: order.map((at, i) => ({ id: String.fromCharCode(97 + i), text: pairs[at]!.right })),
    };
    try {
        const result = await streamChat({
            purpose: "activity-generate",
            messages: [
                { role: "system", content: MATCH_CHECK_PROMPT },
                { role: "user", content: [`<data type="match_check_input">${JSON.stringify(data).replace(/</g, "\\u003c")}</data>`, lessonPoemRules(input)].filter(Boolean).join("\n") },
            ],
            thinking: false,
            temperature: 0,
            maxTokens: 800,
            jsonMode: true,
            signal,
        });
        usage.promptTokens += result.usage.promptTokens;
        usage.completionTokens += result.usage.completionTokens;
        const items = (parseJson(result.content) as { items?: { n?: unknown; fits?: unknown }[] }).items ?? [];
        // fits[i]: các cặp có vế phải đúng với vế trái i; lượt kiểm bỏ sót vế trái i thì coi như chỉ hợp cặp của nó.
        const fits = pairs.map((_, i) => {
            const letters = items.find((x) => Number(x?.n) === i + 1)?.fits;
            return Array.isArray(letters) ? letters.flatMap((x) => (/^[a-j]$/i.test(String(x)) ? order[String(x).toLowerCase().charCodeAt(0) - 97] ?? [] : [])) : [i];
        });
        const untrue = pairs.flatMap((_, i) => (fits[i]!.includes(i) ? [] : [i]));
        if (untrue.length * 2 > pairs.length) return fine;
        // Trong các cặp `at`: đi từ i qua các vế phải hợp được mà về lại i → cả nhóm đổi chỗ được cho nhau.
        const crossedIn = (at: number[]) => {
            const reach = (from: number) => {
                const seen = new Set<number>();
                const next = [from];
                while (next.length) for (const j of fits[next.pop()!]!) if (at.includes(j) && !seen.has(j)) { seen.add(j); next.push(j); }
                return seen;
            };
            const reached = new Map(at.map((i) => [i, reach(i)]));
            return at.map((i) => at.filter((j) => j === i || (reached.get(i)!.has(j) && reached.get(j)!.has(i)))).filter((g, i) => g.length > 1 && g[0] === at[i]);
        };
        const sure = fine.keep.filter((i) => !untrue.includes(i));
        // Cặp 1 đổi chỗ được với từng cặp 2, 3, 4 mà ba cặp đó không đổi chỗ cho nhau: xét từ dưới lên giữ được nhiều hơn.
        const keepFrom = (at: number[]) => at.reduce<number[]>((kept, i) => (crossedIn([...kept, i]).length ? kept : [...kept, i]), []);
        const [down, up] = [keepFrom(sure), keepFrom([...sure].reverse())];
        const keep = up.length > down.length ? up.reverse() : down;
        return { crossed: crossedIn(sure), untrue, keep };
    } catch (e) {
        if (signal?.aborted) throw e;
        logger.warn({ err: (e as Error).message }, "match check failed, pairs kept as written");
        return fine;
    }
}

/**
 * Bài điền: ô học sinh không suy ra được từ chữ nhìn thấy và chủ đề (prod 09/12, 5/8 bài điền toán): số liệu đề cho bị khoét
 * ("Một bao gạo nặng {{1}} kg…"), hay số nào cũng đúng ("{{1}} × 4 nghĩa là lấy số {{2}}…") → học sinh nghĩ đúng vẫn bị chấm sai.
 * Một lượt model riêng xét từng ô; output hỏng thì coi như mọi ô ổn (không chặn bài vì lỗi của bước kiểm).
 */
async function undeterminedBlanks(activity: Activity, input: ActivityGenerateRequestT, usage: { promptTokens: number; completionTokens: number }, signal?: AbortSignal) {
    const c = activity.content as { text: string; blanks: { answers: string[] }[] };
    // Tên bài: học sinh thấy nó trên đầu bài (moov-app LessonScreen), topic thì không (fill-blank-check-v3).
    // Bỏ số khỏi topic: job dặn đổi đề nên bài hay dùng số khác topic; chỉ dặn bằng prompt thì bước kiểm vẫn lấy số của topic 1/10 lượt (bài 15.3, 24/12).
    const topic = scrub(input.topic ?? input.objective)?.replace(/\p{Nd}+(?:[.,]\p{Nd}+)*/gu, "…") ?? null;
    const data = { topic, title: activity.title, text: c.text.replace(/\{\{(\d+)\}\}/g, "[$1]"), blanks: c.blanks.map((b, i) => ({ n: i + 1, answer: b.answers[0] ?? "" })), exact_string_lengths: stringLengths(input.subject, c.text) };
    const result = await streamChat({
        purpose: "activity-generate",
        messages: [
            { role: "system", content: BLANK_CHECK_PROMPT },
            { role: "user", content: [`<data type="blank_check_input">${JSON.stringify(data).replace(/</g, "\\u003c")}</data>`, lessonPoemRules(input)].filter(Boolean).join("\n") },
        ],
        thinking: false,
        temperature: 0,
        maxTokens: 800,
        jsonMode: true,
        signal,
    });
    usage.promptTokens += result.usage.promptTokens;
    usage.completionTokens += result.usage.completionTokens;
    // Phán "wrong" mà đáp án nó tính ra chính là đáp án của ô ("26" ↔ "26", đo 27/12: 1/102 bài thành 422): coi như đúng.
    const accepted = (n: number, answer: unknown) => {
        // Giữ khoảng trắng giữa hai số: đáp án sai "21/3" không được coi là "2 1/3".
        const same = (x: string) => x.normalize("NFC").trim().toLowerCase().replace(/(?<!\d)\s+|\s+(?!\d)/g, "").replace(/\s+/g, " ");
        const own = c.blanks[n - 1]!.answers.map(same);
        return typeof answer === "string" && answer.trim() !== "" && withTypedForms([answer], input.content_language).some((x) => own.includes(same(x)));
    };
    try {
        const verdicts = (parseJson(result.content) as { blanks?: { n?: unknown; verdict?: unknown; why?: unknown; answer?: unknown }[] }).blanks ?? [];
        return verdicts.flatMap((v) => (Number.isInteger(v?.n) && (v.n as number) >= 1 && (v.n as number) <= c.blanks.length && (v.verdict === "given" || v.verdict === "open" || (v.verdict === "wrong" && !accepted(v.n as number, v.answer)))
            ? [{ n: v.n as number, verdict: v.verdict as Verdict["verdict"], why: String(v.why ?? "").slice(0, 120), answer: String(v.answer ?? "").slice(0, 60) }] : []));
    } catch {
        return [];
    }
}
/**
 * Bài luyện dấu thanh: lượt riêng đọc từng câu đã điền đáp án, hỏi chữ có đúng nghĩa không (web prod 09/12: "Mẹ dùng chổi để gọt trái
 * cây", "Mẹ ngã cho em một ly nước"). Trả các ô "odd"; lượt kiểm lỗi thì coi như ổn.
 */
async function oddToneBlanks(c: { text: string; blanks: { answers: string[] }[] }, usage: { promptTokens: number; completionTokens: number }, signal?: AbortSignal) {
    const text = c.text.replace(/(\{\{\d+\}\})[ \t]*\([^()\n]*\)/g, "$1");
    const filled = (t: string) => t.replace(/\{\{(\d+)\}\}/g, (m, k: string) => c.blanks[Number(k) - 1]?.answers[0] ?? m).trim();
    const data = { blanks: c.blanks.map((b, i) => {
        const [start, end] = sentenceAround(text, Math.max(0, text.indexOf(`{{${i + 1}}}`)));
        // Bài âm đầu: ô "ch" dính phần còn lại "ợ" → gửi cả chữ "chợ" (chỉ "ch" thì model coi là không phải chữ).
        return { n: i + 1, sentence: filled(text.slice(start, end + 1)), answer: blankWord(c, i) };
    }) };
    const result = await streamChat({
        purpose: "activity-generate",
        messages: [
            { role: "system", content: SENSE_CHECK_PROMPT },
            { role: "user", content: `<data type="sense_check_input">${JSON.stringify(data).replace(/</g, "\\u003c")}</data>` },
        ],
        thinking: false,
        temperature: 0,
        maxTokens: 800,
        jsonMode: true,
        signal,
    });
    usage.promptTokens += result.usage.promptTokens;
    usage.completionTokens += result.usage.completionTokens;
    try {
        const verdicts = (parseJson(result.content) as { blanks?: { n?: unknown; verdict?: unknown; better?: unknown }[] }).blanks ?? [];
        return verdicts.flatMap((v) => (Number.isInteger(v?.n) && (v.n as number) >= 1 && (v.n as number) <= c.blanks.length && v.verdict === "odd"
            ? [{ n: v.n as number, answer: blankWord(c, (v.n as number) - 1), better: String(v.better ?? "").slice(0, 40) }] : []));
    } catch {
        return [];
    }
}
/** Cả chữ của ô thứ i: chữ cái dính trước ô + đáp án + chữ cái dính sau ô ("{{1}}ợ" đáp án "ch" → "chợ", "b{{1}}" đáp án "àn" → "bàn"). */
function blankWord(c: { text: string; blanks: { answers: string[] }[] }, i: number): string {
    const [, head = "", tail = ""] = c.text.match(new RegExp(String.raw`(\p{L}*)\{\{${i + 1}\}\}(\p{L}*)`, "u")) ?? [];
    return `${head}${c.blanks[i]?.answers[0] ?? ""}${tail}`;
}
/** Lời giải bài chính tả âm đầu sau khi bỏ câu vô nghĩa (lời giải của model có thể nói về câu đã bỏ): chữ đúng của từng ô. */
export function letterExplanation(c: { text: string; blanks: { answers: string[] }[] }): string {
    return `Các chữ đúng: ${c.blanks.map((_, i) => `"${blankWord(c, i)}"`).join(", ")}.`;
}
/** Điền sẵn đáp án vào các ô `ns` (thành số liệu đề cho), đánh số lại ô còn lại; không còn ô nào thì null. */
export function fillInBlanks(c: Record<string, unknown>, ns: number[]): Record<string, unknown> | null {
    const blanks = c.blanks as { answers: string[] }[];
    const keep = blanks.map((_, i) => i + 1).filter((n) => !ns.includes(n));
    if (!ns.length || !keep.length || ns.some((n) => /\{\{|\}\}/.test(blanks[n - 1]?.answers[0] ?? "{{"))) return null;
    // Bài khuyết chữ: ô điền sẵn thì bỏ luôn từ khuyết in sau ô.
    const text = String(c.text).replace(new RegExp(String.raw`\{\{(\d+)\}\}(${GAPPED_NOTE})`, "g"), (m, k: string, note: string) => (ns.includes(Number(k)) ? (blanks[Number(k) - 1]?.answers[0] ?? m) : `{{${keep.indexOf(Number(k)) + 1}}}${note}`));
    return text.length > 1000 ? null : { ...c, text, blanks: keep.map((n) => blanks[n - 1]!) };
}
type Verdict = { n: number; verdict: "given" | "open" | "wrong" | "swap"; why: string; answer: string };
/**
 * Hai ô trong cùng một danh sách (web prod 09/12: "Cây có các bộ phận chính là {{1}}, {{2}}, lá và hoa"): học sinh điền đổi chỗ vẫn đúng
 * mà bị chấm sai, vì app chấm từng ô. Trả các ô đứng trước ô cuối của mỗi danh sách (lượt cuối điền sẵn các ô đó).
 * Giữa hai ô chỉ có dấu phẩy, "và/hoặc/hay/and/or" và các mục ngắn (≤ 3 chữ). Câu có "lần lượt"/"respectively" thì thứ tự đã rõ.
 */
export function listedBlanks(text: string, blanks: { answers: string[] }[]): Verdict[] {
    const out: Verdict[] = [];
    const first = (n: number) => (blanks[n - 1]?.answers[0] ?? "").normalize("NFC").trim().toLowerCase();
    for (const sentence of text.split(/[.!?:;\n]+/)) {
        if (/lần lượt|lan luot|theo thứ tự|theo thu tu|respectively|in that order/iu.test(sentence)) continue;
        const ms = [...sentence.matchAll(/\{\{(\d+)\}\}/g)];
        // "Tổng và hiệu của 5 và 3 là {{1}} và {{2}}": phần trước đã kể các vai theo thứ tự nên không đổi chỗ được.
        if (ms.length && /(?<!\p{L})(?:và|and)(?!\p{L})/iu.test(sentence.slice(0, ms[0]!.index))) continue;
        for (let k = 0; k + 1 < ms.length; k++) {
            const [a, b] = [ms[k]!, ms[k + 1]!];
            const items = sentence.slice(a.index! + a[0].length, b.index).split(/(\s*,\s*|\s+(?:và|hoặc|hay|and|or)\s+)/iu).filter((_, j) => j % 2 === 0);
            const list = items.length >= 2 && items[0] === "" && items.at(-1) === "" && items.slice(1, -1).every((x) => x.trim() !== "" && x.trim().split(/\s+/).length <= 3);
            const [n, m] = [Number(a[1]), Number(b[1])];
            if (list && first(n) !== first(m) && !out.some((v) => v.n === n)) out.push({ n, verdict: "swap", why: `items of one list with blank ${m}`, answer: "" });
        }
    }
    return out;
}
/**
 * Sửa bài điền theo kết quả kiểm: điền sẵn mọi ô "số liệu đề cho" và nhóm ô "số nào cũng đúng" trừ ô cuối (ô cuối tự suy ra được khi các
 * ô kia đã có số). Ô "open" đáp án là chữ (vị trí, màu… khi không có tranh) mơ hồ riêng từng ô: điền các ô kia không giúp ô cuối ("The cat is
 * in the box. The ball is on the table. The mouse is {{1}} the chair", prod 26/12) → điền sẵn hết, trừ khi không còn ô nào: khi đó giữ ô chữ cuối
 * (một ô mơ hồ còn hơn cả bài mơ hồ, và ô "given" vẫn được điền; review 26/12). Có ô đáp án sai, hay không còn ô nào → null.
 */
function repairBlanks(c: Record<string, unknown>, loose: Verdict[]): Record<string, unknown> | null {
    if (loose.some((v) => v.verdict === "wrong")) return null;
    const open = loose.filter((v) => v.verdict === "open").map((v) => v.n);
    const numeric = open.filter((n) => isNumberBlank(c, n));
    const words = open.filter((n) => !numeric.includes(n));
    const ns = new Set([...loose.filter((v) => v.verdict === "given" || v.verdict === "swap").map((v) => v.n), ...numeric.slice(0, -1), ...words]);
    if (words.length && ns.size >= (c.blanks as unknown[]).length) ns.delete(words.at(-1)!);
    return fillInBlanks(c, [...ns]);
}
// shortcut: "có chữ số" thay cho "nhóm ô phụ thuộc nhau": giờ "6:30"/"7:15" đi đường ô số, số viết bằng chữ ("five", "hai") đi đường ô chữ; gặp bài lỗi kiểu đó thì cho bước kiểm trả nhóm ô.
function isNumberBlank(c: Record<string, unknown>, n: number) {
    return /\p{Nd}/u.test((c.blanks as { answers: string[] }[])[n - 1]?.answers[0] ?? "");
}

/**
 * Cùng đề = cùng trung tâm và cùng trường giáo viên nhập; không tính loại bài (một job trộn MCQ + FILL_BLANK cùng chủ đề).
 * Không tính `instructions`: Studio nối thêm vào lời dặn sau mỗi bài của job (prod 09/12: 42 → 159 → 183 → 212 → 240 ký tự),
 * tính vào thì mỗi lượt thành một đề và không bao giờ thấy bài trước.
 */
function recentKey(input: ActivityGenerateRequestT): string {
    const source = input.source?.text ? createHash("sha256").update(input.source.text).digest("hex") : null;
    return JSON.stringify([input.root_id ?? null, input.partner_id ?? null, input.lesson_kind, input.subject, input.level, input.learner_age,
        input.instruction_language, input.content_language, input.topic, input.objective, source]);
}
/** Câu hỏi chính của bài một câu hỏi; loại khác không bắt lặp. */
function questionOf(activity: Activity): string | null {
    const c = activity.content;
    if (activity.type === "FILL_BLANK") return withoutWordBox(String(c.text));
    // "2-3 hours" không phải phép tính: hai câu khác nhau cùng ghi "2-3" bị coi là trùng (`sameQuestion`).
    if (activity.type === "TALK") return (c.prompt as { markdown: string }[]).at(-1)!.markdown.replace(/-/g, "–");
    if (activity.type === "MCQ" || activity.type === "NUMERIC") return (c.prompt as { markdown: string }[]).map((b) => b.markdown).join(" ");
    return null;
}
/** Đáp số của câu tính: MCQ có đúng 1 đáp án đúng là một số ("83", "$83$"), NUMERIC; còn lại null. */
function answerOf(activity: Activity): number | null {
    const c = activity.content;
    if (activity.type === "NUMERIC") return typeof c.answer === "number" ? c.answer : null;
    if (activity.type !== "MCQ") return null;
    const right = (c.options as { text: string; correct: boolean }[]).filter((o) => o.correct);
    const text = right.length === 1 ? right[0]!.text.replace(/[$\s]/g, "") : "";
    return /^-?\d+(?:[.,]\d+)?$/.test(text) ? Number(text.replace(",", ".")) : null;
}
/** Các phép tính trong câu ("$28 + 5 = ?$" → "28+5"), đã sắp xếp: hai câu cùng phép tính là lặp dù lời khác nhau. Giờ "6:30" không tính. */
const calcs = (s: string) => [...new Set((s.replace(/\\times|\\cdot/g, "×").replace(/\\div/g, "÷").match(/\d+(?:[.,]\d+)?(?:\s*[-+×÷:/*xX]\s*\d+(?:[.,]\d+)?)+/g) ?? [])
    .filter((m) => !/^\d{1,2}:\d{2}$/.test(m))
    .map((m) => m.replace(/\s+/g, "").replace(/[xX*]/g, "×").replace(/[:/]/g, "÷")))].sort().join("|");
// So nguyên câu (giữ dấu chấm, dấu trừ): "What is 2.5?" khác "What is 2 - 5?".
const plainText = (s: string) => s.normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim();
export const sameQuestion = (a: string, b: string) => plainText(a) === plainText(b) || (calcs(a) !== "" && calcs(a) === calcs(b));
/**
 * Cùng ý viết lại (eval đề thi 12/12: "Nhờ có vòng tuần hoàn của nước mà … được đảm bảo" hai lần, 4 câu diện tích hình chữ nhật): từ 55% chữ
 * chung (đo: cùng ý 0,62–0,78, khác ý ≤ 0,41). Câu tính trần khác phép tính trong "$…$" là câu khác ("$12 \times 20$", "$15 \times 20$": không có cách
 * viết khác); đề lời văn cùng mẫu chỉ đổi số là cùng ý (ngân hàng đề rút ngẫu nhiên, hai câu cùng mẫu là đề lặp).
 */
export function sameIdea(a: string, b: string): boolean {
    if (calcs(a) !== calcs(b)) return false;
    const words = (s: string) => new Set(plainText(s).match(/[\p{L}\p{N}]+/gu) ?? []);
    const [x, y] = [words(a), words(b)];
    // Câu ngắn khác một chữ là khác ý ("Thủ đô của Việt Nam / Nhật Bản", "danh từ / động từ", review 13/12); câu trùng nguyên văn đã có sameQuestion.
    if (x.size < 12 || y.size < 12) return false;
    const common = [...x].filter((w) => y.has(w)).length;
    return common / Math.max(1, x.size + y.size - common) >= 0.55;
}

export async function generateActivity(request: ActivityGenerateRequestT, signal?: AbortSignal) {
    const input = { ...request, topic: markTerms(request.topic), objective: markTerms(request.objective) };
    const usage = { promptTokens: 0, completionTokens: 0 };
    // Lượt kiểm C13 chạy song song với lượt sinh bài (giáo viên không chờ thêm); "không có" → huỷ lượt sinh bài, trả 422.
    const stop = new AbortController();
    const writing = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
    const absent = checkTopicInSource(input, usage, signal).then(() => null, (e: unknown) => {
        stop.abort();
        return e;
    });
    try {
        // Lượt kiểm bạo lực chỉ gọi model khi có từ khoá (hiếm) nên chạy trước, không bị huỷ theo C13: tài liệu bạo lực phải báo đúng lý do.
        await screenSource(input, usage, signal);
        const started = Date.now();
        let out: Awaited<ReturnType<typeof writeActivity>> = await writeActivity(input, usage, writing);
        // Bài điền chữ mà ô nào cũng điền được nhiều từ, điền sẵn xong chỉ còn một ô ("She is a {{1}}.", prod 27/12): viết lại một lần; hỏng, hết giờ
        // hay vẫn một ô thì trả bài đầu. Bài toán một ô số thì bình thường.
        if (out.thin && Date.now() - started < config.chat.activityGenerateDeadlineMs / 2) {
            const again = await writeActivity(input, usage, writing).catch((error: Error) => {
                logger.warn({ reason: error.message }, "second pass for a one-blank lesson failed, first lesson returned");
                return null;
            });
            if (again && (again.activity.content.blanks as unknown[]).length > 1) out = again;
        }
        // Bài đã xong mà lượt kiểm còn treo: chờ thêm tối đa 3 giây rồi trả bài (không giữ bài tới hạn 55 giây rồi 502).
        const miss = await Promise.race([absent, new Promise<null>((r) => setTimeout(r, TOPIC_CHECK_GRACE_MS, null).unref())]);
        // Chỉ 422 của lượt kiểm mới chặn bài; lỗi khác của lượt kiểm (hết hạn, huỷ) không được nuốt bài đã xong.
        if (miss instanceof AiActionError) throw miss;
        return out.activity.type === "FILL_BLANK" ? { ...out, activity: { ...out.activity, content: askedWordBox(out.activity.content, input) } } : out;
    } catch (e) {
        const miss = await absent;
        // Tài liệu không phù hợp học sinh nặng hơn chủ đề lệch tài liệu.
        const unsuitable = e instanceof AiActionError && (e.body as { error?: unknown } | null)?.error === SOURCE_UNSUITABLE;
        throw await explainFailure(miss instanceof AiActionError && !unsuitable ? miss : e, input, usage, signal);
    }
}

async function writeActivity(input: ActivityGenerateRequestT, usage: { promptTokens: number; completionTokens: number }, signal: AbortSignal) {
    const key = recentKey(input);
    const recent = recentActivities(key);
    const messages = buildActivityMessages(input, recent.slice(-PROMPT_RECENT).map((r) => r.summary));
    let lastError = "";
    let lastOutput = "";
    // Bài lượt đầu dùng được (chỉ lặp câu/đáp số, hoặc lỗi mềm đã sửa sẵn như thứ tự phép nhân): lượt làm lại hỏng thì trả bài này thay vì 422.
    let fallback: Activity | undefined;
    let fallbackSoft = false;
    let fallbackOffLength = false;
    let fallbackBanked = false;
    const checkedBlanks = new WeakSet<Activity>();
    const checkedMcq = new WeakSet<Activity>();
    const checkedDialogue = new WeakSet<Activity>();
    const checkedMatch = new WeakSet<Activity>();
    const cleanMatch = new WeakSet<Activity>();
    const checkedNumber = new WeakSet<Activity>();
    const doubtedOrder = new WeakMap<Activity, OrderIssue>();
    const settledOrder = new WeakSet<Activity>();
    let model = "";
    // Trùng đáp số được làm lại tới 2 lần (prod 09/12: làm lại 1 lần vẫn còn 2 đáp số trùng trong 1 job 5 câu); lỗi khác 1 lần như cũ.
    let last = 2;
    const triedAnswers: number[] = [];
    const started = Date.now();
    let disputeRetried = false;
    let mcqRetried = false;
    let written = 0;
    // Bài luyện dấu thanh: chữ bỏ dấu sau ô đã cho biết ô là chữ nào → không cần lượt kiểm "suy ra được" (PR #32); thay bằng lượt kiểm nghĩa.
    // Chỉnh dấu lại trên bản sao (bài dự phòng từ lỗi mềm có thể chưa qua bước này), câu vô nghĩa thì bỏ cả câu, bỏ hết thì báo lý do.
    const tones = input.requested_type === "FILL_BLANK" && input.content_language === "vi" ? practisedTones(input) : [];
    // Bài chính tả âm đầu (ch/tr, s/x) cũng qua lượt kiểm nghĩa (tester 21/12: "Con trèo đang ngủ", "con trò").
    const letters = input.requested_type === "FILL_BLANK" && !tones.length && letterLesson(input);
    // Bài luyện vần ("Vần ao, au"): ô phải là chữ mang vần, cũng qua lượt kiểm nghĩa.
    const rhymes = input.requested_type === "FILL_BLANK" && !tones.length ? lessonRhymes(input) : [];
    const bankLetters = letters ? bankInitials(input) : [];
    // Bài luyện dấu, âm đầu, vần: khung từ in sẵn đúng cái em phải chọn, và các bài này đã có lượt kiểm nghĩa riêng.
    const story = needsStoryCheck(input) && !tones.length && !letters && !rhymes.length && !gapLesson(input) && !proofreads(input);
    const checkedStory = new WeakSet<Activity>();
    /** Bài đã qua lượt kiểm truyện (bài điền có thể được thêm khung từ), hoặc phần không ai trả lời được. */
    const settle = async (a: Activity): Promise<Activity | { missing: string }> => {
        if (!story || checkedStory.has(a)) return a;
        const found = await unseenStory(a, usage, signal);
        const out = !found ? a : a.type === "FILL_BLANK" ? await rescueStoryBlanks(a, found.blanks, input.content_language, usage, signal) : null;
        if (!out) return { missing: found!.missing };
        checkedStory.add(out);
        if (out !== a) checkedBlanks.add(out);
        return out;
    };
    const checkTone = async (a: Activity): Promise<{ activity: Activity } | { error: string }> => {
        const content = structuredClone(a.content) as { text: string; blanks: { answers: string[]; caseSensitive: boolean }[]; explanation?: unknown };
        const problem = tones.length ? fitToneLesson(content, tones, input.content_language) : rhymes.length ? fitRhymeLesson(content, rhymes) : null;
        if (problem) return { error: problem };
        const sure = letters ? bankedBlanks(content.text, content.blanks, bankLetters) : new Set<number>();
        // Có kho thì ô để trống âm khác âm đang luyện ("kể {{4}}uyện" trong bài c/k), hay một nửa âm khác ("{{3}}hữ cái" đáp án "c"), cũng là câu hỏng.
        const stray = bankLetters.length ? content.blanks.flatMap((b, i) => {
            const answer = b.answers[0] ?? "", x = answer.trim().toLowerCase();
            const rest = new RegExp(`\\{\\{${i + 1}\\}\\}(\\p{L}+)`, "u").exec(content.text)?.[1];
            return bankLetters.includes(x) && (!rest || initialOf(x + rest) === x) ? [] : [{ n: i + 1, answer, better: "" }];
        }) : [];
        const judged = sure.size === content.blanks.length ? [] : (await oddToneBlanks(content, usage, signal)).filter((v) => !sure.has(v.n));
        const odd = [...stray, ...judged.filter((v) => !stray.some((s) => s.n === v.n))];
        const left = odd.length ? dropSentences(content, odd.map((v) => v.n)) : content;
        const kept = odd.length && bankLetters.length ? refillLetters(left ?? { text: "", blanks: [] }, bankLetters, content.blanks.length) : left;
        if (!kept) return { error: `no sentence makes sense with its answer (${odd.map((v) => `"${v.answer}" does not fit${v.better ? `, "${v.better}" would` : ""}`).join("; ")}); write natural sentences in which each blanked word is the right word in that place` };
        const explanation = tones.length ? toneExplanation(kept, tones, input.content_language) : kept === content ? content.explanation : letterExplanation(kept);
        const fixed = { ...a, content: { ...content, ...kept, explanation } };
        // Bài âm đầu còn đi tiếp lượt kiểm "suy ra được" bên dưới (ô cả chữ "Con {{1}} gặm cỏ" thì "bò" cũng đúng).
        if (tones.length) checkedBlanks.add(fixed);
        return { activity: fixed };
    };
    for (let attempt = 1; attempt <= last; attempt++) {
        signal.throwIfAborted();
        // Thử lại kèm chính output sai: model sửa đúng chỗ hỏng thay vì viết lại từ đầu rồi lặp lỗi cũ (eval live 2026-11-23).
        const retry: LlmMessage[] = attempt === 1 ? [] : [
            ...(lastOutput ? [{ role: "assistant" as const, content: lastOutput }] : []),
            { role: "user", content: `That output is invalid: ${lastError}. Fix this problem and return the full corrected JSON object only.` },
        ];
        const result = await streamChat({
            purpose: "activity-generate",
            messages: [...messages, ...retry],
            thinking: false,
            temperature: 0.4,
            // PASSAGE chép cả bài đọc + tới 15 câu con, FLASHCARD tới 60 thẻ kèm phiên âm và câu ví dụ: có thể vượt 3000 token.
            // Bài điền thường dưới 1000 token; model lan man (đo 09/12: bài chính tả 6000 token, 47 giây) thì dừng sớm.
            maxTokens: input.requested_type === "FILL_BLANK" ? 4000 : 6000,
            jsonMode: true,
            signal,
        }).catch((error: Error) => {
            // Bài sắp xếp chỉ bị nghi thứ tự vẫn dùng được: lượt soạn lại lỗi mạng hay hết giờ thì trả bài đó.
            if (!fallback || !doubtedOrder.has(fallback)) throw error;
            logger.warn({ reason: error.message }, "ORDER rewrite failed, doubted activity returned");
            return null;
        });
        if (!result) return { activity: displayActivityMath(fallback!), model, usage, thin: false };
        usage.promptTokens += result.usage.promptTokens;
        usage.completionTokens += result.usage.completionTokens;
        model = result.model;
        let activity: Activity;
        try {
            const raw = parseJson(result.content);
            // Luật "no_content" chỉ dành cho tài liệu không có gì để dạy; không có tài liệu mà model vẫn trả (web prod 08/12, chủ đề phép nhân,
            // 1/15 lượt) thì làm lại 1 lần, vẫn vậy mới 422.
            if (attempt === 1 && (raw as { unusable?: unknown } | null)?.unusable === "no_content" && !scrubSource(input.source?.text)?.trim()) {
                throw new Error('there is no source_text, so "no_content" does not apply: write the activity about the topic and instructions using basic, widely accepted knowledge');
            }
            throwIfUnusable(raw, usage);
            if (attempt === 1) checkTopicRead(input.topic, raw);
            activity = toActivity(input, raw);
        } catch (error) {
            if (fallback) {
                logger.warn({ type: input.requested_type, reason: (error as Error).message }, "retry failed, first usable activity returned");
                // Bài dự phòng trùng câu đã có trong ngân hàng đề (`avoid`) thì bài lỗi mềm của lượt này còn dùng được hơn (eval 13/12).
                const softError = error as { soft?: boolean; activity?: Activity };
                // Bài dự phòng là bài ghép cặp đã bỏ cặp trùng mà còn lỗi khác (lastError là lời nhắn của chính nó) hay chỉ còn 2 cặp: lượt làm lại chỉ lỗi mềm
                // thì dùng được hơn; chỉ thiếu cặp thì giữ (lượt làm lại có thể bỏ nhiều cặp hơn hay mang lỗi mới, review 24/12).
                const repaired = repairedPairs.get(fallback.content);
                // Câu trắc nghiệm đã bị cắt lựa chọn (mất cả lời giải) cũng vậy: lượt làm lại đủ lựa chọn mà chỉ lỗi mềm thì hơn, bước kiểm bên dưới xét tiếp.
                const trimmed = fallbackSoft && checkedMcq.has(fallback);
                // Lượt làm lại chỉ lệch độ dài bài đọc thì hơn bài dự phòng có lỗi khác; cả hai chỉ lệch độ dài thì lấy lượt gần số giáo viên dặn hơn (review 28/12).
                const off = (a: Activity) => Math.abs(passageLength(a.content) - (passageWords(input)?.aim ?? 0));
                const nearer = !!softError.activity && onlyLength((error as Error).message) && (!fallbackOffLength || off(softError.activity) < off(fallback));
                // Đề nói hỏi về tranh không có thì em không trả lời được: lượt làm lại chỉ lỗi mềm khác thì hơn.
                // Câu đọc to còn chữ số thì máy chấm phát âm không so được: lượt viết bằng chữ mà bị chê "không có trong tài liệu" ("9th" → "ninth") vẫn hơn (review 28/12).
                const weak = trimmed || (fallback.type === "SPEAKING" && /^write every number/.test(lastError)) || nearer || (fallback.type === "TALK" && /no picture comes with it/.test(lastError)) || /asked for the question type/.test(lastError) || (checkedMatch.has(fallback) && !cleanMatch.has(fallback)) || (repaired && (repaired.clash || lastError !== repaired.note || (fallback.content.pairs as unknown[]).length <= 2));
                // Bài ghép cặp đã biết là nối chéo được mà không bỏ bớt được cặp nào: cũng vậy.
                // Lượt làm lại còn nguyên cặp nối chéo thì không hơn bài đã bỏ cặp.
                const worse = !!repaired && !!softError.activity && !!repairedPairs.get(softError.activity.content)?.clash;
                activity = (fallbackBanked || weak) && !worse && softError.soft && softError.activity ? softError.activity : fallback;
            } else {
                if (error instanceof AiActionError) throw error;
                const softError = error as { soft?: boolean; activity?: Activity };
                if (!(attempt === last && softError.soft && softError.activity)) {
                    lastError = (error as Error).message;
                    // Lượt đọc sai chủ đề không tính vào số lượt làm lại: lượt sau hỏng chỗ khác vẫn còn một lần sửa.
                    const { fresh } = error as { fresh?: boolean };
                    if (fresh) last++;
                    lastOutput = fresh ? "" : result.content;
                    if (softError.soft && softError.activity && !fallback) [fallback, fallbackSoft, fallbackOffLength] = [softError.activity, true, onlyLength(lastError)];
                    continue;
                }
                logger.warn({ type: input.requested_type, reason: (error as Error).message }, "activity language still off after retry, returned anyway");
                activity = softError.activity;
            }
        }
        if (activity.type === "FILL_BLANK") written = Math.max(written, (activity.content.blanks as unknown[]).length);
        // Lặp câu vừa sinh cho cùng đề (web prod 08/12): làm lại 1 lần, lần 2 vẫn lặp thì vẫn trả bài.
        // Bài điền có ô học sinh không suy ra được (prod 09/12) → làm lại; lượt cuối điền sẵn các ô sửa được.
        // Đặt trước bước kiểm trùng để bài nào giữ làm dự phòng cũng đã qua kiểm; bài dự phòng chưa kiểm thì kiểm lúc dùng.
        if (activity.type === "FILL_BLANK" && (tones.length || letters || rhymes.length) && !checkedBlanks.has(activity)) {
            const checked = await checkTone(activity);
            if ("activity" in checked) activity = checked.activity;
            else if (attempt < last) {
                lastError = checked.error;
                lastOutput = result.content;
                continue;
            } else {
                // Lượt cuối hỏng: bài dự phòng (lượt trước, có thể chưa qua kiểm) kiểm lại, dùng được thì trả.
                const backup = fallback && fallback !== activity ? (checkedBlanks.has(fallback) ? { activity: fallback } : await checkTone(fallback)) : null;
                if (backup && "activity" in backup) activity = backup.activity;
                else throw Object.assign(new AiActionError(422, { error: GENERATION_INVALID }, "spelling sentences make no sense after retry"), { usage });
            }
        }
        const blankCount = (a: Activity) => (a.type === "FILL_BLANK" ? (a.content.blanks as unknown[]).length : 0);
        const drafted = blankCount(activity);
        // Bài sửa viết hoa, dấu câu: printProof đã kiểm từng dòng; bỏ hay điền sẵn một ô như bài thường thì vỡ danh sách (review 28/12).
        // Có ảnh chung: ô có thể điền theo ảnh mà lượt kiểm không thấy ảnh (nó sẽ coi ô là "đổi chỗ được" rồi điền sẵn).
        if (activity.type === "FILL_BLANK" && !checkedBlanks.has(activity) && !proofreads(input) && !hasPicture(activity.content)) {
            let fill = activity.content as { text: string; blanks: { answers: string[]; caseSensitive: boolean }[] };
            // Phán của lượt kiểm đứng trước: ô vừa "đổi chỗ được" vừa "đáp án sai" phải giữ "sai" (repairBlanks không điền sẵn đáp án sai).
            const checkBlanks = async () => {
                const sure = letters ? bankedBlanks(fill.text, fill.blanks, bankLetters) : new Set<number>();
                const checked = sure.size === fill.blanks.length ? [] : (await undeterminedBlanks(activity, input, usage, signal)).filter((v) => !sure.has(v.n));
                return [...checked, ...listedBlanks(fill.text, fill.blanks).filter((x) => !checked.some((v) => v.n === x.n))];
            };
            let loose = await checkBlanks();
            // Môn ngôn ngữ, hết lượt soạn lại mà không quá nửa số ô sai ("a tired stomach-ache"): bỏ câu có ô đó rồi kiểm lại, thay vì bỏ cả bài (sách Fun for Movers 26/12: 5/45 bài điền 422 kiểu này → 0/46).
            // Bài toán thì câu sau tính theo câu trước nên không bỏ; bài âm đầu có kho thì thay câu ở bước dưới.
            const bad = loose.filter((v) => v.verdict === "wrong").map((v) => v.n);
            if (bad.length && bad.length * 2 <= fill.blanks.length && subjectKind(input.subject) === "language" && !bankLetters.length && (attempt >= last || activity === fallback)
                && !(fallback && fallback !== activity && checkedBlanks.has(fallback))) {
                const kept = dropSentences(fill, bad);
                // Câu bỏ đi có khi chứa cả ô đúng: còn dưới nửa số ô thì coi như hỏng.
                if (kept && kept.blanks.length * 2 >= fill.blanks.length) {
                    logger.warn({ loose }, "FILL_BLANK sentences with a wrong answer dropped");
                    // Lời giải viết cho cả câu đã bỏ → bỏ luôn như câu TFNG.
                    const trimmed = { ...activity, content: { ...activity.content, ...kept, explanation: null } };
                    if (activity === fallback) fallback = trimmed;
                    activity = trimmed;
                    fill = kept;
                    loose = await checkBlanks();
                }
            }
            checkedBlanks.add(activity);
            // Môn ngôn ngữ, chỉ có ô chữ mơ hồ ("He {{1}} a present"): thử khung từ trước, giữ được đủ ô. Điền sẵn gần hết ô rồi mới kiểm truyện thì còn một ô,
            // không dựng được khung nữa → 422 oan (review 26/12). Ô số thì điền sẵn trước; hai ô trong một danh sách ("{{1}} and {{2}}") có khung vẫn đổi chỗ được nên để bước dưới lo.
            const nums = loose.filter((v) => isNumberBlank(activity.content, v.n)).map((v) => v.n);
            const start = nums.length ? fillInBlanks(activity.content, nums) : activity.content;
            const box = story && start && loose.length > nums.length && !listedBlanks(fill.text, fill.blanks).length && loose.every((v) => v.verdict === "open" || v.verdict === "given") ? withWordBox(start, input.content_language) : null;
            const boxed = box ? await settle({ ...activity, content: box }) : null;
            if (loose.length && bankLetters.length) {
                // Bài âm đầu có kho: thay câu bị nghi bằng cụm chắc đúng, khỏi làm lại hay 422.
                const fixed = refillLetters(dropSentences(fill, loose.map((v) => v.n)) ?? { text: "", blanks: [] }, bankLetters, fill.blanks.length);
                activity = { ...activity, content: { ...activity.content, ...fixed, explanation: letterExplanation(fixed) } };
                checkedBlanks.add(activity);
            } else if (boxed && !("missing" in boxed)) {
                checkedBlanks.add(boxed);
                activity = boxed;
            } else if (loose.length) {
                const repaired = repairBlanks(activity.content, loose);
                // Ô điền sẵn có thể là số mà ô còn lại tính theo ("đứng ở vạch [1] … dừng ở [2]": chưa biết ô 1 thì lượt kiểm không tính được ô 2):
                // kiểm lại bản đã điền, còn ô sai thì bỏ bản đó (review 24/12). Chỉ điền mục danh sách ("swap") thì không có số mới để tính theo: khỏi kiểm lại.
                const refilled = loose.some((v) => v.verdict === "given" || v.verdict === "open");
                const after = repaired && refilled ? (await undeterminedBlanks({ ...activity, content: repaired }, input, usage, signal)).filter((v) => v.verdict === "wrong") : [];
                const fixed = repaired && !after.length ? { ...activity, content: repaired } : null;
                if (fixed) checkedBlanks.add(fixed);
                const wrong = loose.filter((v) => v.verdict === "wrong");
                const blanksOf = (a: Activity | null | undefined) => (a ? (a.content.blanks as unknown[]).length : 0);
                const kept: Activity | null = fallback && fallback !== activity && fallbackSoft && checkedBlanks.has(fallback) && blanksOf(fallback) > blanksOf(fixed) ? fallback : null;
                if (activity !== fallback && attempt < last) {
                    // Ô chữ "open" (vị trí, màu… không có tranh) cần manh mối trong câu, không phải thêm số liệu như ô số.
                    const vague = loose.filter((v) => v.verdict === "open" && !isNumberBlank(activity.content, v.n));
                    const unclear = loose.filter((v) => (v.verdict === "given" || v.verdict === "open") && !vague.includes(v));
                    const dialogue = listeningScriptRule(input.source?.text) ? "; in a dialogue keep the line that says or spells each name, number or fact, and put its blank in another sentence that asks for it again" : "";
                    const swapped = loose.filter((v) => v.verdict === "swap");
                    const count = (activity.content.blanks as unknown[]).length;
                    const blanks = activity.content.blanks as { answers: string[] }[];
                    lastError = [
                        unclear.length ? `the learner cannot work out blank ${unclear.map((b) => b.n).join(", ")} (${unclear.map((b) => `${b.n}: ${b.verdict}, ${b.why}`).join("; ")}); write every number and fact the problem gives in the text, and keep ${count} blanks by blanking only results the learner works out from them (a sum, a difference, a product, a word from the lesson)${dialogue}` : "",
                        vague.length ? `blank ${vague.map((b) => b.n).join(", ")} could be several different words (${vague.map((b) => `${b.n}: ${b.why}`).join("; ")}); give each of these sentences a clue that only its answer fits, such as what the thing is doing or what it is for, never the answer in other words (no "inside", "on top" or "below" for a place), and keep ${count} blanks${dialogue}` : "",
                        swapped.length ? `blank ${swapped.map((v) => `${v.n} and the next blank`).join(", ")} are items of one list, so the learner may write them in either order and be marked wrong; blank only one item of each list, or give each blank a clue that fits only its answer, and keep ${count} blanks` : "",
                        wrong.length ? `the answer of blank ${wrong.map((b) => `${b.n} is "${blanks[b.n - 1]?.answers[0]}" but the text gives ${b.answer || "another value"} (${b.why})`).join("; ")}; recompute it and make the answers and the explanation agree` : "",
                        after.length ? `once the blanks the learner cannot work out are written in, ${after.map((b) => `the answer "${(repaired!.blanks as { answers: string[] }[])[b.n - 1]?.answers[0]}" is wrong: the text gives ${b.answer || "another value"} (${b.why})`).join("; ")}; recompute it` : "",
                    ].filter(Boolean).join("; also ");
                    lastOutput = result.content;
                    if (fixed && (!fallback || fallbackSoft)) [fallback, fallbackSoft] = [kept ?? fixed, true];
                    continue;
                }
                // Lượt làm lại còn ít ô hơn lượt trước (cả hai đã qua kiểm) → lấy bản nhiều ô hơn.
                if (fixed) activity = kept ?? fixed;
                else if (wrong.length || after.length) {
                    // Không bao giờ trả đáp án đã biết là sai: dùng bài dự phòng đã qua kiểm, không có thì 422.
                    if (fallback && fallback !== activity && checkedBlanks.has(fallback)) activity = fallback;
                    else {
                        logger.warn({ loose, after }, "FILL_BLANK answer still miscalculated after retry");
                        throw Object.assign(new AiActionError(422, { error: GENERATION_INVALID }, "fill-in answer miscalculated after retry"), { usage });
                    }
                } else logger.warn({ loose }, "FILL_BLANK still has blanks the learner cannot work out after retry");
            }
        }
        if (activity.type === "NUMERIC" && solvedAgain(input) && !checkedNumber.has(activity)) {
            const off = await wrongNumber(activity.content, input, usage, signal);
            checkedNumber.add(activity);
            if (off) {
                logger.warn({ attempt, answer: activity.content.answer, off }, "NUMERIC answer disputed");
                if (attempt < last) {
                    lastError = off.result === null
                        ? `the question has no single answer (${off.why}); write a question that gives every value it needs and does not contradict itself, then make answer, answer_expression and explanation agree`
                        : `working the question out again gives ${off.result}, but answer is ${String(activity.content.answer)}; solve it once more from the start (when it counts things, list every one of them), then make answer, answer_expression and explanation agree`;
                    if (activity === fallback) fallback = undefined;
                    else lastOutput = result.content;
                    continue;
                }
                // Không trả đáp số đã biết là sai: dùng bài dự phòng nếu nó qua được lượt kiểm, không có thì 422.
                if (fallback && fallback !== activity && (checkedNumber.has(fallback) || !(await wrongNumber(fallback.content, input, usage, signal)))) activity = fallback;
                else throw Object.assign(new AiActionError(422, { error: GENERATION_INVALID }, "NUMERIC answer still wrong after retry"), { usage });
            }
        }
        if (activity.type === "PASSAGE" && solvable(input.subject)) {
            const offFills = async ({ content }: Activity) => {
                const passage = (content.blocks as { markdown: string }[]).map((b) => b.markdown).join("\n\n");
                return (await Promise.all(computedFills(content, passage, input.content_language).map(async (q) => {
                    const prompt = [{ type: "TEXT", markdown: `${passage}\n\n${q.prompt}` }];
                    const wrong = await wrongNumber({ prompt, answer: q.value, tolerance: 0, unit: null }, input, usage, signal);
                    return wrong ? [{ ...q, ...wrong }] : [];
                }))).flat();
            };
            const off = await offFills(activity);
            if (off.length) {
                logger.warn({ attempt, off }, "PASSAGE computed answer disputed");
                // Không trả đáp số đã biết là sai: bỏ câu đó như câu TFNG lệch (lời giải viết cho cả câu đã bỏ; thiếu số câu giáo viên đòi thì 422 — BE L2).
                const questions = (activity.content.questions as { id: string }[]).filter((q) => !off.some((x) => x.id === q.id)).map((q, i) => ({ ...q, id: `q${i + 1}` }));
                const dropped = { ...activity, content: { ...activity.content, questions, explanation: null } };
                const droppable = questions.length > 0 && !contentProblem(input, dropped.type, dropped.title, dropped.content);
                // Quá nửa hạn chờ mà bỏ câu được thì khỏi soạn lại, kẻo hết giờ.
                if (attempt < last && (!droppable || Date.now() - started < config.chat.activityGenerateDeadlineMs / 2)) {
                    lastError = `${off.map((q) => `question ${q.id} ("${q.prompt.slice(0, 150)}"): ${q.result === null ? `it has no single answer (${q.why})` : `working it out again gives ${q.result}, not ${q.value}`}`).join("; ")}. Solve each of them once more from the passage, or ask for a number or word printed in the passage`;
                    if (activity === fallback) fallback = undefined;
                    else lastOutput = result.content;
                    continue;
                }
                if (droppable) activity = dropped;
                else if (fallback && fallback !== activity && !(await offFills(fallback)).length) activity = fallback;
                else throw Object.assign(new AiActionError(422, { error: GENERATION_INVALID }, "PASSAGE computed answers still wrong after retry"), { usage });
            }
        }
        // Hỏi về truyện học sinh không thấy: bài điền thì thêm khung từ, dạng khác thì làm lại; lượt cuối vẫn vậy thì dùng bài dự phòng, không có thì 422
        // (câu không ai trả lời được). Sau bước kiểm bài điền để khung từ khớp các ô còn lại, trước bước kiểm lựa chọn để không tốn lượt đó.
        const settled = await settle(activity);
        // Điền sẵn bớt ô mà giáo viên dặn số ô: giữ làm bài dự phòng, soạn lại một lần.
        const short = !("missing" in settled) && blankCount(settled) < drafted && attempt < last && requestedCount(input.requested_type, teacherInstructions(input.instructions)) !== null;
        if ("missing" in settled || short) {
            if (activity === fallback) fallback = undefined;
            if (short && (!fallback || fallbackSoft)) [fallback, fallbackSoft] = [settled, true];
            lastError = `the learner has never seen the story or dialogue this is about, so ${"missing" in settled ? `it cannot be answered (${settled.missing})` : `${drafted - blankCount(settled)} of its blanks cannot be worked out; keep ${written} blanks`}. Do not repair it, write a new one: ${STORY_FIX[activity.type]}. This holds even when the topic asks for the story: then practise its words and sentence patterns`;
            if (attempt < last) {
                lastOutput = result.content;
                continue;
            }
            // Bài điền dự phòng phải đã qua bước kiểm ở trên.
            const backup = fallback && (activity.type !== "FILL_BLANK" || checkedBlanks.has(fallback)) ? await settle(fallback) : null;
            if (!backup || "missing" in backup) break;
            activity = fallback = backup;
        } else {
            if (activity === fallback) fallback = settled;
            activity = settled;
        }
        if (activity.type === "ORDER" && !settledOrder.has(activity)) {
            // Bài dùng được đang có trong tay: chỉ kiểm, soạn lại, nghĩ kỹ khi còn đủ giờ (nghĩ kỹ mất 19 giây ở giữa).
            const left = () => config.chat.activityGenerateDeadlineMs - (Date.now() - started) - 2000;
            // Bài dự phòng là bài đã bị nghi ở lượt trước: khỏi hỏi nhanh lần nữa.
            const doubt = doubtedOrder.get(activity) ?? (left() > 12_000 ? await orderIssue(activity, input, false, usage, signal, Math.min(QUICK_MS, left())) : undefined);
            if (doubt && attempt < last && activity !== fallback && left() > 25_000) {
                doubtedOrder.set(activity, doubt);
                lastError = `the app accepts only one order, but ${doubt.why}. Write the items again so that exactly one order is right: give each item its date or what it needs from the step before, join two steps that could change places into one item (or leave one out), and leave out rules and remarks that are not steps`;
                lastOutput = result.content;
                if (!fallback) [fallback, fallbackSoft] = [activity, true];
                continue;
            }
            const sure = doubt && left() > 10_000 ? await orderIssue(activity, input, true, usage, signal, Math.min(ORDER_THINK_MS, left())) : undefined;
            const before = activity.content.items as OrderItem[];
            const items = doubt && sure && repairOrder(before, doubt, sure);
            // Lời giải viết cho thứ tự cũ → bỏ.
            const fixed = items && { ...activity, content: { ...activity.content, items: items.map((it, i) => ({ ...it, id: `w${i + 1}` })), explanation: null } };
            // Chỉ đổi thứ tự thì số mục giáo viên dặn vẫn đếm theo bản trước khi ghép chữ lặp.
            if (fixed && items.length === before.length) writtenItems.set(fixed.content, writtenItems.get(activity.content) ?? before.length);
            // Giáo viên dặn số bước, hay tên bài ghi số bước ("5 bước rửa tay") thì không bớt mục.
            const counted = fixed && items.length !== before.length && (activity.title.toLowerCase().match(/\p{L}+|\d+/gu) ?? []).some((w) => (NUMBER_WORDS[w] ?? Number(w)) === before.length);
            const remains = fixed && contentProblem(input, fixed.type, fixed.title, fixed.content);
            const usable = fixed && !counted && (!remains || remains.message.startsWith(TITLE_LEAK));
            if (doubt) logger.warn({ why: (sure ?? doubt).why, repaired: !!usable }, "ORDER still disputed after retry");
            if (usable) {
                if (activity === fallback) fallback = fixed;
                activity = fixed;
            }
            settledOrder.add(activity);
        }
        // Trắc nghiệm có lựa chọn cũng đúng mà không đánh dấu, hay đánh dấu sai → làm lại; lượt cuối bỏ các lựa chọn còn lệch. Trước bước kiểm trùng như bài điền.
        if (activity.type === "MCQ" && !checkedMcq.has(activity)) {
            const disputes = await disputedOptions(activity.content, input, usage, signal);
            checkedMcq.add(activity);
            if (disputes.length) {
                const options = activity.content.options as McqOption[];
                const kept = options.filter((o) => !disputes.some((d) => d.id === o.id));
                // Bỏ xong vẫn phải là câu trắc nghiệm: còn lựa chọn sai và lựa chọn đúng (câu nhiều đáp án không tụt còn một). Lời giải viết cho cả lựa chọn đã bỏ → bỏ luôn như câu TFNG.
                const right = (os: McqOption[]) => os.filter((o) => o.correct).length;
                // Bài phải giải (Toán, khoa học): lượt kiểm tự giải ra đúng một lựa chọn khác → bản dự phòng đánh dấu lựa chọn đó.
                const rekey = solvable(input.subject) && !activity.content.multiple && disputes.length === 2 && right(disputes) === 1;
                const fixed = rekey ? { ...activity, content: { ...activity.content, options: options.map((o) => ({ ...o, correct: disputes.some((d) => d.id === o.id && !d.correct) })), explanation: null } }
                    : kept.some((o) => !o.correct) && right(kept) >= Math.min(2, right(options)) ? { ...activity, content: { ...activity.content, options: kept, explanation: null } } : null;
                if (fixed) {
                    checkedMcq.add(fixed);
                    checkedStory.add(fixed);
                }
                logger.warn({ attempt, disputes, droppable: !!fixed }, "MCQ options disputed");
                // Lượt 1 hỏng vì lỗi khác nên lượt 2 mới lộ câu mơ hồ không cứu được, lại không có bài dự phòng đã qua kiểm: cho thêm một lượt thay vì 422 (đo 26/12: 3/90 câu đều kiểu này).
                const safe = fallback && fallback !== activity && checkedMcq.has(fallback);
                if (attempt === 2 && !fixed && (!mcqRetried || solvable(input.subject)) && !safe && Date.now() - started < config.chat.activityGenerateDeadlineMs / 2) last = 3;
                mcqRetried = true;
                if (attempt < last) {
                    const list = (ds: typeof disputes) => ds.map((d) => `"${d.text}" (${d.why})`).join(", ");
                    const [also, wrong] = [disputes.filter((d) => !d.correct), disputes.filter((d) => d.correct)];
                    // Đổi lựa chọn không cứu được "Câu nào có từ chỉ sự vật?" (câu nào cũng có, 26/12: 2/2 lượt làm lại hỏng y như cũ): phải đổi cách hỏi.
                    const cure = activity.content.multiple
                        ? "mark every option that is right as correct and make the explanation agree"
                        : fixed
                          ? "keep the question and replace each of these options with one that is clearly not an answer to it"
                          : "nearly everything is an answer to this question, so changing options does not help: ask it another way, for example give one short sentence and ask which single WORD of it is the answer, with words of that sentence as options";
                    // Không dặn "chỉ một lựa chọn đúng": model viết luôn đáp án vào đề (đo 26/12).
                    const remark = activity.content.multiple
                        ? "mark exactly the options that answer it (write them in if none does)"
                        : also.length === 1
                          ? "mark the option that answers it"
                          : also.length
                            ? "mark one of them and replace the others with options that are clearly wrong"
                            : "write the right answer as one of the options and mark only it (when nothing can be right because the question itself states something untrue, ask a different, true question)";
                    lastError = wrong.length
                        ? `the option marked correct, ${list(wrong)}, does not answer the question${also.length ? `, but ${list(also)} could` : ""}; work the question out again, ${remark}, and make the explanation agree`
                        : `a learner could also pick ${list(also)} and be right, but it is marked wrong; ${cure}. Do not write the answer or a hint of it into the question`;
                    // "My bag is ___." (màu nào cũng được): giáo viên dặn điền chỗ trống thì "hỏi cách khác" làm lại vẫn hỏng → 422 (prod 26/12). Phải nêu
                    // đúng từ đáp án và câu mẫu, dặn chung "thêm câu cho biết tình huống" thì model chép lại y câu cũ (14/72 câu 422).
                    if (!fixed && !wrong.length && !activity.content.multiple && GAP.test((activity.content.prompt as { markdown: string }[]).map((b) => b.markdown).join(" "))) {
                        const answer = options.find((o) => o.correct)!.text;
                        lastError = `the learner sees only the question, never the source text or a picture, so nothing tells "${answer}" apart from ${also.map((d) => `"${d.text}"`).join(", ")}. Keep the gap and the options, and begin the prompt with a new sentence that tells the situation without the word "${answer}" (for the answer "in": "The cat is asleep inside the box."; for the answer "yellow": "My bag has the colour of a ripe banana."). An emoji or "Look at ..." does not tell it`;
                    }
                    // Bài bị chấm hỏng là bài dự phòng (output lượt này hỏng) thì lastOutput vẫn là output của chính nó.
                    if (activity !== fallback) lastOutput = result.content;
                    // Có bản đã bỏ lựa chọn thì đang ở lượt 1 (lượt 2 chỉ tới đây khi không bỏ được) nên chưa có bài dự phòng nào khác.
                    if (fixed) [fallback, fallbackSoft] = [fixed, true];
                    // Bài dự phòng chính là bài vừa bị chấm hỏng: lượt 3 hỏng thì cũng không được trả lại nó.
                    else if (fallback === activity) fallback = undefined;
                    continue;
                }
                // Không trả câu đã biết là chấm sai em làm đúng: dùng bài dự phòng qua được bước kiểm (lỗi mềm lượt trước thì chưa kiểm: kiểm lúc này), không có thì 422.
                if (fixed) activity = fixed;
                else if (fallback && fallback !== activity && (checkedMcq.has(fallback) || (!("missing" in (await settle(fallback))) && !(await disputedOptions(fallback.content, input, usage, signal)).length))) activity = fallback;
                else {
                    lastOutput = result.content;
                    lastError = "MCQ options still disputed after retry";
                    break;
                }
            }
        }
        // Hội thoại: bỏ lựa chọn "sai" mà cũng đáp đúng; lượt chỉ còn một lựa chọn thì làm lại một lần, lượt cuối giữ nguyên lượt đó.
        // Có ảnh: câu hỏi có thể về điều trong ảnh ("What colour is the car?"), lượt kiểm không thấy ảnh sẽ bỏ nhầm câu đáp đúng.
        if (activity.type === "DIALOGUE" && !checkedDialogue.has(activity) && !hasPicture(activity.content)) {
            checkedDialogue.add(activity);
            const disputes = await disputedReplies(activity.content, input, usage, signal);
            if (disputes.length) {
                const turns = activity.content.turns as { id: string; options: McqOption[] }[];
                const left = (t: { id: string; options: McqOption[] }) => t.options.length - disputes.filter((d) => d.turn === t.id).length;
                const dropped = disputes.filter((d) => left(turns.find((t) => t.id === d.turn)!) >= 2);
                // Lời giải là chuỗi bắt buộc: bỏ các câu nhắc lựa chọn đã bỏ, bỏ hết thì giữ nguyên.
                const told = String(activity.content.explanation).split(/(?<=[.!?])\s+/).filter((x) => !dropped.some((d) => x.toLowerCase().includes(d.text.toLowerCase())));
                const fixed: Activity = { ...activity, content: { ...activity.content, explanation: told.length ? told.join(" ") : activity.content.explanation, turns: turns.map((t) => (left(t) >= 2 ? { ...t, options: t.options.filter((o) => !dropped.some((d) => d.turn === t.id && d.id === o.id)) } : t)) } };
                checkedDialogue.add(fixed);
                const stuck = disputes.filter((d) => left(turns.find((t) => t.id === d.turn)!) < 2);
                logger.warn({ attempt, disputes: disputes.map((d) => ({ turn: d.turn, text: d.text, why: d.why })), stuck: stuck.length }, "DIALOGUE replies disputed");
                if (stuck.length && attempt < last && !mcqRetried) {
                    mcqRetried = true;
                    lastError = `in the STUDENT turns, a learner could also pick ${stuck.map((d) => `"${d.text}" (${d.why})`).join(", ")} and be right, but it is marked wrong. Replace each with a reply that clearly does not fit what the partner just said (it answers a different question), and give that turn 3 options`;
                    if (activity !== fallback) lastOutput = result.content;
                    if (!fallback || fallbackSoft) [fallback, fallbackSoft] = [fixed, true];
                    continue;
                }
                activity = fixed;
            }
        }
        // Bài ghép cặp có các cặp nối chéo vẫn đúng hay có cặp sai → làm lại; lượt cuối giữ mỗi nhóm một cặp, bỏ cặp sai. Còn dưới 2 cặp, hay giáo viên dặn đúng số cặp, thì trả nguyên.
        if (activity.type === "MATCH" && !checkedMatch.has(activity)) {
            const { crossed, untrue, keep } = await crossedPairs(activity.content, activity.title, input, usage, signal);
            checkedMatch.add(activity);
            if (crossed.length || untrue.length) {
                const pairs = activity.content.pairs as { left: string; right: string }[];
                const kept = pairs.filter((_, i) => keep.includes(i));
                const explanation = pairsExplanation(kept, String(activity.content.explanation), pairs.filter((p) => !kept.includes(p)), input.content_language === "vi");
                const fixed = kept.length >= 2 && requestedCount("MATCH", input.instructions) === null ? { ...activity, content: { ...activity.content, pairs: kept, explanation } } : null;
                if (fixed) for (const set of [checkedMatch, cleanMatch]) set.add(fixed);
                const name = (i: number) => `"${pairs[i]!.left}" – "${pairs[i]!.right}"`;
                logger.warn({ attempt, crossed: crossed.map((g) => g.map(name)), untrue: untrue.map(name) }, "MATCH pairs can be crossed or are not true");
                if (activity !== fallback && attempt < last && Date.now() - started < config.chat.activityGenerateDeadlineMs / 2) {
                    lastError = [
                        crossed.length ? `${crossed.map((g) => g.map(name).join(" and ")).join("; ")}: these pairs can be crossed and are still true, so a learner who joins them the other way is marked wrong. Make each right item true for only one left item. When the topic sorts things into a few groups, do not write the group on the right (nor the same group in other words): pair each thing with what only it does, is used for or means ("lục lạp" – "nơi quang hợp", "thành tế bào" – "lớp vỏ cứng giữ hình dạng")` : "",
                        untrue.length ? `${untrue.map(name).join("; ")}: a careful teacher would not accept this pair; correct it or replace it with a pair you are sure of` : "",
                    ].filter(Boolean).join(". Also ");
                    lastOutput = result.content;
                    if (!fallback || fallbackSoft) [fallback, fallbackSoft] = [fixed ?? activity, true];
                    continue;
                }
                // Bài lượt trước đã bỏ hết cặp nối chéo mà còn nhiều cặp hơn (hay lượt này không bỏ được) thì lấy bài đó.
                const pairCount = (a: Activity) => (a.content.pairs as unknown[]).length;
                activity = fallback && cleanMatch.has(fallback) && (!fixed || pairCount(fallback) > pairCount(fixed)) ? fallback : fixed ?? activity;
            }
        }
        const fresh = activity !== fallback;
        const question = questionOf(activity);
        const answer = answerOf(activity);
        // Lượt 1 và 2 đều kiểm (đo 09/12: làm lại vì trùng câu thì lượt 2 hay ra câu mới mà trùng đáp số); còn trùng ở lượt 2 thì có lượt 3.
        const check = fresh && attempt <= 2;
        // Câu trong `avoid` (ngân hàng đề thi) tính như câu đã viết; BE cắt đề dài ở 200 ký tự nên đề dài so phần đầu.
        const banked = (input.avoid ?? []).map((q) => ({ summary: q, question: q, answer: null }));
        const repeated = check && question !== null
            ? [...recent, ...banked].find((r) => r.question !== null && (sameQuestion(r.question, question) || (r.question.length >= 150 && plainText(question).startsWith(plainText(r.question)))))
            : undefined;
        // Ngân hàng đề thi còn cấm cùng ý viết lại (BE 12/12 mục 7); so phần đầu vì BE cắt đề ở 200 ký tự.
        const sameIdeaAs = check && question !== null && !repeated ? banked.find((r) => sameIdea(r.question, question.slice(0, 200))) : undefined;
        // Cùng đáp số với câu trước của job (prod 09/12: 3/5 câu cộng có nhớ cùng ra 83, cùng bộ lựa chọn 73/82/93/83).
        const sameAnswer = check && !repeated && !sameIdeaAs && answer !== null ? recent.find((r) => r.answer !== null && Math.abs(r.answer - answer) < 1e-9) : undefined;
        if (repeated || sameIdeaAs || sameAnswer) {
            if (answer !== null) triedAnswers.push(answer);
            last = Math.max(last, attempt + 1);
            const used = [...new Set([...recent.flatMap((r) => (r.answer === null ? [] : [r.answer])), ...triedAnswers])];
            lastError = repeated
                ? `it repeats a question already written for this lesson ("${(repeated.question ?? "").slice(0, 150)}"); write a different question with other numbers or another example`
                : sameIdeaAs
                  ? `it asks the same idea as a question already in this exam bank ("${sameIdeaAs.question.slice(0, 150)}"); ask about a different fact, skill or situation, not the same question reworded or with other numbers`
                  : `its answer ${answer} is already the answer of another question of this lesson (answers used: ${used.join(", ")}); choose other numbers so the answer is different, and rewrite the options and the explanation to match`;
            lastOutput = result.content;
            if (!fallback || fallbackSoft) [fallback, fallbackSoft, fallbackBanked] = [activity, false, !!sameIdeaAs || banked.some((b) => b === repeated)];
            continue;
        }
        // CODE_TEXT: chạy thật lời giải mẫu trên mọi test (hợp đồng V2: trả bài có lời giải sai là lỗi nặng nhất).
        const codeIssue = activity.type === "CODE_TEXT" ? await codeTextProblem(activity.content as unknown as Parameters<typeof codeTextProblem>[0], signal, attempt === last) : null;
        if (codeIssue) {
            lastError = codeIssue;
            lastOutput = result.content;
            continue;
        }
        const noDisputes = { tfng: [] as Awaited<ReturnType<typeof disputedTfng>>, mcq: [] as Awaited<ReturnType<typeof disputedReadingMcq>>, ids: [] as string[] };
        // Kiểm câu trắc nghiệm: môn phải giải (Toán, khoa học) mỗi câu tới ~35 giây (giải nhanh + giải có suy nghĩ), nên chỉ khi còn hơn nửa hạn chờ (review 02/01).
        const mcqTime = () => Date.now() - started < config.chat.activityGenerateDeadlineMs / 2;
        let disputes = activity.type === "PASSAGE" || activity.type === "LISTENING" ? await readingDisputes(activity, input, usage, signal, mcqTime()) : noDisputes;
        // Lượt đầu chỉ lệch độ dài mà câu nào cũng rõ: hơn lượt soạn lại phải bỏ câu, có khi thành 422 (review 28/12).
        if (disputes.ids.length && attempt >= last && fallback && fallback !== activity && fallbackOffLength && !(await readingDisputes(fallback, input, usage, signal, mcqTime())).ids.length) {
            logger.warn({ disputes }, "PASSAGE questions disputed after the length rewrite, first activity returned");
            activity = fallback;
            disputes = noDisputes;
        }
        const disputed = disputes.ids;
        if (disputed.length) {
            const text = activity.type === "LISTENING" ? "script" : "passage";
            lastError = [
                disputes.tfng.length ? `a careful reader gets a different answer for TFNG question ${disputes.tfng.map((d) => d.id).join(", ")}; rewrite each of these statements so the ${text} clearly gives its answer (FALSE only when the ${text} states the opposite, NOT_GIVEN when it does not say), or fix the answer` : "",
                // 26/12 (MCQ): thay lựa chọn lệch, đừng đổi câu hỏi sang "chọn câu đúng nhất" (vẫn mơ hồ).
                disputes.mcq.length ? `in multiple-choice question ${disputes.mcq.map((d) => `${d.id}: ${d.why}`).join("; ")}; change those options so exactly the marked ones are right by the ${text}, or fix which option is marked` : "",
            ].filter(Boolean).join("; also ");
            // Bài dự phòng (lượt trước) thì lastOutput vẫn là output của chính nó.
            if (activity !== fallback) lastOutput = result.content;
            if (attempt < last) continue;
            // Lần 2 vẫn lệch: bỏ câu đó (đáp án sai là lỗi nặng nhất, hợp đồng V2 trang 2); bỏ hết thì 422.
            const questions = (activity.content.questions as { id: string }[]).filter((q) => !disputed.includes(q.id));
            if (!questions.length) break;
            // Lời giải viết cho cả câu đã bỏ → bỏ luôn; kiểm lại số câu giáo viên đòi và luật đủ 3 đáp án TFNG (BE L2: sai thì 422).
            const dropped = { ...activity, content: { ...activity.content, questions, explanation: null } };
            const recheck = contentProblem(input, dropped.type, dropped.title, dropped.content);
            if (recheck) {
                // Trước khi 422: model sửa câu lệch thêm một lượt nếu các lượt trước chưa tốn nửa hạn chờ (eval 25/12: 2/14 bài IELTS 10 câu hỏng ở đây).
                if (!disputeRetried && Date.now() - started < config.chat.activityGenerateDeadlineMs / 2) {
                    logger.warn({ disputes, reason: recheck.message }, "PASSAGE questions still disputed and the passage fails the re-check after dropping, one more attempt");
                    disputeRetried = true;
                    last++;
                    if (activity === fallback) fallback = undefined;
                    continue;
                }
                lastError = `after dropping disputed questions: ${recheck.message}`;
                break;
            }
            logger.warn({ disputes }, "PASSAGE answers still disputed after retry, questions dropped");
            activity = dropped;
        }
        // Lượt thêm chỉ để cứu bài khỏi 422: bài còn lỗi contentProblem (vd model xoá câu lệch → thiếu câu, thiếu NOT_GIVEN) thì vẫn 422 như khi chưa có lượt thêm (luật BE L2, review 25/12).
        if (disputeRetried) {
            const problem = contentProblem(input, activity.type, activity.title, activity.content);
            if (problem) {
                lastError = `after one more attempt for disputed questions: ${problem.message}`;
                break;
            }
        }
        const summary = `${activity.title}${answer === null ? "" : ` (answer ${answer})`}: ${learnerTexts(activity.type, activity.content).join(" | ")}`;
        rememberActivity(key, { summary: summary.replace(/\s+/g, " ").slice(0, 200), question: questionOf(activity), answer });
        const thin = activity.type === "FILL_BLANK" && written > 1 && (activity.content.blanks as unknown[]).length < 2 && !isNumberBlank(activity.content, 1);
        return { activity: displayActivityMath(activity), model: result.model, usage, thin };
    }
    // Lượt cuối hỏng ở bước chạy lời giải mẫu: bài lượt đầu (lỗi mềm, chưa chạy code) chạy đúng thì trả bài đó.
    if (fallback?.type === "CODE_TEXT" && !(await codeTextProblem(fallback.content as unknown as Parameters<typeof codeTextProblem>[0], signal, true))) {
        logger.warn({ type: input.requested_type, reason: lastError }, "retry failed, first usable activity returned");
        return { activity: displayActivityMath(fallback), model, usage, thin: false };
    }
    // Ghi một đoạn output hỏng để biết model sai kiểu gì khi sửa prompt (nội dung đã che SĐT/email từ input).
    logger.warn({ type: input.requested_type, reason: lastError, usage, output: lastOutput.slice(0, 500) }, "activity generation invalid after retry");
    // usage kèm theo để eval/log biết lượt hỏng đã tốn bao nhiêu token (credit không trừ, nhưng tiền LLM đã chi).
    throw Object.assign(new AiActionError(422, { error: GENERATION_INVALID }, `activity generation invalid: ${lastError}`), { usage });
}
