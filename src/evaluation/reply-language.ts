import { Type } from "@sinclair/typebox";

/**
 * Ngôn ngữ AI dùng để nói với học sinh và phụ huynh (hộp thư chung issue 22, 28/12): vi, en có luật riêng từ trước ở từng tính năng;
 * file này lo zh (giản thể), fr, es, id. Không import file nào của evaluation/ để nơi nào cũng dùng được.
 */
export const REPLY_LANGUAGES = ["vi", "en", "zh", "fr", "es", "id"] as const;
export type ReplyLanguage = (typeof REPLY_LANGUAGES)[number];
export type NewLanguage = Exclude<ReplyLanguage, "vi" | "en">;
export const ReplyLanguageSchema = Type.Union(REPLY_LANGUAGES.map((l) => Type.Literal(l)));

export const REPLY_LANGUAGE_NAME: Record<ReplyLanguage, string> = { vi: "Vietnamese", en: "English", zh: "Simplified Chinese", fr: "French", es: "Spanish", id: "Indonesian" };

/** "fr-FR" → "fr"; null với vi, en và mọi tiếng ngoài 4 tiếng mới. */
export function newLanguage(code: string): NewLanguage | null {
    const l = code.toLowerCase().split(/[-_]/u)[0]!;
    return l === "zh" || l === "fr" || l === "es" || l === "id" ? l : null;
}

/** Câu dặn xưng hô thêm vào lượt user (prompt hệ thống chỉ dặn tiếng Việt, tiếng Anh). */
export const ADDRESS: Record<"learner" | "parent", Record<NewLanguage, string>> = {
    learner: {
        zh: 'Address the student as "你", never "您". Use Simplified characters.',
        fr: 'Address the student as "tu" (ton, ta, tes), never "vous".',
        es: 'Address the student as "tú" (tu, tus, te), never "usted" or "vos".',
        id: 'Address the student as "kamu", never "Anda".',
    },
    parent: {
        zh: 'Address the parent as "您", never "你". Call the child "孩子" ("您的孩子"), never "他" or "她". Use Simplified characters.',
        fr: 'Address the parent as "vous". Call the child "votre enfant", then "il" (it agrees with "enfant"), never "ils", "elle", "votre fils" or "votre fille".',
        es: 'Address the parent as "usted" (su, sus), never "tú". Call the child "su hijo o hija" the first time, then avoid naming the child again; never "él" or "ella".',
        id: 'Address the parent as "Anda", never "kamu". Call the child "anak Anda", then "dia", never "mereka".',
    },
};
// "ce que vous allez faire" (em và bạn) là số nhiều: câu đã gọi "tu" thì "vous" không phải xưng trang trọng.
const WRONG_ADDRESS: Record<"learner" | "parent", Record<NewLanguage, RegExp>> = {
    learner: { zh: /您/u, fr: /^(?![\s\S]*(?<!\p{L})(?:tu|ton|ta|tes|toi)(?!\p{L}))[\s\S]*(?<!\p{L}|rendez-)(?:vous|votre|vos)(?!\p{L})/iu, es: /(?<!\p{L})(?:ustedes|usted|vos)(?!\p{L})/iu, id: /(?<!\p{L})anda(?!\p{L})/iu },
    // 迷你 (mini), 说你好 (nói xin chào) là chữ của bài, không phải gọi phụ huynh.
    parent: { zh: /(?<!迷)你(?!好)|(?<![说讲写学出声问语])你好/u, fr: /(?<!\p{L})(?:tu|te|ton|ta|tes|toi)(?!\p{L})/iu, es: /(?<!\p{L})(?:tú|tu|tus|te|ti|contigo|puedes|pregúntale)(?!\p{L})/iu, id: /(?<!\p{L})(?:kamu|kalian)(?!\p{L})/iu },
};

