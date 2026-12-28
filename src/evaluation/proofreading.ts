/**
 * Bài điền tiếng Anh "sửa chữ viết hoa, dấu câu" ("Correcting capitalization and punctuation in simple sentences"). Để model tự khoét thì hỏng gần hết (Explorer A1,
 * prod + chạy thật 28/12): ô đặt ở chỗ không ai điền được ("2. we walked along the beach[We]", đáp án ". I"), hay chỉ hỏi từ vựng ("The pirate found a [map].").
 * Nên mỗi dòng là một câu có đúng một lỗi, ô đứng sau câu; server in lại từng dòng và kiểm lỗi đó có thật.
 */
// "Trạng từ đứng đầu câu" bỏ dấu thành "dau cau" như "dấu câu" (review 28/12).
const plain = (s: string) => s.normalize("NFC").replace(/đầu câu/giu, " ").normalize("NFD").replace(/\p{M}/gu, "").replace(/đ/gi, "d").toLowerCase();
const LESSON = /\bcapitali[sz](?:ation|ing|ed?)\b|\bcapital[- ]letters?\b|\b(?:using|use(?: of)?) capitals\b|\bpunctuation\b|\bfull[- ]?stops?\b|\bquestion marks?\b|\bapostrophes?\b|\b(?:viet|chu|in) hoa\b|\bdau cau\b|\bdau cham\b|\bdau hoi cham\b|\bnhay don\b/;
// Dấu phẩy, dấu ngoặc kép cần nói rõ chỗ đặt, bảng chữ cái thì chữ cái là đáp án: khuôn này không ra được.
const OTHER = /\balphabet|\bbang chu cai\b|\bcommas?\b|\bphay\b|\bspeech marks?\b|\bquotation\b|\bngoac kep\b|\bcolons?\b|\bsemicolons?\b|\bhyphens?\b|\bexclamation\b|\bcham than\b|\bmissing letters?\b|\b(?:small|lower ?case) letters?\b|\bsmall and capital\b|\bchu thuong\b|\ba ?(?:-|–|to|den) ?z\b|\baa,? ?bb\b|\ba, ?b\b/;
export const proofLesson = (topic: string, teacher: string): boolean => LESSON.test(plain(topic)) && !OTHER.test(plain(`${topic} ${teacher}`));

export const PROOF_RULE = `This lesson practises correcting capital letters and punctuation. The app prints the instruction and the labels, so "text" holds only the items, one per line: a short sentence with exactly ONE mistake, then " → " and the blank. Two kinds of item; use only the kind the topic names, or both when it names both:
- one word that needs a capital letter (a day, a month, a name or place of one word, "I", the first word) or its apostrophe: "We play football on sunday. → {{1}}" with the answer "Sunday"; "My sister doesnt like milk. → {{2}}" with the answer "doesn't".
- the mark that is missing at the end, only a full stop or a question mark: "Where do you live → {{3}}" with the answer "?".
Everything else in the sentence is correct: when the first word is the mistake, every name in that sentence keeps its capital letter. No tag questions ("dont you"), no comma needed anywhere. Never put a blank inside a sentence, never blank a word that is already right. Seasons, school subjects and family words stay in small letters. Write 4 or 5 items, or exactly the number the teacher asks for.`;

