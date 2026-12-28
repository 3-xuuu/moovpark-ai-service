import { Type, type Static } from "@sinclair/typebox";
import { AiActionError } from "../billing/charged.js";
import { streamChat, type LlmMessage } from "../llm/gateway.js";
import { logger } from "../logger.js";
import { PARENT_PULSE_PROMPT } from "../prompt/builder.js";
import { languageName, parseJson, scrub, VI_MARKS, viShare, type ApiError } from "./activity-generate.js";
import { MEDICAL_LABEL } from "./growth-profile.js";
import { scriptProblem } from "./hint.js";
import { ADDRESS, languageNote, newLanguage, ReplyLanguageSchema, wrongAddress, wrongLanguage } from "./reply-language.js";

// Tên do giáo viên gõ: có ít nhất một chữ không phải dấu cách.
const Title = Type.String({ minLength: 1, maxLength: 300, pattern: "\\S" });
const Count = Type.Integer({ minimum: 0, maximum: 100_000 });

/**
 * Parent Pulse: BE moov-app gửi sau một mốc học (hợp đồng BE 16/12). Không có tên thật/email/id của em.
 * Trường "có thể rỗng" (stage_title, hai danh sách, buddy_questions, score_percent) nhận cả vắng lẫn null: Java bỏ trường null khi
 * serialize thì vẫn chạy, không rơi về mẫu email cũ chỉ vì thiếu một trường rỗng.
 */
export const ParentPulseRequest = Type.Object(
    {
        language: ReplyLanguageSchema,
        milestone: Type.Union([Type.Literal("STAGE"), Type.Literal("CHECKPOINT"), Type.Literal("MOCK"), Type.Literal("CERT")]),
        course_title: Title,
        stage_title: Type.Optional(Type.Union([Type.String({ maxLength: 300 }), Type.Null()])),
        lessons: Type.Optional(Type.Union([
            Type.Array(
                Type.Object(
                    {
                        title: Title,
                        passed: Type.Boolean(),
                        score_percent: Type.Optional(Type.Union([Type.Number({ minimum: 0, maximum: 100 }), Type.Null()])),
                        attempts: Count,
                        hints: Count,
                    },
                    { additionalProperties: false },
                ),
                { maxItems: 60 },
            ),
            Type.Null(),
        ])),
        exam_sections: Type.Optional(Type.Union([
            Type.Array(
                Type.Object(
                    {
                        name: Title,
                        points_earned: Type.Number({ minimum: 0, maximum: 10_000 }),
                        points_possible: Type.Number({ minimum: 0, maximum: 10_000 }),
                    },
                    { additionalProperties: false },
                ),
                { maxItems: 20 },
            ),
            Type.Null(),
        ])),
        buddy_questions: Type.Optional(Type.Union([Type.Integer({ minimum: 0, maximum: 10_000 }), Type.Null()])),
    },
    { additionalProperties: false },
);
export type ParentPulseRequestT = Static<typeof ParentPulseRequest>;
export type ParentPulse = { summary: string; strengths: string[]; next_steps: string[] };

export const PARENT_PULSE_SUMMARY_MAX = 2000;
export const PARENT_PULSE_ITEM_MAX = 300;
export const PARENT_PULSE_INVALID: ApiError = { code: "PARENT_PULSE_INVALID", message: "AI chưa viết được nhận xét cho phụ huynh, dùng mẫu email cũ." };

/** Điểm phần thi lớn hơn điểm tối đa là dữ liệu BE sai: trả 400 thay vì để AI viết "11/10 điểm". */
export function parentPulseIssue(input: ParentPulseRequestT): ApiError | null {
    const i = (input.exam_sections ?? []).findIndex((s) => s.points_earned > s.points_possible);
    return i < 0 ? null : { code: "INVALID_REQUEST", message: `exam_sections[${i}].points_earned lớn hơn points_possible.` };
}

