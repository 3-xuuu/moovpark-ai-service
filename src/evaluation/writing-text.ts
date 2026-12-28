import type { ReplyLanguage } from "./reply-language.js";

/** Câu chữ do code viết trong chấm viết (không qua model), theo ngôn ngữ nhận xét. Cặp = [việc nên làm, tóm tắt]. */
export interface WritingText {
    TOO_SHORT: (min: number) => [string, string];
    NO_CONTENT: [string, string];
    WRONG_LANGUAGE: [string, string];
    COPIED_PROMPT: [string, string];
    SAME_SENTENCE: [string, string];
    /** Trung tính, không bảo em viết lại: bài bị chặn có thể là em kể chuyện bị hại (cờ SENSITIVE_CONTENT để giáo viên xem). */
    CONTENT_BLOCKED: [string, string];
    sameReason: string;
    ieltsShort: (max: number) => string;
    bandOff: (words: number, min: number) => string;
    writeMore: (min: number) => string;
}

/** `you`: "Em"/"Bạn", chỉ tiếng Việt dùng. Bốn tiếng mới gọi học sinh thân mật (hộp thư chung issue 22). */
const TEXT: Record<ReplyLanguage, (you: string) => WritingText> = {
    vi: (you) => ({
        TOO_SHORT: (min) => [`${you} viết ít nhất ${min} từ để trả lời đủ các ý của đề nhé.`, "Bài còn quá ngắn để trả lời đề."],
        NO_CONTENT: [`${you} đọc lại đề rồi viết câu trả lời bằng tiếng Anh nhé.`, "Bài chưa có nội dung để chấm."],
        WRONG_LANGUAGE: [`${you} viết lại bài bằng tiếng Anh nhé.`, "Bài này cần viết bằng tiếng Anh nên chưa chấm được."],
        COPIED_PROMPT: [`${you} viết bằng lời của mình, đừng chép lại đề nhé.`, "Bài đang chép lại đề nên chưa chấm được."],
        SAME_SENTENCE: [`${you} viết một câu khác về bức tranh nhé.`, "Câu này giống câu trước. Hai câu cần nói hai điều khác nhau."],
        CONTENT_BLOCKED: [`${you} nhờ thầy cô xem bài này nhé.`, "AI chưa chấm được bài này."],
        sameReason: "Câu giống hệt câu còn lại.",
        ieltsShort: (max) => `Bài từ ${max} từ trở xuống: band 1 theo luật IELTS.`,
        bandOff: (words, min) => `Trừ 1 band vì bài có ${words} từ, đề cần ít nhất ${min} từ.`,
        writeMore: (min) => `${you} viết thêm để bài đủ ít nhất ${min} từ nhé.`,
    }),
    en: () => ({
        TOO_SHORT: (min) => [`Write at least ${min} words so that you answer every part of the task.`, "The answer is too short to answer the task."],
        NO_CONTENT: ["Read the task again and write your answer in English.", "There is nothing to grade yet."],
        WRONG_LANGUAGE: ["Write your answer again in English.", "This answer needs to be in English, so it cannot be graded."],
        COPIED_PROMPT: ["Write in your own words instead of copying the task.", "The answer copies the task, so it cannot be graded."],
        SAME_SENTENCE: ["Write a different sentence about the picture.", "This sentence is the same as your other one. The two sentences need to say different things."],
        CONTENT_BLOCKED: ["Ask your teacher to look at this answer.", "The AI could not grade this answer."],
        sameReason: "Same sentence as the other answer.",
        ieltsShort: (max) => `${max} words or fewer: band 1 under the IELTS rule.`,
        bandOff: (words, min) => `One band off: the answer has ${words} words and the task asks for at least ${min}.`,
        writeMore: (min) => `Write a little more so that your answer has at least ${min} words.`,
    }),
    zh: () => ({
        TOO_SHORT: (min) => [`请至少写${min}个单词，把题目的每个要点都答到。`, "这篇回答太短，还没有答完题目。"],
        NO_CONTENT: ["再读一遍题目，然后用英语写出你的回答。", "还没有可以批改的内容。"],
        WRONG_LANGUAGE: ["请用英语重新写一遍。", "这道题要用英语回答，所以还不能批改。"],
        COPIED_PROMPT: ["用你自己的话来写，不要照抄题目。", "这篇回答照抄了题目，所以不能批改。"],
        SAME_SENTENCE: ["请写一个不同的句子来描述图片。", "这个句子和你的另一个句子一样。两个句子要说不同的内容。"],
        CONTENT_BLOCKED: ["请让老师看一看这篇回答。", "AI 没能批改这篇回答。"],
        sameReason: "和另一个回答是同一个句子。",
        ieltsShort: (max) => `不超过${max}个单词：按雅思规则为 band 1。`,
        bandOff: (words, min) => `扣 1 个 band：回答有${words}个单词，题目要求至少${min}个。`,
        writeMore: (min) => `再多写一点，让回答至少有${min}个单词。`,
    }),
    fr: () => ({
        TOO_SHORT: (min) => [`Écris au moins ${min} mots pour répondre à tous les points du sujet.`, "Ta réponse est trop courte pour répondre au sujet."],
        NO_CONTENT: ["Relis le sujet, puis écris ta réponse en anglais.", "Il n'y a encore rien à évaluer."],
        WRONG_LANGUAGE: ["Réécris ta réponse en anglais.", "Cette réponse doit être en anglais, elle n'a donc pas pu être évaluée."],
        COPIED_PROMPT: ["Écris avec tes propres mots au lieu de recopier le sujet.", "Ta réponse recopie le sujet, elle n'a donc pas pu être évaluée."],
        SAME_SENTENCE: ["Écris une autre phrase sur l'image.", "Cette phrase est la même que l'autre. Les deux phrases doivent dire des choses différentes."],
        CONTENT_BLOCKED: ["Demande à ton professeur de regarder cette réponse.", "L'IA n'a pas pu évaluer cette réponse."],
        sameReason: "Phrase identique à l'autre réponse.",
        ieltsShort: (max) => `${max} mots ou moins : band 1 selon la règle de l'IELTS.`,
        bandOff: (words, min) => `Un band en moins : la réponse compte ${words} mots et le sujet en demande au moins ${min}.`,
        writeMore: (min) => `Écris un peu plus pour atteindre au moins ${min} mots.`,
    }),
    es: () => ({
        TOO_SHORT: (min) => [`Escribe al menos ${min} palabras para responder a todos los puntos de la tarea.`, "Tu respuesta es demasiado corta para responder a la tarea."],
        NO_CONTENT: ["Vuelve a leer la tarea y escribe tu respuesta en inglés.", "Todavía no hay nada que evaluar."],
        WRONG_LANGUAGE: ["Vuelve a escribir tu respuesta en inglés.", "Esta respuesta tiene que estar en inglés, así que no se ha podido evaluar."],
        COPIED_PROMPT: ["Escribe con tus propias palabras en lugar de copiar la tarea.", "Tu respuesta copia la tarea, así que no se ha podido evaluar."],
        SAME_SENTENCE: ["Escribe una frase distinta sobre la imagen.", "Esta frase es igual que la otra. Las dos frases tienen que decir cosas diferentes."],
        CONTENT_BLOCKED: ["Pide a tu profesor o profesora que mire esta respuesta.", "La IA no ha podido evaluar esta respuesta."],
        sameReason: "Frase igual que la otra respuesta.",
        ieltsShort: (max) => `${max} palabras o menos: band 1 según la regla del IELTS.`,
        bandOff: (words, min) => `Un band menos: la respuesta tiene ${words} palabras y la tarea pide al menos ${min}.`,
        writeMore: (min) => `Escribe un poco más para llegar al menos a ${min} palabras.`,
    }),
    id: () => ({
        TOO_SHORT: (min) => [`Tulis paling sedikit ${min} kata agar semua bagian soal terjawab.`, "Jawabanmu masih terlalu pendek untuk menjawab soal ini."],
        NO_CONTENT: ["Baca lagi soalnya, lalu tulis jawabanmu dalam bahasa Inggris.", "Belum ada isi yang bisa dinilai."],
        WRONG_LANGUAGE: ["Tulis ulang jawabanmu dalam bahasa Inggris.", "Jawaban ini harus ditulis dalam bahasa Inggris, jadi belum bisa dinilai."],
        COPIED_PROMPT: ["Tulis dengan kata-katamu sendiri, jangan menyalin soal.", "Jawabanmu menyalin soal, jadi belum bisa dinilai."],
        SAME_SENTENCE: ["Tulis kalimat lain tentang gambar itu.", "Kalimat ini sama dengan kalimatmu yang lain. Kedua kalimat harus menyampaikan hal yang berbeda."],
        CONTENT_BLOCKED: ["Minta gurumu melihat jawaban ini.", "AI belum bisa menilai jawaban ini."],
        sameReason: "Kalimatnya sama dengan jawaban yang lain.",
        ieltsShort: (max) => `${max} kata atau kurang: band 1 menurut aturan IELTS.`,
        bandOff: (words, min) => `Dikurangi 1 band: jawaban ini berisi ${words} kata, sedangkan soal meminta paling sedikit ${min} kata.`,
        writeMore: (min) => `Tulis sedikit lagi agar jawabanmu mencapai paling sedikit ${min} kata.`,
    }),
};
export const writingText = (lang: ReplyLanguage, you: string): WritingText => TEXT[lang](you);
