import type { FeedbackLanguage } from "./writing-grade.js";

/**
 * Câu chữ do code viết trong chấm nói (lý do tiêu chí cho giáo viên, nhận xét không qua model), theo `feedback_language` (BE issue #22, chốt 28/12).
 * Học sinh được gọi thân mật (em/bạn, tu, tú, kamu, 你); chữ tiếng Anh em đọc giữ nguyên.
 */
export interface SpeakText {
    /** Tên ngôn ngữ trong lời dặn model. */
    name: string;
    /** Chữ "you" gửi model (`address`); null: nhận xét tiếng Anh. */
    address: string | null;
    oneWay: string;
    examiner: string;
    pronFew: string;
    pron: (pct: number, words: number, hard: string) => string;
    canned: Record<"NO_CONTENT" | "WRONG_LANGUAGE" | "COPIED_PROMPT" | "CONTENT_BLOCKED", [step: string, summary: string]>;
    readOnScreen: string;
    /** Đọc to TOEIC câu 1–2: máy chấm không khớp được đoạn văn. */
    notFound: string;
    notFoundReason: string;
    closeReason: string;
    partial: [step: string, summary: string];
    unclearPassage: [step: string, summary: string];
    gaps: { words: string; mostMissing: string; someMissing: string; breaks: string };
    /** Nối các chỗ cần luyện thành một cụm. */
    list: (xs: string[]) => string;
    /** Dấu ngăn các từ trích trong câu luyện. */
    sep: string;
    band1: (list: string) => string;
    band2: (list: string, half: boolean) => string;
    band3: (omitted: boolean) => string;
    strengths: { whole: string; clear: string; smooth: string };
    follow: (start: string) => string;
    everyWord: string;
    practise: (quoted: string) => string;
    phrases: string;
    intonation: string;
    quote: (w: string) => string;
    readReason: (score: number, completeness: number, omitted: number, quoted: string) => string;
}

const curly = (w: string) => `“${w}”`;

const EN: SpeakText = {
    name: "English",
    address: null,
    oneWay: "One-way recording with no conversation partner.",
    examiner: "Needs an examiner to judge the whole test.",
    pronFew: "Too few clearly heard words to judge pronunciation.",
    pron: (pct, words, hard) => `Machine estimate ${pct}/100 over ${words} clearly heard words.${hard ? ` Hardest words: ${hard}.` : ""}`,
    canned: {
        NO_CONTENT: ["Say your answer in English, loudly and clearly.", "There is no answer to grade yet."],
        WRONG_LANGUAGE: ["Answer again in English.", "The answer needs to be in English, so it cannot be graded."],
        COPIED_PROMPT: ["Answer in your own words instead of reading the question.", "The answer repeats the task, so it cannot be graded."],
        CONTENT_BLOCKED: ["Ask your teacher to listen to this answer.", "The AI could not grade this answer."],
    },
    readOnScreen: "Read the English passage on the screen aloud and clearly.",
    notFound: "The machine could not find the passage in the recording.",
    notFoundReason: "The machine could not find the passage in the recording.",
    closeReason: "The scorer could not match the passage, although most of the transcript comes from it: much was left out or hard to understand.",
    partial: ["Read the whole passage slowly and say each word clearly.", "The machine could only make out part of the passage in the recording."],
    unclearPassage: ["Read the passage slowly and say each word clearly.", "The passage is hard to make out in the recording."],
    gaps: { words: "a few unclear words", mostMissing: "large parts not read", someMissing: "some parts left out", breaks: "many breaks" },
    list: (xs) => xs.join(" and "),
    sep: ", ",
    band1: (list) => (list ? `The reading needs more practice: ${list}.` : "The reading needs more practice."),
    band2: (list, half) => (list ? `You read ${half ? "over half" : "most"} of the passage, with ${list}.` : "You read the whole passage; aim to sound clearer and more natural."),
    band3: (omitted) => (omitted ? "You read clearly, with some parts left out." : "You read the whole passage clearly."),
    strengths: { whole: "You read the whole passage without leaving anything out.", clear: "Most words are pronounced clearly.", smooth: "You read smoothly with few breaks." },
    follow: (start) => `Follow the text sentence by sentence so nothing is skipped, for example “${start}…”.`,
    everyWord: "Say every word, including the short ones.",
    practise: (quoted) => `Practise saying ${quoted}.`,
    phrases: "Read in phrases and pause only at full stops and commas.",
    intonation: "Practise intonation: fall at the end of statements, rise on yes/no questions, and stress the key words.",
    quote: curly,
    readReason: (score, completeness, omitted, quoted) =>
        `Machine estimate ${score}/100, ${completeness}% of the passage read${omitted ? ` (${omitted} words left out)` : ""}.${quoted ? ` Hardest words: ${quoted}.` : ""} Intonation and sentence stress are not machine-scored yet.`,
};

