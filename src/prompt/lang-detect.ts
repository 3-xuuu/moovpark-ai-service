/**
 * lang-detect — đoán ngôn ngữ tin nhắn khách (heuristic, không lib) để ép "Reply in X" ở
 * <reminder> động. Lý do: Qwen Flash bỏ rule "trả lời theo ngôn ngữ khách" khi dữ liệu tenant
 * + history là tiếng Việt (prod 2026-09-15: trang EN, khách gõ tiếng Anh vẫn nhận tiếng Việt).
 *
 * Trả mã ngôn ngữ khi CHẮC. Văn bản có nội dung nhưng không thuộc bộ nhận diện
 * cục bộ → "auto" để LLM tự nhận diện hàng chục ngôn ngữ mà không cần duy trì
 * hàng nghìn regex. Tin quá ngắn/không rõ ("ok", "?", "123") → fallback locale.
 *
 * VI không dấu vs EN quyết định bằng ĐẾM hit hai bên, không phải "gặp từ EN đầu tiên": nhiều từ
 * tiếng Anh ngắn cũng là tiếng Việt không dấu (the=thế, can=cần, do=đó) — "toi can tu van" từng
 * bị đoán là EN → phụ huynh nhận câu trả lời tiếng Anh (review 2026-09-16).
 */

// Chỉ các ký tự đặc trưng cho tiếng Việt. Không dùng à/á/é/í/ó/ú vì
// chúng cũng xuất hiện trong tiếng Pháp/Tây Ban Nha ("Qué", "préférez").
const VI_DISTINCTIVE = /[ảãạăằắẳẵặầấẩẫậẻẽẹềếểễệỉĩịỏõọồốổỗộơờớởỡợủũụưừứửữựỳỷỹỵđ]/i;
// Tiếng Việt không dấu (khách gõ điện thoại): từ/cụm đặc trưng, không trùng tiếng Anh.
const VI_WORDS =
    /\b(khong|ko|cua|hoc phi|bao nhieu|lich hoc|dang ky|con toi|con minh|con em|be nha|tuoi|giao vien|trung tam|cho be|hoc thu|minh muon|toi muon|em muon|chao|cam on|duoc khong|cho hoi|cho toi hoi|the nao|tu van|lop nao|hoc lop|bao gio|may gio|thu 7|thu bay|chu nhat|hoc sinh|cho em|con nha|nha minh|nha em)\b/gi;
// Từ tiếng Anh KHÔNG trùng tiếng Việt không dấu → 1 hit là đủ.
const EN_STRONG =
    /\b(what|which|how|you|your|my|could|would|i'm|i am|we|does|class|classes|fee|fees|price|tuition|schedule|when|where|hello|hi|hey|thanks|thank you|please|kid|child|children|program|programs|trial|old|book|register|offer|free|there|any|this|that|much|many|it|is|are)\b/gi;
// Từ tiếng Anh cũng là tiếng Việt không dấu (the=thế, can=cần, do=đó/do) → cần ≥2 hit và không có hit VI.
const EN_WEAK = /\b(the|can|do|ok thanks)\b/gi;
const ID_MS_WORDS = /\b(apa|berapa|saya|anak|kelas|jadwal|jadual|biaya|yuran|bagaimana|terima kasih|boleh|bisa|mau|ingin|hari ini|besok|umur|tahun)\b/gi;
const FR_STRONG = /\b(bonjour|bonsoir|merci|combien|pourquoi|comment|quel(?:le|les|s)?|cours|tarif|tarifs|horaire|horaires|inscrire|inscription|enfant|enfants|essai|professeur|centre|proposez|souhaite|voudrais|pouvez-vous|s'il vous plaît)\b/giu;
const FR_WEAK = /\b(je|vous|mon|ma|mes|pour|avec|est|sont|une|des|du|au|aux)\b/giu;
const ES_STRONG = /\b(hola|gracias|cuánto|cuánta|cuántos|cuántas|cómo|cuál|cuáles|curso|cursos|clase|clases|precio|precios|horario|horarios|inscribir|inscripción|niño|niña|niños|niñas|prueba|profesor|profesora|centro|quisiera|ofrecen|por favor)\b/giu;
const ES_WEAK = /\b(yo|usted|mi|mis|para|con|una|unos|unas|del|al|son|está)\b/giu;
// Portuguese chia sẻ nhiều từ với Spanish (curso, centro). Dấu hiệu đặc trưng
// phải được chặn trước ES và chuyển cho model phân biệt.
const PT_DISTINCTIVE = /\b(quanto|quanta|custa|preço|preços|criança|crianças|inscrição|gostaria|aula|aulas|você|obrigado|obrigada)\b/iu;

const count = (re: RegExp, s: string) => (s.match(re) ?? []).length;

export function detectLang(text: string, fallback: string): string {
    const t = (text || "").trim();
    if (t.length < 2) return fallback;
    if (/[฀-๿]/.test(t)) return "th";
    if (/[぀-ヿ]/.test(t)) return "ja";
    if (/[가-힯]/.test(t)) return "ko";
    if (/[一-鿿]/.test(t)) return "zh";
    const frStrong = count(FR_STRONG, t);
    const frWeak = count(FR_WEAK, t);
    const esStrong = count(ES_STRONG, t);
    const esWeak = count(ES_WEAK, t);
    // Đếm EN trước khi quyết FR/ES: FR_STRONG có từ cũng là tiếng Anh ("centre", "comment") →
    // "What time does the centre open?" từng bị ép "Reply in French" — đúng thị trường SG/MY viết
    // Anh-Anh (review 2026-09-25 P1-1). FR/ES phải có NHIỀU từ đặc trưng hơn EN mới thắng.
    const enStrong = count(EN_STRONG, t);
    if (PT_DISTINCTIVE.test(t)) return "auto";
    if (/[¿¡ñ]/i.test(t) || (esStrong > enStrong && (esStrong > frStrong || (esStrong > 0 && esWeak >= frWeak)))) return "es";
    if (frStrong > enStrong && (frStrong > esStrong || (frStrong > 0 && frWeak > esWeak))) return "fr";
    if (VI_DISTINCTIVE.test(t)) return "vi";
    const vi = count(VI_WORDS, t);
    // ID/MS có từ trùng VI không dấu ("mau" = mau/màu/mẫu) → phải nhiều hit hơn VI mới thắng
    // ("con minh hoc mau lam" từng → Indonesia).
    const idms = count(ID_MS_WORDS, t);
    if (idms > 0 && idms > vi) return fallback === "ms" ? "ms" : "id";
    const enWeak = count(EN_WEAK, t);
    if (vi > 0 && vi >= enStrong + enWeak) return "vi";
    if (enStrong > 0 || enWeak >= 2) return "en";
    if (vi > 0) return "vi";
    if (frWeak >= 2 && frWeak > esWeak) return "fr";
    if (esWeak >= 2 && esWeak > frWeak) return "es";
    // Có ít nhất 4 chữ cái: đủ nội dung để model phân biệt German, Portuguese,
    // Arabic, Hindi... Tin chỉ có số/ký hiệu hoặc "ok" vẫn giữ locale trang.
    const letters = (t.match(/\p{L}/gu) ?? []).length;
    return letters >= 4 && t.toLowerCase() !== "ok" ? "auto" : fallback;
}