// Chữ chức năng chỉ một tiếng dùng. Bỏ chữ trùng giữa các tiếng ("la", "de", "que", "en", "a", "on", "sur" của es, "dan" ít trùng).
const COMMON: Record<"en" | "fr" | "es" | "id", Set<string>> = {
    en: new Set("the is are was were of and to in it you your this that with for from what which how when where not don't doesn't can try look read think again check has have be then there their they".split(" ")),
    fr: new Set("le les des du et est une dans pour avec tu ton ta tes vous votre qui pas ce cette ces il elle au aux sont ne plus c'est relis regarde quel quelle sur chaque ou mais fait être as".split(" ")),
    es: new Set("el los las y es una para con del lo se su sus qué cuál no por pero más cada está son hay como cómo mira lee piensa otra vez al tu tú te".split(" ")),
    id: new Set("yang dan di ini itu kamu untuk dengan adalah ke dari pada tidak bisa akan coba sudah ada apa juga lagi anda anak lihat baca setiap atau mana dulu bagian".split(" ")),
};
// Chỉ đếm chữ riêng một tiếng: "tu", "es", "le" có ở cả fr và es ("Tu es très créatif" từng bị coi là tiếng Tây Ban Nha).
const OWN = Object.fromEntries(
    (Object.keys(COMMON) as (keyof typeof COMMON)[]).map((l) => [l, new Set([...COMMON[l]].filter((w) => !(Object.keys(COMMON) as (keyof typeof COMMON)[]).some((o) => o !== l && COMMON[o].has(w))))]),
) as Record<keyof typeof COMMON, Set<string>>;
const VI_LETTERS = /[ăđơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỷỹỵ]/iu;
const HAN = /\p{Script=Han}/gu;
const KANA_HANGUL = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
// Chữ phồn thể hay gặp mà giản thể viết khác.
const TRADITIONAL = /[們個這說對學習經過還會為時來沒問題應該請讓線點選擇錯誤測試運變數圖數據寫讀聽開關題練試結單詞檢幾]/u;
/** Bỏ chỗ trích: chữ trong ngoặc, backtick, công thức là chữ của bài (thường tiếng Anh). */
export const withoutQuotes = (s: string) => s.replace(/```[\s\S]*?```|`[^`\n]*`|\$\$[\s\S]*?\$\$|"[^"\n]*"|“[^”\n]*”|«[^»\n]*»|「[^」\n]*」|『[^』\n]*』|《[^》\n]*》|‘[^’\n]*’|(?<![\p{L}\p{N}])'[^'\n]*'(?![\p{L}\p{N}])/gu, " ");

/**
 * Lý do (tiếng Anh, gửi lại model) khi câu trả lời không viết bằng `lang`; null là đúng tiếng. Đếm chữ chức năng của từng tiếng thay cho
 * bộ dò ngôn ngữ: câu trả lời ngắn, xen từ tiếng Anh của bài. Kiểm cả từng câu, kẻo nửa sau lời nhận xét chuyển sang tiếng Anh vẫn lọt.
 */
export function wrongLanguage(text: string, lang: NewLanguage): string | null {
    const own = withoutQuotes(text).normalize("NFC");
    const again = `write everything in ${REPLY_LANGUAGE_NAME[lang]}; only words quoted from the exercise may stay in their own language, inside double quotes`;
    const words = (s: string) => s.toLowerCase().replace(/’/gu, "'").match(/\p{L}+(?:'\p{L}+)?/gu) ?? [];
    if (KANA_HANGUL.test(own)) return again;
    if (lang === "zh") {
        if (TRADITIONAL.test(own)) return "write Simplified Chinese characters only, not Traditional ones";
        const wrong = (s: string) => {
            const latin = words(s.replace(HAN, " ")).length;
            return latin >= 4 && (s.match(HAN)?.length ?? 0) < latin;
        };
        return !own.match(HAN) || own.split(/[.!?。！？\n]+/u).some(wrong) ? again : null;
    }
    if (own.match(HAN) || words(own).filter((w) => VI_LETTERS.test(w)).length >= 2) return again;
    const score = (ws: string[], l: keyof typeof COMMON) => ws.filter((w) => OWN[l].has(w)).length;
    const others = (Object.keys(COMMON) as (keyof typeof COMMON)[]).filter((l) => l !== lang);
    const wrong = (s: string) => {
        const ws = words(s);
        const mine = score(ws, lang);
        const best = Math.max(...others.map((l) => score(ws, l)));
        return best >= 2 && best > mine;
    };
    return wrong(own) || own.split(/[.!?\n]+/u).some(wrong) ? again : null;
}

/** Sai cách xưng hô (thân mật với em, lịch sự với phụ huynh); null là đúng. */
export const wrongAddress = (text: string, lang: NewLanguage, reader: "learner" | "parent"): string | null =>
    WRONG_ADDRESS[reader][lang].test(withoutQuotes(text)) ? ADDRESS[reader][lang] : null;

/** App chỉ in tên khối bằng tiếng Việt và tiếng Anh: bốn tiếng mới gọi khối bằng tên tiếng Anh. "" với vi, en. */
const BLOCK_NOUN: Record<NewLanguage, string> = { zh: "积木", fr: "bloc", es: "bloque", id: "blok" };
export const blockNote = (code: string): string => {
    const lang = newLanguage(code);
    return lang ? ` The blocks on the student's screen are printed in English: copy each block name exactly as the input gives it, in double quotes, next to the word "${BLOCK_NOUN[lang]}", and never translate a block name.` : "";
};

/** Câu dặn ghép vào lượt user; "" với vi, en để hai tiếng đó giữ nguyên prompt cũ từng chữ. */
export const languageNote = (code: string, reader: "learner" | "parent"): string => {
    const lang = newLanguage(code);
    return lang ? ` Write everything in ${REPLY_LANGUAGE_NAME[lang]}. ${ADDRESS[reader][lang]} Words you quote from the input stay exactly as they are there, inside double quotes.` : "";
};