/** `you`: "Em" hay "Bạn" (viết hoa đầu câu). */
const VI = (you: string): SpeakText => ({
    name: "Vietnamese",
    address: you.toLowerCase(),
    oneWay: "Ghi âm một chiều, không có người đối thoại.",
    examiner: "Cần giám khảo đánh giá cả buổi thi.",
    pronFew: "Máy chưa nghe đủ từ rõ để chấm phát âm.",
    pron: (pct, words, hard) => `Máy chấm âm ước ${pct}/100 trên ${words} từ nghe rõ.${hard ? ` Từ khó nghe nhất: ${hard}.` : ""}`,
    canned: {
        NO_CONTENT: [`${you} nói câu trả lời bằng tiếng Anh, to và rõ nhé.`, "Máy chưa nghe được câu trả lời để chấm."],
        WRONG_LANGUAGE: [`${you} trả lời lại bằng tiếng Anh nhé.`, "Bài nói cần dùng tiếng Anh nên chưa chấm được."],
        COPIED_PROMPT: [`${you} trả lời bằng lời của mình, đừng đọc lại câu hỏi nhé.`, "Bài nói đang đọc lại đề nên chưa chấm được."],
        // Trung tính, không bảo em nói lại: bài bị chặn có thể là em kể chuyện bị hại (cờ SENSITIVE_CONTENT để giáo viên nghe).
        CONTENT_BLOCKED: [`${you} nhờ thầy cô nghe bài này nhé.`, "AI chưa chấm được bài này."],
    },
    readOnScreen: `${you} đọc to, rõ đoạn văn tiếng Anh trên màn hình nhé.`,
    notFound: "Máy chưa nghe ra đoạn văn của đề trong bản ghi.",
    notFoundReason: "Máy không nghe ra đoạn văn của đề trong bản ghi.",
    closeReason: "Máy chấm không khớp được đoạn văn dù bản chữ phần lớn là chữ của đề: đọc thiếu nhiều hoặc rất khó nghe.",
    partial: [`${you} đọc hết đoạn văn, chậm và rõ từng từ nhé.`, "Máy chỉ nghe ra một phần đoạn văn trong bản ghi."],
    unclearPassage: [`${you} đọc chậm, rõ từng từ của đoạn văn nhé.`, "Máy khó nghe ra đoạn văn trong bản ghi."],
    gaps: { words: "vài từ chưa rõ", mostMissing: "nhiều đoạn chưa đọc", someMissing: "vài chỗ bị bỏ sót", breaks: "nhiều chỗ ngắt quãng" },
    list: (xs) => xs.join(" và "),
    sep: ", ",
    band1: (list) => (list ? `Bài đọc còn nhiều chỗ cần luyện: ${list}.` : "Bài đọc còn nhiều chỗ cần luyện thêm."),
    band2: (list, half) => (list ? `${you} đọc được ${half ? "hơn nửa" : "phần lớn"} đoạn văn, còn ${list}.` : `${you} đọc đủ đoạn văn, cần đọc rõ và tự nhiên hơn nữa.`),
    band3: (omitted) => (omitted ? `${you} đọc rõ ràng, còn sót một số chỗ.` : `${you} đọc rõ ràng và đủ cả đoạn văn.`),
    strengths: { whole: "Đọc đủ cả đoạn, không bỏ sót câu nào.", clear: "Phần lớn các từ đọc rõ, đúng âm.", smooth: "Đọc liền mạch, ít ngắt quãng." },
    follow: (start) => `Đọc theo từng câu để không bỏ sót, ví dụ đoạn “${start}…”.`,
    everyWord: "Đọc đủ từng từ, kể cả các từ ngắn.",
    practise: (quoted) => `Luyện lại cách đọc các từ ${quoted}.`,
    phrases: "Đọc theo cụm từ, chỉ ngừng ở dấu chấm, dấu phẩy.",
    intonation: "Luyện ngữ điệu: hạ giọng cuối câu kể, lên giọng ở câu hỏi có/không, nhấn vào từ mang ý chính.",
    quote: curly,
    readReason: (score, completeness, omitted, quoted) =>
        `Máy chấm âm ước ${score}/100, đọc đủ ${completeness}% đoạn văn${omitted ? ` (sót ${omitted} từ)` : ""}.${quoted ? ` Từ khó nghe nhất: ${quoted}.` : ""} Máy chưa chấm ngữ điệu và trọng âm câu.`,
});

