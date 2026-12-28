/**
 * Bài điền tiếng Anh "điền chữ cái còn thiếu" ("Fill letters: shoulder, neck", "điền chữ cái còn thiếu balloon, candle"). Để model tự khoét thì hay hỏng (prod 27/12,
 * giáo trình Explorer A1, 16/18 bài): thừa chữ ("a{{1}}bove" đáp án "b"), sót từ, câu nói luôn từ đó, hay chỉ để trống cả từ mà không cho chữ nào.
 * Nên model chỉ viết câu gợi nghĩa có ô cả từ, server in từ khuyết chữ sau ô: "Your {{1}} (n _ c k) is under your head.".
 */
const plain = (s: string) =>
    s.normalize("NFC").toLowerCase().replace(/đừng|tránh/g, "khong").replace(/bằng(?= chữ)/g, "voi").normalize("NFD").replace(/\p{M}/gu, "").replace(/đ/g, "d")
        // "Cho sẵn chữ cái đầu", "first letter given": đúng như từ khuyết server in, không phải bài luyện chữ đầu.
        .replace(/\b(?:cho san|give|given|show|keep|giu)\b[^.,;:\n]{0,15}(?:chu(?: cai)? dau|first letters?)|first letters?[^.,;:\n]{0,8}(?:given|shown)/g, " ");
// "Fill in the letter to your friend" (viết thư), "capital letters" (viết hoa) là bài khác.
const TASK = String.raw`(?:\bfill(?: in)?(?: with)?(?: the| all)?(?: missing| correct| right)? letters\b(?! (?:to (?!complete|make|finish|spell)|for |from ))|\bmissing (?:letter|vowel)s?\b|\bdien (?:them |cac |nhung )*chu cai\b|\bchu cai (?:con |bi )?thieu\b)`;
// "Không dùng dạng điền chữ cái còn thiếu", "Do not use missing letters".
const NEGATED = new RegExp(String.raw`(?:\b(?:khong(?! qua)|not|never|without|avoid)\b|n['’]t\b)[^.,;:\n]{0,40}?${TASK}|\bno (?=missing|fill)${TASK}`, "gu");
// Bảng chữ cái, điền chữ A–H để ghép cặp hay chọn đáp án: chữ cái là đáp án. Luyện âm (sh/ch), chữ đầu, chữ cuối, chữ câm: từ khuyết in ra sẽ cho luôn chữ đang luyện.
const LETTER_ANSWER = /\balphabet|\bbang chu cai\b|\bmissing (?:capital|upper ?case|lower ?case)\b|\bdien (?:them |cac |nhung )*chu (?:cai )?(?:viet )?hoa\b(?! qua)|\ba *(?:-|–|den|to) *[b-z]\b|\ba *[,/] *[bcdfgh]\b|\b(?:[a-z] (?:or|hoac|hay) [a-z]{1,2}|[a-z]{1,2} (?:or|hoac|hay) [a-z]|[b-df-hj-np-tv-z]{2} (?:or|hoac|hay) [b-df-hj-np-tv-z]{2})\b|\b(?:first|last|final|initial|beginning|silent|double) (?:letter|consonant|sound)s?\b|\b(?:chu cai|chu|am) (?:dau|cuoi|cam|doi)\b|(?<![\p{L}_])(?:sh|ch|th|wh|ph|ck|kn|wr|qu|ng|ee|oo|ea|oa|ou|ow)(?![\p{L}_])/u;
// Giáo viên gõ sẵn từ khuyết: "h_sp_tal", "c_nema", "kitch_n". "present_simple", "be_going_to", "part_b", "wh_questions" là tên bài, tên file.
const TYPED = /(?<![\p{L}\p{N}_])(?![\p{L}_]*_(?:questions?|words?|sounds?|blends?|verbs?|nouns?|shirts?)(?!\p{L}))(?:[b-df-hj-np-tv-xz]{1,3}(?:_{1,2}\p{L}+)+|\p{L}+_{1,2}(?:[b-df-hj-np-tv-xz]{1,3}(?:_{1,2}\p{L}+)+|[j-np-tv-xz]))(?![\p{L}\p{N}_])/u;

// "like + V_ing", "would like + to_V", "S_V_O" là công thức ngữ pháp.
const typedPuzzle = (x: string) => [...x.matchAll(new RegExp(TYPED.source, "gu"))].some((m) => !/^v_(?:ing|ed|s|es|inf)$|_v$|^s_v_o$/.test(m[0]));

