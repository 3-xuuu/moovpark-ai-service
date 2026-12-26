/**
 * Luật thơ tiếng Việt cho bài Ngữ văn: model nhớ sai (đo 26/12, qwen3.8-flash, không tài liệu: bài "vần liền, vần cách, vần ôm" và "gieo vần lục bát" sai 8/8,
 * như "tiếng 6 câu lục vần với tiếng 8 câu bát", "vần liền là hai chữ đứng cạnh nhau trong câu"). Gửi cho cả lượt soạn và lượt kiểm đáp án: lượt kiểm cùng model, cũng nhớ sai.
 */
const RULES = `- Vần chân: gieo ở cuối dòng thơ. Vần lưng: gieo ở giữa dòng thơ, vần với tiếng cuối dòng trên (lục bát, song thất lục bát) hoặc với một tiếng trong cùng dòng (tục ngữ).
- Tục ngữ. Vần sát: hai tiếng liền nhau vần với nhau ("Nhà sạch thì mát, bát sạch ngon cơm": mát – bát). Vần cách: hai tiếng vần với nhau nhưng có tiếng khác ở giữa ("Đêm tháng Năm chưa nằm đã sáng": Năm – nằm).
- Khổ thơ bốn dòng, xét tiếng cuối dòng. Vần liền: hai dòng liền nhau vần với nhau (dòng 1 với dòng 2, dòng 3 với dòng 4: a a b b). Vần cách: hai dòng cách nhau một dòng vần với nhau (dòng 1 với dòng 3, dòng 2 với dòng 4: a b a b; nhiều khổ chỉ có dòng 2 vần với dòng 4). Vần ôm: dòng 1 vần với dòng 4, dòng 2 vần với dòng 3 (a b b a). Vần hỗn hợp: các kiểu trên xen nhau, không theo một trật tự.
- Lục bát: một dòng 6 tiếng (lục) rồi một dòng 8 tiếng (bát). Tiếng thứ 6 dòng lục vần với tiếng thứ 6 dòng bát (vần lưng); tiếng thứ 8 dòng bát vần với tiếng thứ 6 dòng lục tiếp theo (vần chân). Tiếng thứ 6 dòng bát chỉ vần với dòng lục ngay trên nó, không vần với dòng lục tiếp theo. Hai dòng đều kết thúc bằng thanh bằng; tiếng thứ 2, 4, 6 thường là bằng, trắc, bằng. Ví dụ (Truyện Kiều): "Trăm năm trong cõi người ta / Chữ tài chữ mệnh khéo là ghét nhau / Trải qua một cuộc bể dâu / Những điều trông thấy mà đau đớn lòng": ta – là (vần lưng), nhau – dâu (vần chân), dâu – đau (vần lưng). Lục bát biến thể, hay gặp trong ca dao, có thể đổi số tiếng, chỗ gieo vần hoặc thanh ("Con cò mà đi ăn đêm / Đậu phải cành mềm lộn cổ xuống ao": đêm vần với mềm ở tiếng thứ 4).
- Song thất lục bát: mỗi khổ có hai dòng 7 tiếng, một dòng 6 tiếng, một dòng 8 tiếng. Tiếng thứ 7 của dòng bảy trên vần với tiếng thứ 5 của dòng bảy dưới (vần lưng, vần trắc); tiếng thứ 7 của dòng bảy dưới vần với tiếng thứ 6 dòng lục (vần chân, vần bằng); dòng lục với dòng bát như thơ lục bát; tiếng thứ 8 dòng bát vần với tiếng thứ 5 của dòng bảy đầu khổ sau (vần lưng, vần bằng). Ví dụ (Chinh phụ ngâm): "Cùng trông lại mà cùng chẳng thấy / Thấy xanh xanh những mấy ngàn dâu / Ngàn dâu xanh ngắt một màu / Lòng chàng ý thiếp ai sầu hơn ai": thấy – mấy (vần lưng), dâu – màu (vần chân), màu – sầu (vần lưng).
- Thất ngôn bát cú Đường luật: 8 dòng, mỗi dòng 7 tiếng; vần bằng ở tiếng cuối các dòng 1, 2, 4, 6, 8; dòng 3 đối với dòng 4, dòng 5 đối với dòng 6; bố cục thường chia đề, thực, luận, kết; niêm: dòng 1 với 8, 2 với 3, 4 với 5, 6 với 7; tiếng thứ 2 của dòng 1 là thanh bằng thì bài theo luật bằng, thanh trắc thì theo luật trắc. Thất ngôn tứ tuyệt Đường luật: 4 dòng, mỗi dòng 7 tiếng, vần ở tiếng cuối các dòng 1, 2, 4.`;