const ZH: SpeakText = {
    name: "Simplified Chinese",
    address: "你",
    oneWay: "单向录音，没有对话对象。",
    examiner: "需要考官评估整场考试。",
    pronFew: "能听清的单词太少，无法评估发音。",
    pron: (pct, words, hard) => `机器估分 ${pct}/100，基于 ${words} 个听清的单词。${hard ? `最难听清的单词：${hard}。` : ""}`,
    canned: {
        NO_CONTENT: ["请用英语大声、清楚地说出你的回答。", "还没有可以评分的回答。"],
        WRONG_LANGUAGE: ["请用英语重新回答。", "回答需要用英语，所以暂时无法评分。"],
        COPIED_PROMPT: ["请用你自己的话回答，不要照读题目。", "回答只是在重复题目，所以暂时无法评分。"],
        CONTENT_BLOCKED: ["请让老师听一下这段回答。", "AI 暂时无法给这段回答评分。"],
    },
    readOnScreen: "请大声、清楚地朗读屏幕上的英文短文。",
    notFound: "机器没有在录音中找到这段短文。",
    notFoundReason: "机器没有在录音中找到这段短文。",
    closeReason: "转写内容大部分来自短文，但机器无法对齐短文：漏读很多，或者非常难听清。",
    partial: ["请慢慢读完整篇短文，把每个单词读清楚。", "机器只在录音中听出了短文的一部分。"],
    unclearPassage: ["请慢慢朗读短文，把每个单词读清楚。", "录音中的短文很难听清。"],
    gaps: { words: "有几个单词不够清楚", mostMissing: "有很多部分没有读", someMissing: "有几处漏读", breaks: "停顿较多" },
    list: (xs) => xs.join("，"),
    sep: "、",
    band1: (list) => (list ? `朗读还需要多加练习：${list}。` : "朗读还需要多加练习。"),
    band2: (list, half) => (list ? `你读了短文的${half ? "一半以上" : "大部分"}，但${list}。` : "你读完了整篇短文，接下来争取读得更清楚、更自然。"),
    band3: (omitted) => (omitted ? "你读得很清楚，但有几处漏读。" : "你把整篇短文读得很清楚。"),
    strengths: { whole: "你读完了整篇短文，没有漏读。", clear: "大部分单词发音清楚、准确。", smooth: "你读得很流畅，停顿很少。" },
    follow: (start) => `逐句跟着原文读，避免漏读，例如“${start}…”这一段。`,
    everyWord: "每个单词都要读出来，包括很短的词。",
    practise: (quoted) => `再练习一下${quoted}的读法。`,
    phrases: "按意群朗读，只在句号和逗号处停顿。",
    intonation: "练习语调：陈述句句末用降调，一般疑问句用升调，重读表达关键意思的词。",
    quote: curly,
    readReason: (score, completeness, omitted, quoted) =>
        `机器估分 ${score}/100，读了短文的 ${completeness}%${omitted ? `（漏读 ${omitted} 个单词）` : ""}。${quoted ? `最难听清的单词：${quoted}。` : ""}机器暂不评估语调和句子重音。`,
};

