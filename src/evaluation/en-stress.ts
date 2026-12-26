import { STRESS_WORDS } from "./en-stress-words.js";

/**
 * Câu trắc nghiệm trọng âm tiếng Anh: tra từ điển thay vì hỏi AI. Đo 27/12: AI soạn bài đánh dấu "banana" trong khi "computer" cũng nhấn âm 2, còn lượt AI kiểm
 * thì nghe ra "BE-gin-ning", "hos-PIT-al" nên chặn cả câu đúng (3/18 câu ra 422, 2/18 câu chỉ còn 2–3 lựa chọn).
 */
const STRESS = new Map<string, { at: number; syllables: number[] }>();
for (const [key, words] of Object.entries(STRESS_WORDS)) {
    const [at, syllables] = key.split("/") as [string, string];
    for (const word of words.split(" ")) STRESS.set(word, { at: Number(at), syllables: syllables.split(",").map(Number) });
}
/** Danh từ/tính từ nhấn âm 1, động từ nhấn âm 2: chỉ biết khi lựa chọn ghi từ loại ("record (noun)"). */
const NOUN_VERB = new Set("record present object import export increase decrease progress protest conduct conflict contrast contract insult permit rebel refund suspect subject project reject extract desert perfect produce transport".split(" "));
/** Từ thay vào chỗ lựa chọn hỏng: quen thuộc với học sinh, giọng Anh và giọng Mỹ nhấn như nhau. */
const BANK: Record<string, string> = {
    "1/2": "happy table water teacher doctor winter summer garden window yellow picture kitchen monkey pencil river sister mountain lesson market",
    "2/2": "begin decide arrive agree enjoy forget believe relax invite repeat explain hotel police become prefer behind surprise",
    "1/3": "hospital holiday animal elephant beautiful president exercise yesterday telephone photograph dangerous medicine",
    "2/3": "banana computer tomorrow together important remember potato beginning expensive adventure umbrella exciting musician pollution",
    "3/3": "understand afternoon engineer volunteer recommend introduce disagree entertain",
    "1/4": "television supermarket helicopter dictionary kindergarten",
    "2/4": "experience technology photography community biology geography security activity original",
    "3/4": "education information conversation population celebration competition situation scientific",
    "2/5": "vocabulary immediately",
    "3/5": "university opportunity electricity international",
    "4/5": "communication organization examination pronunciation",
};
const ORDINALS: [RegExp, number][] = [[/^(?:first|1st|nhất|đầu|một|1)/, 1], [/^(?:second|2nd|hai|2)/, 2], [/^(?:third|3rd|ba|3)/, 3], [/^(?:fourth|4th|tư|bốn|4)/, 4]];
const COUNTS: [RegExp, number][] = [[/(?:two|2)-? ?syllable|(?:hai|2) âm tiết/, 2], [/(?:three|3)-? ?syllable|(?:ba|3) âm tiết/, 3], [/(?:four|4)-? ?syllable|(?:bốn|4) âm tiết/, 4]];