const EVENT: Record<ParentPulseRequestT["milestone"], string> = {
    STAGE: "finished a stage of the course",
    CHECKPOINT: "took a checkpoint test",
    MOCK: "took a mock (practice) exam",
    CERT: "took the course's certificate exam",
};
const round2 = (n: number) => Math.round(n * 100) / 100;
// SĐT/email trong tên bài bỏ hẳn (không để "[phone]"): model hay chép nguyên tên bài vào thư gửi phụ huynh.
const clean = (s: string) => scrub(s.trim())!.replace(/\s*\[(?:phone|email)\]/gu, "").trim();
const percent = (earned: number, possible: number) => Math.round((earned / possible) * 100);

/**
 * Dữ liệu gửi model. Không gửi mã mốc (STAGE…) để model khỏi chép lại. Server tính sẵn các con số model hay tự tính (đếm bài đạt, tổng
 * gợi ý, % từng phần thi, tổng điểm): số model tự tính dễ sai, còn số có trong dữ liệu thì luật "chỉ số có trong dữ liệu" cho qua.
 */
function pulseData(input: ParentPulseRequestT) {
    const lessons = (input.lessons ?? []).map((l) => ({
        title: clean(l.title),
        passed: l.passed,
        // Điểm lẻ (85,71…) làm tròn trước khi tới model: phụ huynh đọc số nguyên, và luật số chỉ so với số model thấy.
        score_percent: l.score_percent == null ? null : Math.round(l.score_percent),
        attempts: l.attempts,
        hints: l.hints,
    }));
    // Phần không chấm điểm (points_possible 0) bỏ khỏi dữ liệu: không có % để nói.
    const sections = (input.exam_sections ?? []).filter((s) => s.points_possible > 0).map((s) => ({
        name: clean(s.name),
        points_earned: s.points_earned,
        points_possible: s.points_possible,
        percent: percent(s.points_earned, s.points_possible),
    }));
    const earned = round2(sections.reduce((a, s) => a + s.points_earned, 0));
    const possible = round2(sections.reduce((a, s) => a + s.points_possible, 0));
    const passed = lessons.filter((l) => l.passed).length;
    return {
        answer_language: languageName(input.language),
        event: EVENT[input.milestone],
        course: clean(input.course_title),
        stage: input.stage_title?.trim() ? clean(input.stage_title) : null,
        lessons,
        lesson_count: lessons.length,
        passed_count: passed,
        not_passed_count: lessons.length - passed,
        hints_total: lessons.reduce((a, l) => a + l.hints, 0),
        exam_sections: sections,
        exam_total: sections.length ? { points_earned: earned, points_possible: possible, percent: percent(earned, possible) } : null,
        buddy_questions: input.buddy_questions ?? 0,
    };
}

export function buildParentPulseMessages(input: ParentPulseRequestT): LlmMessage[] {
    const data = pulseData(input);
    return [
        { role: "system", content: PARENT_PULSE_PROMPT },
        {
            role: "user",
            content: `<data type="parent_pulse_input">${JSON.stringify(data).replace(/</g, "\\u003c")}</data>\nWrite the note in ${data.answer_language}.${languageNote(input.language, "parent")} Return only the JSON object.`,
        },
    ];
}

const NUMBER = /\d+(?:[.,]\d+)*/g;
/** Các cách đọc một cụm số: "8,5" = 8.5; "1.000" = 1 hoặc 1000 (dấu nghìn). */
function readings(token: string): number[] {
    const out = [Number.parseFloat(token.replace(",", "."))];
    if (/^\d{1,3}(?:[.,]\d{3})+$/.test(token)) out.push(Number(token.replace(/[.,]/g, "")));
    return out.map(round2);
}
const numbersIn = (s: string) => new Set([...s.matchAll(NUMBER)].flatMap((m) => readings(m[0])));

const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").replace(/đ/giu, "d").toLowerCase().trim();
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/**
 * Bỏ tên khoá/chặng/bài/phần thi khỏi chữ trước khi soi từ cấm: tên giáo viên đặt có thể chứa "Em", "Bé", chữ Việt trong thư tiếng
 * Anh, ngoặc vuông. Bỏ cả đoạn trong ngoặc kép là tên hoặc một phần tên (model hay thêm dấu hoặc rút gọn tên).
 */