const FR: SpeakText = {
    name: "French",
    address: "tu",
    oneWay: "Enregistrement à sens unique, sans interlocuteur.",
    examiner: "Un examinateur doit évaluer l'ensemble de l'épreuve.",
    pronFew: "Trop peu de mots entendus clairement pour évaluer la prononciation.",
    pron: (pct, words, hard) => `Estimation de la machine : ${pct}/100 sur ${words} mots entendus clairement.${hard ? ` Mots les plus difficiles : ${hard}.` : ""}`,
    canned: {
        NO_CONTENT: ["Dis ta réponse en anglais, à voix haute et clairement.", "Il n'y a pas encore de réponse à évaluer."],
        WRONG_LANGUAGE: ["Réponds de nouveau en anglais.", "La réponse doit être en anglais, elle ne peut donc pas être évaluée."],
        COPIED_PROMPT: ["Réponds avec tes propres mots au lieu de lire la question.", "La réponse répète la consigne, elle ne peut donc pas être évaluée."],
        CONTENT_BLOCKED: ["Demande à ton professeur d'écouter cette réponse.", "L'IA n'a pas pu évaluer cette réponse."],
    },
    readOnScreen: "Lis à voix haute et clairement le texte anglais affiché à l'écran.",
    notFound: "La machine n'a pas retrouvé le texte dans l'enregistrement.",
    notFoundReason: "La machine n'a pas retrouvé le texte dans l'enregistrement.",
    closeReason: "La machine n'a pas pu aligner le texte, bien que la transcription en reprenne surtout les mots : beaucoup de passages manquent ou sont très difficiles à comprendre.",
    partial: ["Lis tout le texte lentement en prononçant clairement chaque mot.", "La machine n'a reconnu qu'une partie du texte dans l'enregistrement."],
    unclearPassage: ["Lis le texte lentement en prononçant clairement chaque mot.", "Le texte est difficile à reconnaître dans l'enregistrement."],
    gaps: { words: "quelques mots peu clairs", mostMissing: "de grandes parties non lues", someMissing: "quelques passages oubliés", breaks: "beaucoup d'interruptions" },
    list: (xs) => new Intl.ListFormat("fr", { type: "conjunction" }).format(xs),
    sep: ", ",
    band1: (list) => (list ? `La lecture demande encore de l'entraînement : ${list}.` : "La lecture demande encore de l'entraînement."),
    band2: (list, half) => (list ? `Tu as lu ${half ? "plus de la moitié" : "la plus grande partie"} du texte, avec ${list}.` : "Tu as lu tout le texte ; essaie maintenant de lire plus clairement et plus naturellement."),
    band3: (omitted) => (omitted ? "Tu as lu clairement, mais tu as oublié quelques passages." : "Tu as lu tout le texte clairement."),
    strengths: { whole: "Tu as lu tout le texte sans rien oublier.", clear: "La plupart des mots sont bien prononcés.", smooth: "Ta lecture est fluide, avec peu d'interruptions." },
    follow: (start) => `Suis le texte phrase par phrase pour ne rien sauter, par exemple «\u00a0${start}…\u00a0».`,
    everyWord: "Prononce chaque mot, même les plus courts.",
    practise: (quoted) => `Entraîne-toi à prononcer ${quoted}.`,
    phrases: "Lis par groupes de mots et ne fais de pause qu'aux points et aux virgules.",
    intonation: "Travaille l'intonation : fais descendre la voix à la fin des phrases affirmatives, fais-la monter dans les questions fermées (oui/non) et insiste sur les mots clés.",
    quote: (w) => `«\u00a0${w}\u00a0»`,
    readReason: (score, completeness, omitted, quoted) =>
        `Estimation de la machine : ${score}/100, ${completeness} % du texte lu${omitted ? ` (${omitted} ${omitted > 1 ? "mots oubliés" : "mot oublié"})` : ""}.${quoted ? ` Mots les plus difficiles : ${quoted}.` : ""} L'intonation et l'accent de phrase ne sont pas encore évalués par la machine.`,
};