/** "Vần ôm, ơm" lớp 1 không phải bài thơ: "vần ôm" đứng một mình thì không tính. */
const POEM = /(?<!đánh )vần (?:liền|cách|chân|lưng|sát|hỗn hợp)(?!\p{L})|(?:gieo|hiệp) vần|vần(?:,| và) nhịp|lục bát|luc bat|thất ngôn|tứ tuyệt|thơ đường|đường luật|luật (?:thơ|bằng)(?!\p{L})|thể thơ(?!\p{L})|làm (?:một )?(?:bài )?thơ(?!\p{L})|thơ (?:bốn|năm|sáu|bảy|tám) chữ/u;

/** Đoạn luật thơ nối vào lượt user; null khi bài không nói về cách làm thơ hay bé dưới 8 tuổi (bài học vần, "trò chơi gieo vần eo, ao"). */
export function poemRules(age: number | null | undefined, ...texts: (string | null | undefined)[]): string | null {
    if (age != null && age < 8) return null;
    return POEM.test(texts.filter(Boolean).join("\n").normalize("NFC").toLowerCase())
        ? `Rules of Vietnamese verse as schools teach them. Trust them over your own memory; only a source_text that teaches it differently wins over them.\n${RULES}\nIn a poem, a rhyme links the positions above, not two words that merely stand near each other in one line.`
        : null;
}

/**
 * "Tiếng thứ 6 của dòng bát vần với vị trí nào ở dòng lục tiếp theo?": model viết nhầm 8 thành 6 ở đề, đáp án và lời giải vẫn đúng (đo 26/12: khoảng 1/10 câu trắc
 * nghiệm lục bát, đã gửi luật thơ; lượt kiểm chỉ bắt được 8/10) → code đổi lại số. Mẫu khớp liền tới dấu hỏi và đáp án phải là "tiếng thứ 6", để không đụng
 * câu đúng ("… ở dòng lục phía trên chứ không phải dòng lục tiếp theo?") hay câu bẫy ("Không vần với tiếng nào").
 * shortcut: đảo thứ tự câu ("Ở dòng lục tiếp theo, tiếng nào vần với tiếng thứ 6 dòng bát?") thì chỉ có lượt kiểm bắt.
 */
const SWAPPED = /(tiếng (?:thứ )?\**)(?:6|sáu)(?=\** (?:của |ở |trong )?\**(?:dòng|câu) bát\**(?: \([^)]{0,40}\))?(?: (?!không|chẳng|chưa)[\p{L}*]+){0,3} \**vần(?: chân)?\** với \**(?:tiếng|vị trí) (?:nào|thứ mấy)\** (?:của|ở|trong|thuộc) \**(?:dòng|câu)(?: lục\**(?: \([^)]{0,40}\))?)? (?:ngay |liền )?(?:tiếp theo|kế tiếp|tiếp sau|phía sau|sau)(?: đó| nó)?\**\s*\?)/giu;
export function fixVerseQuestion(question: string, answers: string[]): string {
    const answer = answers.length === 1 ? answers[0]!.normalize("NFC") : "";
    if (!/^\**tiếng (?:thứ )?\**(?:6|sáu)(?![\p{L}\p{N}])/iu.test(answer) || /không|trên|trước/iu.test(answer)) return question;
    const text = question.normalize("NFC");
    const fixed = text.replace(SWAPPED, (_, head: string) => `${head}8`);
    return fixed === text ? question : fixed;
}
