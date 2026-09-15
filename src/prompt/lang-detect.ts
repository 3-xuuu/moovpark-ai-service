/**
 * lang-detect — đoán ngôn ngữ tin nhắn khách (heuristic, không lib) để ép "Reply in X" ở
 * <reminder> động. Lý do: Qwen Flash bỏ rule "trả lời theo ngôn ngữ khách" khi dữ liệu tenant
 * + history là tiếng Việt (prod 2026-09-15: trang EN, khách gõ tiếng Anh vẫn nhận tiếng Việt).
 *
 * Chỉ trả kết quả khi CHẮC (script riêng hoặc từ khoá đặc trưng); còn lại → fallback (ngôn ngữ
 * FE gửi = locale trang, hoặc ngôn ngữ tenant). Tin quá ngắn/không rõ ("ok", "?", "123") → fallback.
 */

const VI_DIACRITICS = /[àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđ]/i;
// Tiếng Việt không dấu (khách gõ điện thoại): từ đặc trưng, không trùng tiếng Anh.
const VI_WORDS = /\b(khong|cua|hoc phi|bao nhieu|lich hoc|dang ky|con toi|con minh|be nha|tuoi|giao vien|trung tam|cho be|hoc thu|minh muon|toi muon|chao|cam on|duoc khong)\b/i;
const EN_WORDS =
    /\b(the|what|which|how|is|are|do|does|you|your|my|can|could|would|i'm|i am|we|class|classes|fee|fees|price|tuition|schedule|when|where|hello|hi|hey|thanks|thank you|please|kid|child|children|program|programs|trial|old|book|register|offer|ok thanks)\b/i;
const ID_MS_WORDS = /\b(apa|berapa|saya|anak|kelas|jadwal|jadual|biaya|yuran|bagaimana|terima kasih|boleh|bisa|mau|ingin|hari ini|besok|umur|tahun)\b/i;

export function detectLang(text: string, fallback: string): string {
    const t = (text || "").trim();
    if (t.length < 2) return fallback;
    if (/[฀-๿]/.test(t)) return "th";
    if (/[぀-ヿ]/.test(t)) return "ja";
    if (/[가-힯]/.test(t)) return "ko";
    if (/[一-鿿]/.test(t)) return "zh";
    if (VI_DIACRITICS.test(t) || VI_WORDS.test(t)) return "vi";
    if (ID_MS_WORDS.test(t)) return fallback === "ms" ? "ms" : "id";
    if (EN_WORDS.test(t)) return "en";
    return fallback;
}