const ES: SpeakText = {
    name: "Spanish",
    address: "tú",
    oneWay: "Grabación unidireccional, sin interlocutor.",
    examiner: "Hace falta un examinador que evalúe toda la prueba.",
    pronFew: "Se oyeron con claridad muy pocas palabras para poder evaluar la pronunciación.",
    pron: (pct, words, hard) => `Estimación de la máquina: ${pct}/100 en ${words} palabras oídas con claridad.${hard ? ` Palabras más difíciles: ${hard}.` : ""}`,
    canned: {
        NO_CONTENT: ["Di tu respuesta en inglés, en voz alta y con claridad.", "Todavía no hay ninguna respuesta que evaluar."],
        WRONG_LANGUAGE: ["Vuelve a responder en inglés.", "La respuesta tiene que estar en inglés, así que no se puede evaluar."],
        COPIED_PROMPT: ["Responde con tus propias palabras en lugar de leer la pregunta.", "La respuesta repite la consigna, así que no se puede evaluar."],
        CONTENT_BLOCKED: ["Pide a tu profesor que escuche esta respuesta.", "La IA no pudo evaluar esta respuesta."],
    },
    readOnScreen: "Lee en voz alta y con claridad el texto en inglés que aparece en la pantalla.",
    notFound: "La máquina no encontró el texto en la grabación.",
    notFoundReason: "La máquina no encontró el texto en la grabación.",
    closeReason: "La máquina no pudo alinear el texto, aunque la transcripción viene sobre todo de él: faltan muchas partes o se entienden con mucha dificultad.",
    partial: ["Lee todo el texto despacio y pronuncia cada palabra con claridad.", "La máquina solo reconoció una parte del texto en la grabación."],
    unclearPassage: ["Lee el texto despacio y pronuncia cada palabra con claridad.", "Cuesta reconocer el texto en la grabación."],
    gaps: { words: "algunas palabras poco claras", mostMissing: "grandes partes sin leer", someMissing: "algunas partes omitidas", breaks: "muchas pausas" },
    list: (xs) => new Intl.ListFormat("es", { type: "conjunction" }).format(xs),
    sep: ", ",
    band1: (list) => (list ? `La lectura necesita más práctica: ${list}.` : "La lectura necesita más práctica."),
    band2: (list, half) => (list ? `Leíste ${half ? "más de la mitad" : "la mayor parte"} del texto, con ${list}.` : "Leíste todo el texto; ahora intenta leer con más claridad y naturalidad."),
    band3: (omitted) => (omitted ? "Leíste con claridad, aunque se te pasaron algunas partes." : "Leíste todo el texto con claridad."),
    strengths: { whole: "Leíste todo el texto sin saltarte nada.", clear: "La mayoría de las palabras se pronuncian con claridad.", smooth: "Lees con fluidez y con pocas pausas." },
    follow: (start) => `Sigue el texto frase por frase para no saltarte nada, por ejemplo «${start}…».`,
    everyWord: "Pronuncia todas las palabras, incluso las más cortas.",
    practise: (quoted) => `Practica la pronunciación de ${quoted}.`,
    phrases: "Lee por grupos de palabras y haz pausas solo en los puntos y las comas.",
    intonation: "Practica la entonación: baja el tono al final de las afirmaciones, súbelo en las preguntas de sí o no y marca bien las palabras clave.",
    quote: (w) => `«${w}»`,
    readReason: (score, completeness, omitted, quoted) =>
        `Estimación de la máquina: ${score}/100, ${completeness} % del texto leído${omitted ? ` (${omitted} ${omitted > 1 ? "palabras omitidas" : "palabra omitida"})` : ""}.${quoted ? ` Palabras más difíciles: ${quoted}.` : ""} La máquina todavía no evalúa la entonación ni el acento de la frase.`,
};