const HOW_TO = "Each sentence has one mistake. Write the correct word or the missing mark.";
const key = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, "").replace(/\s+/g, " ").trim();
// Tên người, tên nơi model hay dùng: "my name is sam. → [My]" còn lỗi thứ hai ở "sam" (chạy thật 28/12).
const CAPITALS = /(?<![\p{L}'’])(?:mondays?|tuesdays?|wednesdays?|thursdays?|fridays?|saturdays?|sundays?|january|february|april|june|july|august|september|october|november|december|english|french|spanish|chinese|japanese|vietnamese|american|i|london|paris|england|america|australia|france|spain|italy|japan|china|korea|vietnam|hanoi|viet nam|danang|saigon|sam|tom|ben|anna|john|sarah|lucy|peter|mary|jane|fred|charlie|sally|vicky|kim|mai|lan|nam)(?:['’]\p{L}+)?(?!\p{L})/gu;
/** Câu chắc chắn là câu hỏi hay câu kể; "Do your homework", "When it rains, …", "What a nice day" thì null. */
const ASKS = /^(?!what an? )(?:(?:what|where|who|why|how)['’]?s?|whose|which|when (?:do|does|did|is|are|was|were|can|will)|is|are|am|was|were|does|did|can|could|will (?:i|you|we|they|he|she|it|the)|would|shall|should|may (?:i|we)|(?:isn|aren|wasn|weren|doesn|didn|can|couldn|won|wouldn|shouldn)['’]?t|(?:do|don['’]?t|have|haven['’]?t|has|hasn['’]?t) (?:i|you|we|they|he|she|it))(?!\p{L})/iu;
const TELLS = /^(?:i|you|he|she|it|we|they|my|your|his|her|our|their|the|this|that|there)(?!\p{L})/iu;
// "How are you? i am fine.": xét câu cuối; "This is nice, isnt it?" có thể là câu hỏi đuôi.
const endMark = (s: string) => {
    const last = s.split(/[.?!]\s+/).at(-1)!;
    return ASKS.test(last) ? "?" : TELLS.test(last) && !last.includes(",") ? "." : null;
};
// Viết thường là đúng: hỏi những từ này là dạy sai.
const LOWER = /^(?:spring|summer|autumn|winter|maths?|music|science|history|geography|art|mum|mom|dad|mother|father|brother|sister|grandma|grandpa|aunt|uncle|teacher|doctor)$/;
const upper = (s: string) => s.replace(/\p{L}/u, (c) => c.toUpperCase());

/** Dòng của model → "1. We play football on sunday. → Correct word: {{1}}". Ném lỗi khi dòng không có đúng một lỗi mà đáp án sửa được. */
export function printProof(text: string, blanks: { answers: string[]; caseSensitive: boolean }[]): string {
    const lines = text.split("\n").filter((l) => /\{\{\d+\}\}/.test(l));
    const items = lines.map((line) => {
        const m = /^\s*(?:(?:\d{1,2}|[a-h])[.)]|[-•*])?\s*(.*?)\s*(?:→|->|=>|—|–|\||\()?\s*(?:[\p{L} ]{3,30}:)?\s*\{\{(\d+)\}\}\s*\)?[.]?\s*$/u.exec(line.replace(/\s+/g, " "));
        const at = Number(m?.[2]);
        const blank = blanks[at - 1];
        const bad = (why: string) => new Error(`the line "${line.trim().slice(0, 120)}" ${why}; write each item as one sentence with one mistake, then " → " and the blank: "We play football on sunday. → {{1}}" with the answer "Sunday", "Where do you live → {{2}}" with the answer "?"`);
        if (!m || !blank || /\{\{/.test(m[1]!) || key(m[1]!).split(" ").length < 2) throw bad("does not have its sentence first and its one blank after it");
        const answer = blank.answers[0]!.trim();
        let sentence = m[1]!.replace(/[*_"“”]/g, "").trim();
        const mark = !/[\p{L}\p{N}]/u.test(answer);
        if (mark) {
            if (!/^[.?]$/.test(answer)) throw bad(`has the answer "${answer}", which is not a full stop or a question mark`);
            if (/[.?!,;:]$/.test(sentence)) throw bad("already ends with a mark, so nothing is missing");
            const right = endMark(sentence);
            if (right && right !== answer) throw bad(`needs "${right}" at the end, not "${answer}"`);
        } else {
            const word = answer.replace(/[.?!,]+$/, "");
            const wrong = sentence.match(/[\p{L}\p{N}'’]+/gu)?.map((_, i, all) => all.slice(i, i + word.split(/\s+/).length).join(" ")).filter((x) => key(x) === key(word)) ?? [];
            if (!wrong.length) throw bad(`does not contain the word that "${word}" corrects`);
            if (wrong.every((x) => x.replace(/’/g, "'") === word.replace(/’/g, "'"))) throw bad(`already shows "${word}" written correctly`);
            blank.answers = [word];
            if (LOWER.test(word.toLowerCase()) && word !== word.toLowerCase() && !key(sentence).startsWith(key(word))) throw bad(`asks for "${word}", but that word stays in small letters`);
            if (word === word.toLowerCase() && (`${key(sentence)} `.startsWith(`${key(word)} `) || word.replace(CAPITALS, "") !== word)) throw bad(`has the answer "${word}", which needs a capital letter`);
            // Dấu cuối câu thiếu hay sai là lỗi thứ hai: server đặt lại.
            const end = endMark(sentence);
            if (!/[.?!]$/.test(sentence)) sentence += end ?? ".";
            else if (end === "?" && sentence.endsWith(".")) sentence = sentence.replace(/\.+$/, "?");
        }
        // Từ cuối câu: em viết cả dấu chấm ("London.") cũng đúng.
        const last = !mark && key(sentence).endsWith(key(blank.answers[0]!)) ? [blank.answers[0]!, `${blank.answers[0]!}${sentence.at(-1)}`] : null;
        // Chỉ một lỗi mỗi câu: chữ đầu câu, thứ, tháng, "I" mà ô này không hỏi thì server viết hoa lại.
        const asked = mark ? [] : key(blank.answers[0]!).split(" ");
        if (!asked.includes(key(sentence.split(/\s+/)[0]!))) sentence = upper(sentence);
        sentence = sentence.replace(CAPITALS, (w) => (asked.includes(key(w)) ? w : w.split(" ").map(upper).join(" ")));
        if (mark) blank.answers = [answer];
        if (last) blank.answers = last;
        blank.caseSensitive = true;
        return { at, line: `${sentence} → ${mark ? "Missing mark" : "Correct word"}: {{${at}}}` };
    });
    if (items.length !== blanks.length) throw new Error(`the text has ${items.length} items but blanks has ${blanks.length}; write one item per line, each with its own blank`);
    return `${HOW_TO}\n\n${items.map((x, i) => `${i + 1}. ${x.line}`).join("\n")}`;
}