function withoutNames(text: string, names: string[]): string {
    const folded = names.map(fold);
    let out = text.replace(/"([^"\n]*)"|“([^”\n]*)”/gu, (m, a?: string, b?: string) => {
        const q = fold(a ?? b ?? "");
        return q.length >= 2 && folded.some((n) => n.includes(q)) ? " " : m;
    });
    for (const n of [...names].sort((a, b) => b.length - a.length)) {
        out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(n)}(?![\\p{L}\\p{N}])`, "giu"), " ");
    }
    return out;
}

// Con gọi là "con", phụ huynh là "Ba mẹ": "bạn" ở đây là gọi phụ huynh hoặc so với "các bạn" cùng lớp ("bạn bè" thì được).
// "nhỏ bé" là tính từ, không phải gọi em là "bé".
const VI_OTHER_CHILD = /(?<!\p{L})(?:em|(?<!nhỏ\s)bé|cháu|bạn(?!\s+bè)|cậu ấy|cô ấy|anh ấy|chị ấy)(?!\p{L})/iu;
const EN_GENDERED = /\b(?:he|she|him|his|her|hers|himself|herself|son|daughter|boy|girl)\b/i;
// Chỉ dấu cách trên cùng dòng: các câu nối bằng "\n", "…khen ngợi con\nCùng con…" không phải tên (review 16/12).
const VI_NAME = /(?<!\p{L})[Cc]on[ \t]+(\p{Lu}\p{Ll}*)/gu;
const EN_NAME = /\b[Yy]our child,?[ \t]+([A-Z][a-z]*)/g;
// So với chính con ("so với các bài trước") là được (live 16/12: 2/4 lượt bị chặn nhầm); chỉ bắt so với bạn khác, lớp, điểm trung bình.
const COMPARE: Record<ParentPulseRequestT["language"], RegExp> = {
    zh: /(?:其他|别的|同班|班上)(?:的)?(?:孩子|同学|学生|小朋友)|同龄|班(?:里|上|级)?的?第一|大多数(?:同学|孩子|学生)|全班|(?:高于|低于|超过|达到)[^，。]{0,4}平均|(?:班级|全班)平均|排名|名列前茅/u,
    fr: /(?<!\p{L})(?:(?:que|parmi) les autres(?! (?:leçons|exercices|blocs|jeux))|que ses (?:amis|copains)|meilleure? (?:élève )?de (?:la|sa) classe|autres (?:enfants|élèves)|camarades|(?:dessus|dessous) de la moyenne|moyenne de (?:la|sa) classe|classement|premi(?:er|ère)s? de (?:la|sa) classe)(?!\p{L})/iu,
    es: /(?<!\p{L})(?:que los demás|otros (?:niños|estudiantes|alumnos)|que sus (?:compañeros|amigos)|(?:el|la) mejor (?:alumn\p{L}* |estudiante )?de (?:la|su) clase|(?:encima|debajo) (?:del promedio|de la media)|(?:promedio|media) de (?:la|su) clase|ranking)(?!\p{L})/iu,
    id: /(?<!\p{L})(?:anak(?:-anak)? lain|siswa lain(?:nya)?|paling \p{L}+ di kelas(?:nya)?|teman(?:-teman)? sekelas|dari(?:pada)? teman(?:-teman)?(?:nya)?|(?:di atas|di bawah) rata-rata|rata-rata kelas|peringkat)(?!\p{L})/iu,
    vi: /so với\s+(?:(?:các|những|mọi)\s+)?(?:bạn|lớp|học sinh|trung bình)|(?:điểm|mức)\s+trung bình|(?:hơn|vượt)\s+trung bình|trung bình\s+(?:của\s+)?lớp|xếp hạng|đứng đầu|nhất lớp|cả lớp|các bạn (?:khác|cùng lớp)/iu, en: /\b(?:other (?:children|kids|students|learners)|classmates?|peers?|average|rank(?:ed|ing|s)?|top of)\b/i };
// "nắm chắc chắn", "để đảm bảo con hiểu bài", "sự cam kết với lộ trình" (lời khen) không phải hứa: chỉ bắt khi nói kết quả sẽ tới.
const PROMISE: Record<ParentPulseRequestT["language"], RegExp> = {
    zh: /保证|(?:一定|肯定)(?:会|能|可以)|必定/u,
    fr: /(?<!\p{L})(?:garanti\p{L}*|certainement|à coup sûr|c'est sûr|sans aucun doute)(?!\p{L})/iu,
    es: /(?<!\p{L})(?:garantiza\p{L}*|definitivamente|seguro que|sin duda|con toda seguridad)(?!\p{L})/iu,
    id: /(?<!\p{L})(?:dijamin|menjamin|pasti (?:akan|lulus|bisa|berhasil|sukses)|sudah pasti)(?!\p{L})/iu,
    vi: /chắc chắn\s+(?:con\s+)?sẽ|đảm bảo\s+(?:rằng\s+)?con\s+sẽ|(?<!(?:sự|tinh thần)\s+)cam kết\s*:?\s+(?:với\s+(?:ba mẹ|phụ huynh|gia đình)\s+)?(?:(?:rằng|là)\s+)?(?:con\s+)?(?:sẽ|giúp|đạt|đỗ|đậu|mang lại|hỗ trợ|đầu ra)|nhất định sẽ/iu, en: /\b(?:guarantee[sd]?|definitely|certainly|surely|will (?:pass|ace|succeed))\b/i };
// Thuật ngữ Toán/đời sống không phải lời chê: "tiền tệ", "9 giờ kém 15", "hơn kém nhau" (đêm 25/12: "tiền tệ" làm cả hai lượt hỏng → 422).
const BLAME: Record<ParentPulseRequestT["language"], RegExp> = {
    zh: /懒|粗心|失败(?!后)|很差|糟糕|笨/u,
    fr: /(?<!\p{L})(?:paresseu\p{L}*|négligent\p{L}*|échec|échoué|mauvais\p{L}*|nul(?:le)?|faiblesses?|faibles?)(?!\p{L})/iu,
    es: /(?<!\p{L})(?:perezos\p{L}*|vag[oa]|floj[oa]|descuidad\p{L}*|fracas\p{L}*|suspend\p{L}*|mal(?:os?|as?)? (?:alumn\p{L}*|estudiantes?|notas?|resultados?|desempeño)|debilidad(?:es)?)(?!\p{L})/iu,
    id: /(?<!\p{L})(?:malas|ceroboh|(?:anak anda|dia) (?:\p{L}+ )?gagal|buruk|bodoh|kelemahan|lemah)(?!\p{L})/iu,
    vi: /(?<!\p{L})(?:lười|(?<!(?:giờ|hơn)\s+)kém(?!\s+nhau)|cẩu thả|ham chơi|bất cẩn|thất bại|(?<!tiền\s+)tệ)(?!\p{L})/iu,
    en: /\b(?:lazy|careless|poor(?:ly)?|weak(?:ness|nesses)?|fail(?:s|ed|ing|ure|ures)?|bad(?:ly)?)\b/i,
};
// Dữ liệu không nói em đỗ hay trượt, có chứng chỉ hay chưa.
const RESULT_CLAIM: Record<ParentPulseRequestT["language"], RegExp> = {
    zh: /(?<!为了?|准备|帮助孩子|帮孩子|争取|将|以)(?:获得|取得|拿到|得到)了?[^，。]{0,6}证书|(?:没有?|未|已经?|顺利|成功)通过(?:了)?[^，。]{0,6}考试|通过了[^，。]{0,6}考试|通过[^，。]{0,6}考试了|考试[^，。]{0,3}(?:通过|及格)了/u,
    fr: /(?<!\p{L})(?:obtenu|reçu|décroché) (?:\p{L}+ )?certificat|(?:a (?:\p{L}+ )?(?:réussi|raté)) (?:l['’]|son |cet )examen/iu,
    es: /(?<!\p{L})(?:obtuvo|recibió|consiguió|ha obtenido|ha recibido) (?:\p{L}+ )?certificado|(?<!\p{L})(?:aprobó|suspendió|ha aprobado) (?:el|su|este) examen/iu,
    id: /(?<!\p{L})(?<!(?:untuk|akan|agar|siap|bisa) )(?:mendapatkan|menerima|meraih|memperoleh) (?:\p{L}+ )?sertifikat|(?<!\p{L})(?:lulus|tidak lulus) (?:\p{L}+ )?ujian/iu,
    // "để/sẽ/chuẩn bị đạt chứng chỉ" là mục tiêu, không phải khẳng định đã có.
    vi: /(?<!(?:để|sẽ|bị|tới|nhằm)\s+)(?:nhận|đạt|được cấp|giành)\s+(?:được\s+)?chứng\s+chỉ|thi\s+(?:đỗ|đậu|trượt|rớt)|(?:đã|bị)\s+(?:đỗ|đậu|trượt|rớt)(?!\p{L})/iu,
    en: /\b(?:earn(?:ed|s)?|receiv(?:ed|es)|got|awarded|achiev(?:ed|es))\s+(?:(?:the|a|their)\s+)?(?:course\s+)?certificate|\bpassed\s+(?:the|this|their)\s+(?:\w+\s+)?(?:exam|test)\b/i,
};
/**
 * Con được gọi thế nào ở bốn tiếng mới: phải có cách gọi này, không được có cách gọi đoán giới tính. "elle", "ils" giữa câu, "une petite fille",
 * "他们", "mereka" là đồ vật, nhân vật ("son application… comment elle fonctionne"); đứng đầu câu tiếng Pháp mới là con. "弹吉他" không phải "他".
 */
const CHILD: Record<"zh" | "fr" | "es" | "id", { say: RegExp; never: RegExp }> = {
    zh: { say: /孩子/u, never: /她(?!们)|(?<![其吉])他(?!们)|儿子|女儿/u },
    fr: { say: /(?<!\p{L})votre enfant(?!\p{L})/iu, never: /(?<!\p{L})(?:votre (?:petite? )?(?:fils|fille|garçon)|(?:ce|le) (?:fils|garçon))(?!\p{L})|(?:^|[.!?\n])\s*(?:elles?|ils)(?!\p{L})/iu },
    es: { say: /(?<!\p{L})su hijo o hija(?!\p{L})/iu, never: /(?<!\p{L})(?:él|ella|(?:el|la) niñ[oa](?! (?:del|de|que))|su hija|su hijo(?! o hija))(?!\p{L})/iu },
    id: { say: /(?<!\p{L})anak anda(?!\p{L})/iu, never: /(?<!\p{L})(?:putra|putri|anak (?:laki-laki|perempuan)) anda(?!\p{L})/iu },
};
// "Votre enfant, Tom, …": tên bịa ngay sau cách gọi con. Tiếng Trung không có chữ hoa để nhận ra tên.
const NEW_NAME: Record<"fr" | "es" | "id", RegExp> = {
    fr: /(?<!\p{L})[Vv]otre enfant,?[ \t]+(\p{Lu}\p{Ll}+)/gu,
    es: /(?<!\p{L})[Ss]u hijo o hija,?[ \t]+(\p{Lu}\p{Ll}+)/gu,
    id: /(?<!\p{L})[Aa]nak Anda,?[ \t]+(?!Anda(?!\p{L}))(\p{Lu}\p{Ll}+)/gu,
};
// Như LINK của buddy.ts (không import để khỏi đụng file Buddy đang sửa ở nhánh khác): thư gửi phụ huynh không dẫn ra trang web nào.
const LINK = /https?:\/\/|www\.|(?<![\p{L}\p{N}@.])[a-z0-9-]+\.(?:com|vn|net|org|io|xyz|edu|app|me|tv|info)(?![\p{L}\p{N}])/iu;
// "con Ba mẹ…" hay "con Bài 2" không phải tên bịa.
const GENERIC_TITLE_WORDS = new Set(["ba", "bài", "chặng", "phần", "buddy"]);

/** Lý do ngắn bằng tiếng Anh để gửi lại model ở lượt sửa; null nghĩa là nhận xét dùng được. Lý do không chép chữ của model trừ con số. */
export function parentPulseProblem(out: ParentPulse, input: ParentPulseRequestT): string | null {
    const lang = input.language;
    const data = pulseData(input);
    const texts = [out.summary, ...out.strengths, ...out.next_steps];
    if (!out.summary) return "summary is empty";
    if (out.summary.length > PARENT_PULSE_SUMMARY_MAX) return `summary exceeds ${PARENT_PULSE_SUMMARY_MAX} characters; shorten it`;
    if (out.strengths.length < 1 || out.strengths.length > 3) return "strengths must have 1 to 3 items";
    if (out.next_steps.length < 1 || out.next_steps.length > 2) return "next_steps must have 1 or 2 items";
    if (texts.some((t) => !t)) return "list items must not be empty";
    if ([...out.strengths, ...out.next_steps].some((t) => t.length > PARENT_PULSE_ITEM_MAX)) return `each list item must be under ${PARENT_PULSE_ITEM_MAX} characters`;

    const all = texts.join("\n");
    const names = [data.course, data.stage ?? "", ...data.lessons.map((l) => l.title), ...data.exam_sections.map((s) => s.name)].filter(Boolean);
    const words = withoutNames(all, names);
    const script = scriptProblem(all, lang);
    if (script) return script;
    // Tiếng Anh: tên bài tiếng Việt được phép, nên chỉ đếm chữ ngoài tên và ngoài ngoặc kép; dưới 15% từ có dấu là tên bài bị rút gọn.
    const other = newLanguage(lang);
    if (other) {
        // Tên bài tiếng Việt, tiếng Anh do giáo viên đặt đã bỏ khỏi `words`; tên trong ngoặc kép thì `wrongLanguage` tự bỏ.
        const wrong = wrongLanguage(words, other) ?? wrongAddress(words, other, "parent");
        if (wrong) return wrong;
    } else if (lang === "vi" ? texts.some((t) => !VI_MARKS.test(t)) : viShare([words.replace(/"[^"\n]*"|“[^”\n]*”/gu, " ")]) > 0.15) {
        return `write every part of the note in ${languageName(lang)}`;
    }
    if (scrub(all) !== all || /\[(?:phone|email)\]/iu.test(all) || LINK.test(words)) return "remove all phone numbers, email addresses and links";
    if (/\[[^\]\n]{1,40}\]|\{[^}\n]{0,40}\}|<[^>\n]{1,40}>/u.test(words)) return "remove placeholders in brackets such as [name] or {child}; write plain sentences";
    if (/\b(?:STAGE|CHECKPOINT|MOCK|CERT)\b/.test(words) || /\b[a-z]+_[a-z0-9_]+\b/i.test(words) || /\b(?:null|undefined|NaN)\b/i.test(words)) {
        return "do not write field names or codes from the data; describe them in plain words";
    }
    if (other) {
        if (!CHILD[other].say.test(words) || CHILD[other].never.test(words)) return ADDRESS.parent[other];
    } else if (lang === "vi") {
        if (!/(?<!\p{L})con(?!\p{L})/iu.test(words)) return 'refer to the child as "con"';
        if (VI_OTHER_CHILD.test(words)) return 'call the child only "con" (never "em", "bé", "cháu" or "bạn") and the parent "Ba mẹ"';
    } else {
        if (!/\byour child\b/i.test(words)) return 'refer to the child as "your child"';
        if (EN_GENDERED.test(words)) return 'refer to the child only as "your child" or "they", never "he", "she", "son" or "daughter"';
    }
    // Tên bịa: chữ viết hoa ngay sau "con"/"your child" ("con Minh", "your child, Tom"), trừ chữ của tên bài/khoá.
    const titleWords = new Set(names.flatMap((n) => n.toLowerCase().split(/[^\p{L}\p{N}]+/u)));
    const named = (other === "zh" ? [] : [...words.matchAll(other ? NEW_NAME[other] : lang === "vi" ? VI_NAME : EN_NAME)]).map((m) => m[1]!.toLowerCase())
        .find((w) => w && !titleWords.has(w) && !GENERIC_TITLE_WORDS.has(w));
    if (named) return `do not give the child a name; write ${lang === "vi" ? '"con"' : other ? "only that phrase" : '"your child"'}`;
    if (COMPARE[lang].test(words)) return "never compare the child with other children, the class or an average";
    // Nêu đúng chữ bị bắt: chỉ nói "đừng chê" thì model không biết chữ nào sai, lượt làm lại viết y như cũ ("tiền tệ" hỏng cả hai lượt).
    const promise = PROMISE[lang].exec(words)?.[0];
    if (promise) return `do not promise results (you wrote "${promise}")`;
    const blame = BLAME[lang].exec(words)?.[0];
    if (blame) return `do not blame or label the child (you wrote "${blame}"); present a low score or an unpassed lesson as the next thing to practise`;
    if (MEDICAL_LABEL.test(words)) return "do not use medical, psychological or personality labels";
    if (RESULT_CLAIM[lang].test(words)) return "the data does not say whether the child passed an exam or received a certificate; do not claim either";
    // Mọi số phải có trong dữ liệu đã gửi model (điểm, lượt, gợi ý, điểm phần thi, % tính sẵn, số đếm, số trong tên bài).
    const allowed = numbersIn(JSON.stringify(data));
    for (const m of all.matchAll(NUMBER)) {
        if (!readings(m[0]).some((n) => allowed.has(n))) return `the number "${m[0]}" is not in the data; write only numbers that appear in the data, never calculated ones`;
    }
    return null;
}

/** Số tên bài/phần thi tối đa trong cả thư (prompt dặn 1–3): nêu nhiều thì thư thành danh sách (live 16/12: khoá 30 bài nêu 8 tên). */
export const PARENT_PULSE_MAX_NAMED = 4;
/**
 * Lỗi mềm: làm lại 1 lần, lượt làm lại hỏng thì vẫn dùng bản đầu. Tên bị model thêm dấu vẫn tính, tên bỏ tiền tố "Bài 7:" cũng tính
 * (live 16/12: "Bảng nhân 5" cho "Bài 7: Bảng nhân 5").
 */
export function namedTooMany(out: ParentPulse, input: ParentPulseRequestT): string | null {
    const data = pulseData(input);
    const words = (s: string) => ` ${fold(s).replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
    const all = words([out.summary, ...out.strengths, ...out.next_steps].join("\n"));
    const said = (name: string) => [name, name.slice(name.indexOf(":") + 1)].some((n) => words(n).trim().length >= 3 && all.includes(words(n)));
    const named = new Set([...data.lessons.map((l) => l.title), ...data.exam_sections.map((s) => s.name)].filter(said).map(fold));
    return named.size > PARENT_PULSE_MAX_NAMED ? `the note names ${named.size} lessons or exam parts; name at most 3 in the whole note, the most telling ones` : null;
}