const ID: SpeakText = {
    name: "Indonesian",
    address: "kamu",
    oneWay: "Rekaman satu arah tanpa lawan bicara.",
    examiner: "Perlu penguji untuk menilai seluruh ujian.",
    pronFew: "Terlalu sedikit kata yang terdengar jelas untuk menilai pelafalan.",
    pron: (pct, words, hard) => `Perkiraan mesin ${pct}/100 berdasarkan ${words} kata yang terdengar jelas.${hard ? ` Kata yang paling sulit: ${hard}.` : ""}`,
    canned: {
        NO_CONTENT: ["Ucapkan jawabanmu dalam bahasa Inggris dengan suara keras dan jelas.", "Belum ada jawaban yang bisa dinilai."],
        WRONG_LANGUAGE: ["Jawab lagi dalam bahasa Inggris, ya.", "Jawaban harus dalam bahasa Inggris, jadi belum bisa dinilai."],
        COPIED_PROMPT: ["Jawab dengan kata-katamu sendiri, jangan membaca ulang pertanyaannya.", "Jawaban ini mengulang soal, jadi belum bisa dinilai."],
        CONTENT_BLOCKED: ["Minta gurumu mendengarkan jawaban ini, ya.", "AI belum bisa menilai jawaban ini."],
    },
    readOnScreen: "Bacalah teks bahasa Inggris di layar dengan suara keras dan jelas.",
    notFound: "Mesin tidak menemukan teks itu di rekaman.",
    notFoundReason: "Mesin tidak menemukan teks itu di rekaman.",
    closeReason: "Mesin tidak bisa mencocokkan teks, padahal sebagian besar transkrip berasal dari teks itu: banyak bagian terlewat atau sangat sulit dipahami.",
    partial: ["Baca seluruh teks pelan-pelan dan ucapkan setiap kata dengan jelas.", "Mesin hanya bisa menangkap sebagian teks di rekaman."],
    unclearPassage: ["Baca teksnya pelan-pelan dan ucapkan setiap kata dengan jelas.", "Teksnya sulit ditangkap di rekaman."],
    gaps: { words: "beberapa kata yang kurang jelas", mostMissing: "banyak bagian yang belum dibaca", someMissing: "beberapa bagian yang terlewat", breaks: "banyak jeda" },
    list: (xs) => new Intl.ListFormat("id", { type: "conjunction" }).format(xs),
    sep: ", ",
    band1: (list) => (list ? `Bacaanmu masih perlu banyak latihan: ${list}.` : "Bacaanmu masih perlu banyak latihan."),
    band2: (list, half) => (list ? `Kamu sudah membaca ${half ? "lebih dari setengah" : "sebagian besar"} teks, tetapi masih ada ${list}.` : "Kamu sudah membaca seluruh teks; sekarang coba baca dengan lebih jelas dan alami."),
    band3: (omitted) => (omitted ? "Kamu membaca dengan jelas, tetapi ada beberapa bagian yang terlewat." : "Kamu membaca seluruh teks dengan jelas."),
    strengths: { whole: "Kamu membaca seluruh teks tanpa ada yang terlewat.", clear: "Sebagian besar kata diucapkan dengan jelas.", smooth: "Kamu membaca dengan lancar, hanya sedikit jeda." },
    follow: (start) => `Ikuti teks kalimat demi kalimat agar tidak ada yang terlewat, misalnya “${start}…”.`,
    everyWord: "Ucapkan setiap kata, termasuk kata-kata pendek.",
    practise: (quoted) => `Latih lagi cara mengucapkan ${quoted}.`,
    phrases: "Baca per kelompok kata dan berhenti hanya di tanda titik dan koma.",
    intonation: "Latih intonasi: turunkan nada di akhir kalimat pernyataan, naikkan nada pada pertanyaan ya/tidak, dan beri tekanan pada kata kunci.",
    quote: curly,
    readReason: (score, completeness, omitted, quoted) =>
        `Perkiraan mesin ${score}/100, ${completeness}% teks terbaca${omitted ? ` (${omitted} kata terlewat)` : ""}.${quoted ? ` Kata yang paling sulit: ${quoted}.` : ""} Intonasi dan tekanan kalimat belum dinilai mesin.`,
};

/** Câu chữ theo ngôn ngữ nhận xét; `adult`: người học là người lớn (tiếng Việt gọi "bạn", còn lại "em"). */
export const speakText = (lang: FeedbackLanguage, adult: boolean): SpeakText =>
    lang === "vi" ? VI(adult ? "Bạn" : "Em") : { en: EN, zh: ZH, fr: FR, es: ES, id: ID }[lang];
