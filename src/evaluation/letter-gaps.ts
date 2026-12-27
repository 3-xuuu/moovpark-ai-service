/**
 * Bài điền tiếng Anh "điền chữ cái còn thiếu" ("Fill letters: shoulder, neck", "điền chữ cái còn thiếu balloon, candle"). Để model tự khoét thì hay hỏng (prod 27/12,
 * giáo trình Explorer A1, 16/18 bài): thừa chữ ("a{{1}}bove" đáp án "b"), sót từ, câu nói luôn từ đó, hay chỉ để trống cả từ mà không cho chữ nào.
 * Nên model chỉ viết câu gợi nghĩa có ô cả từ, server in từ khuyết chữ sau ô: "Your {{1}} (n _ c k) is under your head.".
 */
const plain = (s: string) => s.normalize("NFC").toLowerCase().replace(/đừng|tránh/g, "khong").normalize("NFD").replace(/\p{M}/gu, "").replace(/đ/g, "d");
// "Fill in the letter to your friend" (viết thư), "capital letters" (viết hoa) là bài khác.
const TASK = String.raw`(?:\bfill(?: in)?(?: with)?(?: the| all)?(?: missing| correct| right)? letters\b(?! (?:to (?!complete|make|finish|spell)|for |from ))|\bmissing (?:letter|vowel)s?\b|\bdien (?:cac |nhung )?chu cai\b|\bchu cai (?:con |bi )?thieu\b)`;
// "Không dùng dạng điền chữ cái còn thiếu", "Do not use missing letters".
const NEGATED = new RegExp(String.raw`(?:\b(?:khong|not|never|without|avoid)\b|n['’]t\b)[^.,;:\n]{0,40}?${TASK}|\bno (?=missing|fill)${TASK}`, "gu");
// Bảng chữ cái, điền chữ A–H để ghép cặp hay chọn đáp án: chữ cái là đáp án. Luyện âm (sh/ch), chữ đầu, chữ cuối, chữ câm: từ khuyết in ra sẽ cho luôn chữ đang luyện.
const LETTER_ANSWER = /\balphabet|\bbang chu cai\b|\ba *(?:(?:-|–|den|to) *[b-h]|(?:[,/]|or|hoac) *[bcdfgh])\b|\b(?:first|last|final|initial|beginning|silent|double) (?:letter|consonant|sound)s?\b|\b(?:chu cai|chu|am) (?:dau|cuoi|cam|doi)\b|(?<![\p{L}_])(?:sh|ch|th|wh|ph|ck|kn|wr|qu|ng|ee|oo|ea|oa|ou|ow)(?![\p{L}_])/u;
// Giáo viên gõ sẵn từ khuyết: "h_sp_tal", "c_nema", "kitch_n". "present_simple", "be_going_to", "part_b" là tên bài, tên file.
const TYPED = /(?<![\p{L}\p{N}_])(?:[b-df-hj-np-tv-xz]{1,3}(?:_{1,2}\p{L}+)+|\p{L}+_{1,2}(?:[b-df-hj-np-tv-xz]{1,3}(?:_{1,2}\p{L}+)+|[j-np-tv-xz]))(?![\p{L}\p{N}_])/u;

export function letterGapLesson(input: { topic?: string | null; objective?: string | null }, teacher = ""): boolean {
    // Mục tiêu là của cả bài học (job gửi kèm mọi bài tập): chỉ xét khi chủ đề trống.
    const asked = [input.topic?.trim() || input.objective, teacher].map((x) => plain(x ?? "").replace(NEGATED, " "));
    return asked.some((x) => new RegExp(TASK, "u").test(x) || TYPED.test(x)) && !asked.some((x) => LETTER_ANSWER.test(x));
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
        .replace(/[ \t]*\([^()\n]*_[^()\n]*\)/gu, "")
        .replace(new RegExp(String.raw`(\}\}[ \t]*[:=→–-]*[ \t]*)?(${PUZZLE})([ \t]*[:=→–-]+[ \t]*|[ \t]*(?=\{\{))?`, "gu"), (_m, before: string | undefined, puzzle: string, after: string | undefined) => {
            if ((before === undefined && after === undefined) || !blanks.some((b) => fits(puzzle, b.answers[0] ?? ""))) {
                throw new Error(`the text contains the gapped word "${puzzle}"; the app prints the missing-letter puzzles by itself, so replace the practised word with its blank and write every other word in full`);
            }
            return before === undefined ? "" : "}} ";
        })
        .replace(/[ \t]+(?=[.,!?])/g, "");
    blanks.forEach((b, i) => {
        const word = b.answers[0] ?? "";
        if (new RegExp(String.raw`\p{L}\{\{${i + 1}\}\}|\{\{${i + 1}\}\}\p{L}`, "u").test(clean) || [...word.matchAll(/\p{L}/gu)].length < 2) {
            throw new Error(`blank ${i + 1} (answer "${word}") hides only part of a word; the app prints the missing-letter puzzle by itself, so replace the whole word with one blank and give the whole word as the answer, for example "Look at the {{1}} on the wall to know the time." with the answer "clock"`);
        }
    });
    return `${HOW_TO}\n${clean.replace(/\{\{(\d+)\}\}/g, (tag, n: string) => (blanks[Number(n) - 1] ? `${tag} (${gapped(blanks[Number(n) - 1]!.answers[0]!)})` : tag)).replace(/[ \t]{2,}/g, " ").trim()}`;
}

/** Bản dịch đổi đáp án thì từ khuyết của từ cũ không còn đúng. */
export const dropStaleGaps = (text: string, blanks: { answers: string[] }[]) =>
    text.replace(new RegExp(String.raw`(\{\{(\d+)\}\})(${GAPPED_NOTE})`, "g"), (m, tag: string, n: string, note: string) => (note && note !== ` (${gapped(blanks[Number(n) - 1]?.answers[0] ?? "")})` ? tag : m));

/** Từ đang luyện mà bài viết sẵn ở tên bài hay câu khác: em chỉ việc chép. */
export function shownWord(title: string, text: string, blanks: { answers: string[] }[]): string | null {
    const flat = (s: string) => ` ${s.toLowerCase().replace(/[^\p{L}\p{N}']+/gu, " ").trim()} `;
    const seen = flat(`${title} ${text.replace(HOW_TO, " ").replace(/\([^()\n]*_[^()\n]*\)/g, " ")}`);
    return blanks.map((b) => b.answers[0]!).find((w) => [w, `${w}s`].some((x) => seen.includes(flat(x)))) ?? null;
}

/** Gợi ý nói thẳng một chữ còn thiếu ("The missing letter is "e"") của ô thứ n. */
export function namesMissingLetter(hint: string, text: string, n: number, word: string): boolean {
    if (!new RegExp(String.raw`\{\{${n}\}\} \([^()\n]* _`).test(text)) return false;
    const shown = gapped(word).toLowerCase();
    const missing = [...word.toLowerCase()].filter((c, i) => /\p{L}/u.test(c) && gapped(word).replaceAll(" / ", "|").replaceAll(" ", "")[i] === "_");
    return [...hint.toLowerCase().matchAll(/(?<!\p{L})(?:["'“‘](\p{L})["'”’]|(?:chữ(?: cái)?|nguyên âm|letters?|vowels?) (\p{L}))(?!\p{L})/gu)]
        .some((m) => missing.includes((m[1] ?? m[2])!) && (!shown.includes((m[1] ?? m[2])!) || /missing|thiếu/u.test(hint.toLowerCase())));
}