// "h _ s p _ t _ l", "c _ u s _ n (cousin)" gõ cách từng chữ (khoá Explorer A1 28/12: 5 bài, để model tự khoét thì 9/9 lượt ra "h{{i}}sp{{i}}t{{a}}l"). "a _ c _ e" là dãy bảng chữ cái.
const SPACED = /(?<![\p{L}\p{N}_])[a-z_](?: [a-z_]){3,}(?![\p{L}\p{N}_])/gu;
const spacedPuzzle = (x: string) => [...x.matchAll(SPACED)].some(([m]) => {
    const slots = m.split(" ");
    const known = slots.flatMap((c, i) => (c === "_" ? [] : [{ code: c.charCodeAt(0), i }]));
    const run = (step: (k: { code: number; i: number }, at: number) => number) => new Set(known.map(step)).size === 1;
    // Hai phụ âm trở lên: "I _ a student" là câu khuyết một từ. "Chọn A _ B _ C" là tên lựa chọn, "c _ v _ c" là công thức.
    return known.length < slots.length && known.filter((k) => !/[aeiou]/.test(String.fromCharCode(k.code))).length >= 2
        && !run((k) => k.code - k.i) && !run((k, at) => k.code - at) && !/^(?:s _ v(?: _(?: [oc])?)?|v _ s(?: _(?: o)?)?|c _ v(?: _(?: c)?)?)$/.test(m);
});