/**
 * Model hay gọi một con bằng "他们"/"mereka" (họ) để tránh đoán giới tính (chạy thật 28/12: zh 8/26 lượt đầu). Chỉ đổi khi phụ huynh được dặn làm gì cùng con
 * ("请听听他们的想法", "Tanyakan pendapat mereka"): câu kể thì "họ" có thể là nhân vật, em nhỏ, bạn bè nên để nguyên (review 29/12: đổi cả câu kể làm sai nghĩa).
 */
const SEVERAL = /角色|人物|同学|朋友|伙伴|老师|父母|家人|兄弟|姐妹|弟弟|妹妹|karakter|tokoh|sprite|teman|guru|orang tua|keluarga|adik|kakak/iu;
const ASK_CHILD: Partial<Record<ParentPulseRequestT["language"], RegExp>> = {
    zh: /(?<=(?:^|[，；])\s*(?:请|您|也|还|在家|平时|可以|不妨|继续|多){0,4}(?:请|听听|听一听|问问|问一问|鼓励|陪着?|夸夸|夸一夸|表扬))他们/gu,
    id: /(?<=(?:^|, )\s*(?:(?:anda )?(?:bisa|dapat) )?(?:tanyakan|tanya|ajak|ajaklah|dengarkan|minta|mintalah|puji|pujilah|dorong|doronglah|temani|temanilah|dampingi)(?: (?:kepada|pada|pendapat|cerita|ide))? )mereka(?!\p{L})/giu,
};
function oneChild(text: string, language: ParentPulseRequestT["language"]): string {
    const they = ASK_CHILD[language];
    return they ? text.replace(/[^.!?。！？\n]+/gu, (sentence) => (SEVERAL.test(sentence) ? sentence : sentence.replace(they, language === "zh" ? "孩子" : "anak Anda"))) : text;
}
function readPulse(raw: unknown, input: ParentPulseRequestT): ParentPulse {
    const o = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    // Chữ Việt dạng tổ hợp (NFD) không khớp các luật dấu tiếng Việt.
    const text = (v: unknown) => (typeof v === "string" ? oneChild(v.normalize("NFC").trim(), input.language) : null);
    const list = (v: unknown) => (Array.isArray(v) ? v.map(text) : null);
    const summary = text(o.summary);
    const strengths = list(o.strengths);
    const next_steps = list(o.next_steps);
    if (summary === null || !strengths || !next_steps || [...strengths, ...next_steps].some((x) => x === null)) {
        throw new Error('return a JSON object {"summary": string, "strengths": [string], "next_steps": [string]}');
    }
    const out = { summary, strengths, next_steps } as ParentPulse;
    const problem = parentPulseProblem(out, input);
    if (problem) throw new Error(problem);
    return out;
}

