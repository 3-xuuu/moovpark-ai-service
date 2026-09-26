import { describe, expect, it } from "vitest";
import { detectLang } from "../src/prompt/lang-detect.js";

describe("detectLang", () => {
    it.each([
        ["hi", "vi", "en"],
        ["hello", "vi", "en"],
        ["What programs does the center offer?", "vi", "en"],
        ["Let me know what the tuition fees are like.", "vi", "en"],
        ["Học phí bao nhiêu?", "en", "vi"],
        ["hoc phi bao nhieu", "en", "vi"],
        ["con tui hôm nay có học không", "en", "vi"],
        ["ค่าเรียนเท่าไหร่", "vi", "th"],
        ["学费多少", "vi", "zh"],
        ["berapa biaya kelas", "vi", "id"],
        ["berapa yuran kelas", "ms", "ms"],
        ["ok", "vi", "vi"],
        ["?", "en", "en"],
        ["0963021555", "vi", "vi"],
        // VI không dấu chứa từ trùng EN (the/can/do) → vẫn VI (review 2026-09-16)
        ["cho toi hoi lop nay hoc the nao", "vi", "vi"],
        ["toi can tu van", "en", "vi"],
        ["trung tam co lop cho be 4 tuoi ko", "en", "vi"],
        ["co can dat lich truoc khong", "en", "vi"],
        // EN chỉ có từ yếu → cần ≥2
        ["the can", "vi", "en"],
        ["do", "vi", "vi"],
        ["is it free?", "vi", "en"],
        ["Bonjour, quels cours proposez-vous pour mon enfant ?", "vi", "fr"],
        ["Combien coûte l'inscription ?", "vi", "fr"],
        ["Je voudrais connaître les horaires", "en", "fr"],
        ["Hola, ¿qué clases ofrecen para mi niño?", "vi", "es"],
        ["¿Cuánto cuesta la inscripción?", "vi", "es"],
        ["Quisiera conocer los horarios", "en", "es"],
        ["Qué precio tiene?", "vi", "es"],
        ["Quel tarif préférez-vous ?", "vi", "fr"],
        // Anh-Anh (SG/MY) có "centre"/"comment" — từng bị nhận là tiếng Pháp (review 2026-09-25 P1-1).
        ["What time does the centre open?", "en", "en"],
        ["Is there parking near the centre?", "vi", "en"],
        ["Do you offer a programme for toddlers at your centre?", "en", "en"],
        ["Any comment from the teacher?", "en", "en"],
        // FR thật có "centre"/"comment" vẫn là FR.
        ["Comment inscrire mon enfant au centre ?", "en", "fr"],
        ["Bonjour, le centre est ouvert le samedi ?", "en", "fr"],
        // VI không dấu có "mau" (mau/màu/mẫu) không bị nhận là Indonesia; ID thật vẫn là ID.
        ["con minh hoc mau lam", "en", "vi"],
        ["cho em xem mau dong phuc", "en", "vi"],
        ["Anak saya umur 6 tahun, ada kelas apa?", "en", "id"],
        ["Saya mau daftar", "en", "id"],
        // Các ngôn ngữ ngoài locale chính thức được chuyển cho model tự nhận diện.
        ["Wie hoch ist die Kursgebühr?", "vi", "auto"],
        ["Quanto custa o curso?", "vi", "auto"],
        ["Сколько стоит курс?", "vi", "auto"],
        ["كم تبلغ رسوم الدورة؟", "vi", "auto"],
        ["कोर्स की फीस कितनी है?", "vi", "auto"],
    ])("%s (fallback %s) → %s", (text, fallback, want) => {
        expect(detectLang(text, fallback)).toBe(want);
    });
});