/** Đề hỏi gì: số = "từ nào nhấn âm n", "odd" = "từ nào nhấn khác các từ kia"; kiểu khác → null. */
function asked(question: string): number | "odd" | null {
    const q = question.normalize("NFC").toLowerCase().replace(/[*_"“”'’]/g, "");
    // "Minh feels stressed", "teen stress" là chuyện căng thẳng, không phải trọng âm.
    const phonetic = /trọng âm/.test(q) || (/(?<!\p{L})stress/u.test(q) && /syllable|stress (?:pattern|position)|(?:main|primary|(?<!the )word) stress|different stress (?:from|to|than)|stressed (?:on|differently)/.test(q));
    // "đổi trọng âm khi làm danh từ, động từ", câu phủ định, hỏi cả câu, trọng âm phụ, đếm âm tiết từ cuối lên: để lượt AI kiểm.
    if (!phonetic || /(?<!\p{L})(?:not|doesnt|isnt|except|incorrect|sentence|pair|nouns?|verbs?|shifts?|secondary|from the (?:end|right|back|last)|backwards?|penultimate|meaning|không|nghĩa|câu nào|cặp|danh từ|động từ|trọng âm phụ|từ (?:cuối|dưới|phải|sau) (?:lên|sang|về|ra|trở)|(?:tính|kể|đếm) từ (?:bên )?(?:cuối|dưới|phải|sau)|âm tiết (?:thứ )?[\p{L}\d]+ từ (?:cuối|dưới|phải))(?!\p{L})/u.test(q)) return null;
    const named = [...q.matchAll(/(first|second|third|fourth|last|\d(?:st|nd|rd|th))(?: \([^)]*\))? syllable|(?<!(?:hai|ba|bốn|\d) )âm tiết (?:thứ )?(nhất|đầu|một|hai|ba|tư|bốn|cuối|\d)/gu)].map((m) => m[1] ?? m[2]!);
    const odd = /different|differ|odd one|khác/.test(q);
    if (!named.length) return odd ? "odd" : null;
    const at = ORDINALS.find(([re]) => re.test(named[0]!))?.[1];
    return at && !odd && new Set(named).size === 1 ? at : null;
}
/** Chỗ nhấn và số âm tiết của một lựa chọn; từ không có trong bảng, hay phải biết từ loại mà không ghi → undefined. */
function look(option: string): { at: number; syllables: number[] } | undefined {
    const m = /^\**([a-z]+)\**(?:\s*\((n|v|adj|noun|verb|adjective|danh từ|động từ|tính từ)\.?\))?[.\s]*$/.exec(option.normalize("NFC").trim().toLowerCase());
    if (!m) return undefined;
    if (NOUN_VERB.has(m[1]!)) return m[2] ? { at: /^(?:v|động)/.test(m[2]) ? 2 : 1, syllables: [2] } : undefined;
    return STRESS.get(m[1]!);
}

/**
 * Sửa câu trọng âm theo từ điển: đánh dấu lại đáp án, thay từ làm câu có hai đáp án (hay từ không tra được), viết lời giải. Không phải câu trọng âm hay dưới
 * hai lựa chọn tra được → null (lượt AI kiểm xét như câu khác). `min`: ít lựa chọn hơn thì thêm từ (giáo viên dặn số lựa chọn thì truyền 0).
 */
export function fixStressQuestion(question: string, options: { text: string; correct: boolean }[], vietnamese: boolean, rng: () => number, min = 4): { question: string; options: { text: string; correct: boolean }[]; explanation: string } | null {
    const want = asked(question);
    if (!want || options.filter((o) => o.correct).length !== 1) return null;
    const found = options.map((o) => look(o.text));
    if (found.filter(Boolean).length < 2) return null;
    const exact = COUNTS.find(([re]) => re.test(question.normalize("NFC").toLowerCase()))?.[1];
    // Đề nói "two-syllable words" mà có "computer" thì cũng phải thay từ đó.
    const at = found.map((f) => (f && (!exact || f.syllables.includes(exact)) ? f.at : undefined));
    const sizes = found.flatMap((f) => f?.syllables[0] ?? []).sort((a, b) => a - b);
    const size = exact ?? sizes[sizes.length >> 1]!;
    const words = options.map((o) => o.text);
    const pick = (stress: number): string | undefined => {
        const used = `${question} ${words.join(" ")}`.toLowerCase();
        for (const n of [size, 2, 3, 4, 5]) {
            const free = (BANK[`${stress}/${n}`] ?? "").split(" ").filter((w) => w && !used.includes(w));
            if (free.length && (n === size || !exact)) return free[Math.floor(rng() * free.length)];
        }
        return undefined;
    };
    // Thử mọi cách (từ nào là đáp án, các từ kia nhấn âm mấy), lấy cách phải thay ít từ nhất; ngang nhau thì giữ đáp án model đánh dấu.
    const other = (stress: number) => (stress === 1 ? 2 : 1);
    const need = (i: number, right: number, rest: number): number | undefined => {
        if (want === "odd") return i !== right ? (at[i] === rest ? undefined : rest) : at[i] === undefined || at[i] === rest ? other(rest) : undefined;
        return i === right ? (at[i] === want ? undefined : want) : at[i] === undefined || at[i] === want ? other(want) : undefined;
    };
    const plans = options.flatMap((o, right) => (want === "odd" ? [1, 2, 3, 4] : [0]).map((rest) => {
        const changes = words.map((_, i) => need(i, right, rest));
        return { right, changes, cost: changes.filter(Boolean).length - (o.correct ? 0.5 : 0) };
    }));
    const { right, changes } = plans.reduce((best, p) => (p.cost < best.cost ? p : best));
    let text = question;
    const spots = (w: string) => [...text.matchAll(new RegExp(`(?<!\\p{L})${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?!\\p{L})`, "giu"))];
    const listed = words.every((w) => spots(w).length);
    for (const i of words.keys()) {
        const stress = changes[i];
        if (stress === undefined) continue;
        const word = pick(stress);
        if (!word) return null;
        // Đề có khi chép sẵn các từ ("1. family 2. banana"): đổi chỗ cuối, vì chữ "different" còn nằm trong chính câu hỏi.
        const spot = listed ? spots(words[i]!).at(-1) : undefined;
        if (spot) text = text.slice(0, spot.index) + word + text.slice(spot.index + spot[0].length);
        [words[i], at[i]] = [/^\p{Lu}/u.test(words[i]!) ? word[0]!.toUpperCase() + word.slice(1) : word, stress];
    }
    // "khác ba từ còn lại" mà chỉ có 2–3 lựa chọn: thêm cho đủ.
    const filler = want === "odd" ? at.find((a, i) => i !== right && a !== undefined)! : other(want);
    for (let word; words.length < min && (word = pick(filler)); at.push(filler)) words.push(word);
    const groups = [...new Set(at as number[])].sort((a, b) => a - b).map((n) => {
        const list = words.filter((_, i) => at[i] === n).join(", ");
        return vietnamese ? `Trọng âm rơi vào âm tiết thứ ${["nhất", "hai", "ba", "tư", "năm", "sáu"][n - 1]}: ${list}.` : `Main stress on the ${["first", "second", "third", "fourth", "fifth", "sixth"][n - 1]} syllable: ${list}.`;
    });
    return { question: text, options: words.map((w, i) => ({ text: w, correct: i === right })), explanation: groups.join(" ") };
}