/** Hai lượt model tối đa; log chỉ giữ cỡ dữ liệu, không tên bài hay chữ nhận xét. */
export async function writeParentPulse(input: ParentPulseRequestT, signal?: AbortSignal) {
    const messages = buildParentPulseMessages(input);
    const usage = { promptTokens: 0, completionTokens: 0 };
    let lastError = "";
    let lastOutput = "";
    let first: (ParentPulse & { model: string }) | null = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
        const retry: LlmMessage[] = attempt === 1 ? [] : [
            { role: "assistant", content: lastOutput },
            { role: "user", content: `That output is invalid: ${lastError}. Fix this problem and return the full corrected JSON object only.` },
        ];
        const result = await streamChat({ purpose: "parent-pulse", messages: [...messages, ...retry], thinking: false, temperature: 0.3, maxTokens: 1200, jsonMode: true, signal });
        usage.promptTokens += result.usage.promptTokens;
        usage.completionTokens += result.usage.completionTokens;
        try {
            const out = readPulse(parseJson(result.content), input);
            const soft = attempt === 1 ? namedTooMany(out, input) : null;
            if (!soft) return { ...out, model: result.model, usage };
            first = { ...out, model: result.model };
            lastError = soft;
            lastOutput = result.content;
        } catch (error) {
            lastError = (error as Error).message;
            lastOutput = result.content;
        }
    }
    if (first) return { ...first, usage };
    logger.warn({ milestone: input.milestone, language: input.language, lessons: input.lessons?.length ?? 0, sections: input.exam_sections?.length ?? 0, output_chars: lastOutput.length, usage }, "parent pulse invalid after retry");
    throw Object.assign(new AiActionError(422, { error: PARENT_PULSE_INVALID }, `parent pulse invalid: ${lastError}`), { usage });
}
