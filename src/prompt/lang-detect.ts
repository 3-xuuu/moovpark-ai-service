/**
 * lang-detect — đoán ngôn ngữ tin nhắn khách (heuristic, không lib) để ép "Reply in X" ở
 * <reminder> động. Lý do: Qwen Flash bỏ rule "trả lời theo ngôn ngữ khách" khi dữ liệu tenant
 * + history là tiếng Việt (prod 2026-09-15: trang EN, khách gõ tiếng Anh vẫn nhận tiếng Việt).
 *
 * Chỉ trả kết quả khi CHẮC (script riêng hoặc từ khoá đặc trưng); còn lại → fallback (ngôn ngữ
 * FE gửi = locale trang, hoặc ngôn ngữ tenant). Tin quá ngắn/không rõ ("ok", "?", "123") → fallback.
 *
 * VI không dấu vs EN quyết định bằng ĐẾM hit hai bên, không phải "gặp từ EN đầu tiên": nhiều từ
 * tiếng Anh ngắn cũng là tiếng Việt không dấu (the=thế, can=cần, do=đó) — "toi can tu van" từng
 * bị đoán là EN → phụ huynh nhận câu trả lời tiếng Anh (review 2026-09-16).
 */

const VI_DIACRITICS = /[àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđ]/i;
// Tiếng Việt không dấu (khách gõ điện thoại): từ/cụm đặc trưng, không trùng tiếng Anh.
const VI_WORDS =
    /\b(khong|ko|cua|hoc phi|bao nhieu|lich hoc|dang ky|con toi|con minh|con em|be nha|tuoi|giao vien|trung tam|cho be|hoc thu|minh muon|toi muon|em muon|chao|cam on|duoc khong|cho hoi|cho toi hoi|the nao|tu van|lop nao|hoc lop|bao gio|may gio|thu 7|thu bay|chu nhat|hoc sinh|cho em|con nha|nha minh|nha em)\b/gi;
// Từ tiếng Anh KHÔNG trùng tiếng Việt không dấu → 1 hit là đủ.
const EN_STRONG =
    /\b(what|which|how|you|your|my|could|would|i'm|i am|we|does|class|classes|fee|fees|price|tuition|schedule|when|where|hello|hi|hey|thanks|thank you|please|kid|child|children|program|programs|trial|old|book|register|offer|free|there|any|this|that|much|many|it|is|are)\b/gi;
// Từ tiếng Anh cũng là tiếng Việt không dấu (the=thế, can=cần, do=đó/do) → cần ≥2 hit và không có hit VI.
const EN_WEAK = /\b(the|can|do|ok thanks)\b/gi;
const ID_MS_WORDS = /\b(apa|berapa|saya|anak|kelas|jadwal|jadual|biaya|yuran|bagaimana|terima kasih|boleh|bisa|mau|ingin|hari ini|besok|umur|tahun)\b/i;

const count = (re: RegExp, s: string) => (s.match(re) ?? []).length;

export function detectLang(text: string, fallback: string): string {
    const t = (text || "").trim();
    if (t.length < 2) return fallback;
    if (/[฀-๿]/.test(t)) return "th";
    if (/[぀-ヿ]/.test(t)) return "ja";
    if (/[가-힯]/.test(t)) return "ko";
    if (/[一-鿿]/.test(t)) return "zh";
    if (VI_DIACRITICS.test(t)) return "vi";
    if (ID_MS_WORDS.test(t)) return fallback === "ms" ? "ms" : "id";
    const vi = count(VI_WORDS, t);
    const enStrong = count(EN_STRONG, t);
    const enWeak = count(EN_WEAK, t);
    if (vi > 0 && vi >= enStrong + enWeak) return "vi";
    if (enStrong > 0 || enWeak >= 2) return "en";
    if (vi > 0) return "vi";
    return fallback;
}