// "Spelling practice for key job words like 'dentist'" (khoá Explorer A1 28/12: 7/8 lượt in "A {{1}} (dentist) checks your teeth." hay viết sẵn từ rồi khoét chữ) cũng là bài
// điền chữ cái. Chỉ nhận khi chủ đề nói rõ là từ vựng hay kể ra từ hai từ trở lên: "chính tả", "spelling" còn là tên của bài quy tắc, dấu câu, nghe viết, sửa lỗi.
const SPELL_HEAD = /^\s*(?:(?:(?:on|luyen) )?(?:viet )?chinh ta|(?:practi[cs](?:e|ing) )?spelling)\b(?!(?: practice)? (?:(?:rules?|and|va)\b|&))(?: practice\b)?/;
const SPELL_OTHER = /\b(?:with|that|end(?:ing)? in|rules? (?:for|of)|add(?:ing)?|them|irregular|past|plurals?|adverbs?|correct(?!ly)\w*|wrong|mis-?spel\w*|\w*scrambl\w*|jumbled|anagrams?|rearrang\w*|listen\w*|dictation|homophones?|confus\w*|silent|doubl\w*|sounds?|numbers?|names?(?! of)|british|punctuation|apostrophes?|commas?|full stops?|question marks?|grammar|capitals?|quy tac|dau (?:cau|phay|cham|hoi)|loi(?! chao)|sai|xep|nghe(?! nghiep)|phan biet|dong am|so sanh|ngu phap|viet hoa)\b/;
function spellsWords(topic: string): boolean {
    const head = SPELL_HEAD.exec(topic);
    if (!head || SPELL_OTHER.test(topic)) return false;
    const rest = topic.slice(head[0].length);
    if (/\b(?:words|nouns|vocabulary|names of|tu vung)\b/.test(rest)) return true;
    const words = rest.split(/:| [-–] /).pop()!.split(/[,;/&\n]|\b(?:and|va)\b/).map((w) => w.replace(/["'‘’“”.]/g, "").trim()).filter(Boolean);
    // "their, there", "big, bigger", "baby, babies": học sinh phải chọn hay biến đổi, từ khuyết in ra sẽ cho luôn đáp án.
    // shortcut: cặp khác nhau từ đầu ("which, witch", "man, men") vẫn lọt, cần bảng cặp từ khi giáo viên gặp.
    const alike = (a: string, b: string) => { let n = 0; while (n < a.length && a[n] === b[n]) n += 1; return n * 2 >= Math.min(a.length, b.length); };
    return words.length > 1 && words.every((w, i) => /^[a-z-]{3,}(?: [a-z-]+)?$/.test(w) && !words.some((other, j) => j < i && alike(other, w)));
}

export function letterGapLesson(input: { topic?: string | null; objective?: string | null }, teacher = ""): boolean {
    // Mục tiêu là của cả bài học (job gửi kèm mọi bài tập): chỉ xét khi chủ đề trống.
    const said = [input.topic?.trim() || input.objective, teacher].map((x) => plain(x ?? ""));
    const asked = said.map((x) => x.replace(NEGATED, " "));
    // "Spelling practice: food" với lời dặn "không khoét chữ" hay "cho khung từ" thì làm theo lời dặn.
    const otherwise = asked.some((x, i) => x !== said[i]) || said.some((x) => /\b(?:khong|not|no|n['’]t)\b[^.,;\n]{0,20}\b(?:khoet|khuyet)\b/.test(x)) || /(?<!\b(?:no|without|khong(?: \w+){0,2}) (?:a )?)\b(?:word[ -]?(?:bank|box)|(?:khung|hop) tu)\b/.test(said[1]!);
    return (asked.some((x) => new RegExp(TASK, "u").test(x) || typedPuzzle(x) || spacedPuzzle(x)) || (!otherwise && spellsWords(said[0]!))) && !asked.some((x) => LETTER_ANSWER.test(x));
}

export const LETTER_GAP_RULE = `This lesson practises spelling: the learner sees each word with some letters missing and writes the whole word. The app prints that gapped word next to every blank by itself, so you never write single letters, dashes or underscores, and never blank only part of a word. For each word the teacher lists (no list: 5 useful words of the topic) write one short, natural sentence that only that word completes, on its own line, with the whole word replaced by one blank: "Look at the {{1}} on the wall to know the time." with the answer "clock", "The farmer built a wooden {{2}} so the cows stay in the field." with the answer "fence". Never write a practised word itself in the title, in any sentence or as a picture caption: the learner would only copy it. No numbering and no instruction line.`;

/** Từ khuyết chữ: giữ chữ đầu, bỏ nguyên âm từ trái sang, không quá nửa số chữ; từ không có nguyên âm nào sau chữ đầu ("sky") thì bỏ chữ thứ hai. */
export function gapped(word: string): string {
    return word.trim().split(/\s+/).map((w) => {
        const letters = [...w];
        const vowels = letters.flatMap((c, i) => (i > 0 && /[aeiou]/i.test(c) ? [i] : []));
        const hidden = (vowels.length ? vowels : letters.length > 1 ? [1] : []).slice(0, Math.max(1, Math.floor(letters.length / 2)));
        return letters.map((c, i) => (hidden.includes(i) ? "_" : c)).join(" ");
    }).join(" / ");
}

/** Từ khuyết chữ server in sau ô thứ n. */
export const GAPPED_NOTE = String.raw`(?: \((?=[^()\n]* _)[^()\n]*\))?`;

/** Em chỉ gõ chữ còn thiếu ("e") thì bị chấm sai: dòng đầu nói rõ phải viết cả từ. */
const HOW_TO = "Write the whole word in each blank.";
const PUZZLE = String.raw`(?:(?<![\p{L}_{])(?=[\p{L} ]*_)(?:[\p{L}_] ){2,}[\p{L}_](?![\p{L}_])|(?<![\p{L}_])(?=\p{L}*_)[\p{L}_]{2,}(?![\p{L}_]))`;
/** Từ khuyết `puzzle` có phải của đáp án `word` không; chỉ toàn gạch thì của từ nào cũng được. */
const fits = (puzzle: string, word: string) =>
    !/\p{L}/u.test(puzzle) || new RegExp(`^${puzzle.replaceAll(" ", "").replace(/_+/g, (m) => `.{1,${m.length + 2}}`)}$`, "iu").test(word.replace(/[^\p{L}]/gu, ""));

/** Câu của model → bài khuyết chữ: bỏ số thứ tự và từ khuyết model tự viết, in từ khuyết sau mỗi ô. Ném lỗi khi ô chỉ là một phần của từ hay câu còn từ khuyết không phải của ô. */
export function printGaps(text: string, blanks: { answers: string[] }[]): string {
    const clean = text
        .replace(/^[ \t]*(?:\d{1,2}[.)]|[-•*])[ \t]+/gmu, "")
        // "(s _ n n y)", "(b_lcony)", "v_t: {{1}}", "w _ t _ r {{1}}" model tự viết cạnh ô: server in lại cho đúng.
        .replace(/[ \t]*\([^(){}\n]*_[^(){}\n]*\)/gu, "")
        .replace(new RegExp(String.raw`(\}\}[ \t]*[:=→–-]*[ \t]*)?(${PUZZLE})([ \t]*[:=→–-]+[ \t]*|[ \t]*(?=\{\{))?`, "gu"), (_m, before: string | undefined, puzzle: string, after: string | undefined) => {
            if ((before === undefined && after === undefined) || !blanks.some((b) => fits(puzzle, b.answers[0] ?? ""))) {
                throw new Error(`the text contains the gapped word "${puzzle}"; the app prints the missing-letter puzzles by itself, so replace the practised word with its blank and write every other word in full`);
            }
            return before === undefined ? "" : "}} ";
        })
        .replace(/[ \t]+(?=[.,!?)])/g, "");
    blanks.forEach((b, i) => {
        const word = b.answers[0] ?? "";
        if (!clean.includes(`{{${i + 1}}}`)) throw new Error(`the text has no {{${i + 1}}} for blank ${i + 1}; write each blank inside its sentence`);
        if (new RegExp(String.raw`\p{L}\{\{${i + 1}\}\}|\{\{${i + 1}\}\}\p{L}`, "u").test(clean) || [...word.matchAll(/\p{L}/gu)].length < 2) {
            throw new Error(`blank ${i + 1} (answer "${word}") hides only part of a word; the app prints the missing-letter puzzle by itself, so replace the whole word with one blank and give the whole word as the answer, for example "Look at the {{1}} on the wall to know the time." with the answer "clock"`);
        }
    });
    return `${HOW_TO}\n${clean.replace(/\{\{(\d+)\}\}/g, (tag, n: string) => (blanks[Number(n) - 1] ? `${tag} (${gapped(blanks[Number(n) - 1]!.answers[0]!)})` : tag)).replace(/[ \t]{2,}/g, " ").trim()}`;
}

/** Bản dịch đổi đáp án thì từ khuyết cạnh ô không còn đúng, dù model dịch viết lại nó ("( N _ c k )") hay dời đi chỗ khác trong câu. */
export const dropStaleGaps = (text: string, blanks: { answers: string[] }[], before: { text: string; blanks: { answers: string[] }[] }) =>
    before.blanks.reduce((t, b, i) => {
        const old = gapped(b.answers[0] ?? "");
        // Bài gốc không có từ khuyết đó thì ngoặc có gạch dưới là chữ của bài ("def {{1}}(num_a, num_b)").
        if (!old.includes("_") || !before.text.includes(`{{${i + 1}}} (${old})`) || old === gapped(blanks[i]?.answers[0] ?? "")) return t;
        return t.replace(new RegExp(String.raw`(\{\{${i + 1}\}\})[ \t]*\([^(){}\n]*_[^(){}\n]*\)`, "g"), "$1").replaceAll(` (${old})`, "").replaceAll(`(${old})`, "");
    }, text);

const flat = (s: string) => ` ${s.toLowerCase().replace(/[^\p{L}\p{N}']+/gu, " ").trim()} `;
/** Từ đang luyện mà bài viết sẵn ở tên bài hay câu khác: em chỉ việc chép. */
export function shownWord(title: string, text: string, blanks: { answers: string[] }[]): string | null {
    const shown = `${title} ${text.replace(HOW_TO, " ").replace(/\([^()\n]*_[^()\n]*\)/g, " ")}`;
    // "Your uncle's child" cũng in sẵn "uncle".
    const seen = flat(shown) + flat(shown.replace(/['’]s(?!\p{L})/giu, ""));
    return blanks.map((b) => b.answers[0]!).find((w) => [w, `${w}s`].some((x) => seen.includes(flat(x)))) ?? null;
}

/**
 * "The child of your aunt or uncle is your {{3}}" trong bài cũng hỏi "aunt" (khoá Explorer A1 28/12: 15/24 bài lộ một từ, bảo model làm lại vẫn vậy): bỏ dòng để lộ;
 * dòng đó hỏi từ giáo viên nêu (`asked`) thì bỏ dòng của từ bị lộ. Không bỏ từ giáo viên nêu, giữ ít nhất `least` ô; còn lộ thì `shownWord` báo model.
 */
export function dropLeaks<B extends { answers: string[] }>(text: string, blanks: B[], asked: string, least = 2): { text: string; blanks: B[] } {
    // "boxes" ↔ "box", "strawberries" ↔ "strawberry", "uncle's" ↔ "uncle": cắt mạnh tay, trùng nhầm thì chỉ là không bỏ.
    const stem = (w: string) => w.replace(/^'+|'s?$|'+$/g, "").replace(/y$/, "i").replace(/(?:e?s)*e?$/, "");
    const named = new Set(flat(asked).trim().split(" ").map(stem));
    // Giáo viên gõ cả gạch thừa ("h_m_w_r_k", "s_h_u_l_d_r"): gạch là mấy chữ cũng được, nhận nhầm thì chỉ là không bỏ.
    const puzzles = [...asked.matchAll(new RegExp(PUZZLE, "gu"))].filter((m) => /\p{L}/u.test(m[0])).map((m) => new RegExp(`^${m[0].replaceAll(" ", "").replace(/_+/g, ".*")}s?$`, "iu"));
    const listed = (word: string) => puzzles.some((p) => p.test(word.replace(/[^\p{L}]/gu, ""))) || flat(word).trim().split(" ").every((w) => named.has(stem(w)) || puzzles.some((p) => p.test(w)));
    const asks = (line: string) => [...line.matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1]));
    const all = text.split("\n");
    let lines = all;
    const canDrop = (line: string) => asks(line).every((n) => !listed(blanks[n - 1]!.answers[0]!)) && (!asks(line).length || lines.flatMap(asks).length - asks(line).length >= least);
    for (let changed = true; changed; ) {
        changed = false;
        for (const n of lines.flatMap(asks)) {
            const leak = lines.find((l) => shownWord("", l, [blanks[n - 1]!]));
            if (leak === undefined) continue;
            const drop = [leak, lines.find((l) => asks(l).includes(n))!].filter(canDrop).sort((a, b) => asks(a).length - asks(b).length)[0];
            if (drop === undefined) continue;
            lines = lines.filter((l) => l !== drop);
            changed = true;
            break;
        }
    }
    if (lines.length === all.length) return { text, blanks };
    const kept = lines.flatMap(asks);
    return { text: lines.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\{\{(\d+)\}\}/g, (_, n: string) => `{{${kept.indexOf(Number(n)) + 1}}}`), blanks: kept.map((n) => blanks[n - 1]!) };
}

const NAMED_LETTER = [
    /(?<!\p{L})(?<!(?:word|words|từ|tiếng) )["'“‘*]{1,2}(\p{L})["'”’*]{1,2}(?!\p{L})/gu,
    /(?<!\p{L})(?:chữ(?: cái)?|nguyên âm|letters?|vowels?) (\p{L})(?!\p{L})/gu,
    // "The missing letter is a vowel": "a" ở đây là mạo từ.
    /(?:letters?|vowels?|chữ|thiếu)(?!\p{L})[^.!?]*(?<!\p{L})(?:is|are|là) ["'“‘*]*(\p{L})(?!["'”’*]*\p{L}|\s+(?!(?:and|or|và|hoặc)(?!\p{L}))\p{L})/gu,
];
/** Gợi ý nói thẳng một chữ còn thiếu ("The missing letter is "e"", "n-e-c-k") của ô thứ n. Nhắc lại chữ em đã gõ (`typed`) thì không lộ. */
export function namesMissingLetter(hint: string, text: string, n: number, word: string, typed = ""): boolean {
    if (!new RegExp(String.raw`\{\{${n}\}\} \([^()\n]* _`).test(text)) return false;
    const letters = [...word.toLowerCase().replace(/[^\p{L}]/gu, "")];
    const slots = [...gapped(word).toLowerCase().replace(/[^\p{L}_]/gu, "")];
    const missing = letters.filter((_, i) => slots[i] === "_");
    // Đánh vần cả từ, hay viết liền các chữ khuyết cạnh nhau ("The missing letters are "ou"" của "house").
    const runs = [...slots.join("").matchAll(/_{2,}/g)].map((m) => letters.slice(m.index, m.index + m[0].length).join(""));
    if (new RegExp(`(?<!\\p{L})${letters.join("[-–·, ]+")}(?!\\p{L})`, "iu").test(hint) || runs.some((r) => new RegExp(`["'“‘*]${r}["'”’*]`, "iu").test(hint))) return true;
    return hint.toLowerCase().split(/(?<=[.!?])\s+|\n/).some((sentence) =>
        NAMED_LETTER.flatMap((re) => [...sentence.matchAll(re)].map((m) => m[1]!))
            .some((x) => missing.includes(x) && x !== typed.trim().toLowerCase() && (!slots.includes(x) || /missing|thiếu/u.test(sentence))));
}
