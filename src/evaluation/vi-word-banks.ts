/**
 * Kho thành ngữ, tục ngữ, từ láy, từ ghép viết đúng cho bài Tiếng Việt không có tài liệu. Model nhớ sai các thứ này (đọc 44 bài 27/12): gọi "Ăn quả nhớ kẻ trồng cây"
 * là thành ngữ, viết "Máu chảy … sống", xếp "nhút nhát" vào láy vần, lấy "Chuột chạy cùng sào" làm ca dao.
 * Chỉ ghi câu sách tiểu học và THCS xếp rõ một loại; câu có nơi gọi thành ngữ, có nơi gọi tục ngữ hay ca dao ("Máu chảy ruột mềm", "Nước chảy đá mòn", "Lời nói chẳng mất
 * tiền mua…") thì để ngoài. Thêm câu thì giữ đúng chữ quen dùng, nghĩa ngắn một vế.
 */
const pairs = (text: string) => text.trim().split("\n").map((l) => l.split(" = ").map((s) => s.trim()) as [string, string]);
const words = (text: string) => text.trim().split(/\s*,\s*/);

export const THANH_NGU = pairs(`
Đầu voi đuôi chuột = lúc đầu to tát, cuối cùng chẳng ra gì
Nước đổ lá khoai = dạy bảo mãi mà không nghe, không vào
Chậm như rùa = rất chậm
Nhanh như cắt = rất nhanh
Khoẻ như voi = rất khoẻ
Nhát như cáy = rất nhút nhát
Cưỡi ngựa xem hoa = làm qua loa, không tìm hiểu kĩ
Ếch ngồi đáy giếng = hiểu biết ít mà tưởng mình biết nhiều
Chân lấm tay bùn = làm ruộng vất vả
Một nắng hai sương = làm việc vất vả từ sớm đến tối
Chịu thương chịu khó = cần cù, không ngại vất vả
Thức khuya dậy sớm = làm việc chăm chỉ, vất vả
Đồng sức đồng lòng = cùng góp sức, cùng một ý chí
Kề vai sát cánh = luôn ở bên nhau cùng làm việc
Nhường cơm sẻ áo = giúp đỡ nhau lúc khó khăn
Chia ngọt sẻ bùi = cùng chia sẻ vui buồn với nhau
Ba chìm bảy nổi = cuộc sống long đong, vất vả
Lên thác xuống ghềnh = trải qua nhiều gian nan
Gan vàng dạ sắt = gan dạ, không nao núng trước khó khăn
Vào sinh ra tử = trải qua nhiều nguy hiểm, kề bên cái chết
Đẹp như tiên = rất đẹp
Hiền như bụt = rất hiền lành
Trắng như tuyết = rất trắng
Đen như cột nhà cháy = rất đen
Thẳng như ruột ngựa = tính tình thẳng thắn, nghĩ gì nói nấy
Mắt thấy tai nghe = tự mình chứng kiến
Vườn không nhà trống = không để lại gì cho giặc sử dụng
Chuột sa chĩnh gạo = gặp may, rơi vào nơi đầy đủ
Mèo mù vớ cá rán = gặp may tình cờ
Đàn gảy tai trâu = nói điều hay với người không hiểu
Múa rìu qua mắt thợ = khoe tài trước người giỏi hơn mình
Nuôi ong tay áo = giúp đỡ kẻ sau này hại lại mình
Cõng rắn cắn gà nhà = đưa kẻ xấu về hại người của mình
Như cá gặp nước = gặp hoàn cảnh rất hợp với mình
Ăn không ngồi rồi = không chịu làm việc gì
Đứng núi này trông núi nọ = không bằng lòng với cái mình đang có
Cày sâu cuốc bẫm = chăm chỉ làm ruộng
Muôn người như một = mọi người đoàn kết một lòng
Dám nghĩ dám làm = mạnh dạn, có sáng kiến và dám thực hiện
Quê cha đất tổ = nơi tổ tiên, ông bà đã sinh sống
Non xanh nước biếc = cảnh thiên nhiên tươi đẹp
Sơn hào hải vị = món ăn ngon, quý và hiếm
Đứng mũi chịu sào = gánh vác phần việc nặng nhất
Kính trên nhường dưới = tôn trọng người lớn, nhường nhịn người nhỏ
Tôn sư trọng đạo = kính trọng thầy, coi trọng việc học
Học rộng tài cao = hiểu biết nhiều và có tài
Vắt cổ chày ra nước = rất keo kiệt
`);
export const TUC_NGU = pairs(`
Có công mài sắt, có ngày nên kim = kiên trì thì việc khó cũng thành công
Có chí thì nên = có ý chí thì làm được việc
Thua keo này, bày keo khác = thất bại thì làm lại, không nản lòng
Chớ thấy sóng cả mà rã tay chèo = gặp khó khăn không được nản lòng
Lửa thử vàng, gian nan thử sức = khó khăn cho thấy sức mạnh của con người
Thất bại là mẹ thành công = rút kinh nghiệm từ thất bại thì sẽ thành công
Kiến tha lâu cũng đầy tổ = góp từng chút một, lâu ngày thành nhiều
Ăn quả nhớ kẻ trồng cây = biết ơn người tạo ra thứ mình đang hưởng
Uống nước nhớ nguồn = nhớ ơn những người đi trước
Thương người như thể thương thân = yêu thương người khác như chính mình
Một con ngựa đau, cả tàu bỏ cỏ = một người gặp nạn, cả tập thể cùng lo
Một miếng khi đói bằng một gói khi no = giúp đúng lúc khó khăn thì rất quý
Bán anh em xa, mua láng giềng gần = nên sống hoà thuận với hàng xóm
Gần mực thì đen, gần đèn thì sáng = bạn bè, môi trường sống ảnh hưởng đến tính nết
Tốt gỗ hơn tốt nước sơn = phẩm chất bên trong quý hơn vẻ ngoài
Cái nết đánh chết cái đẹp = tính nết tốt quý hơn sắc đẹp
Đói cho sạch, rách cho thơm = dù nghèo khó vẫn sống trong sạch
Giấy rách phải giữ lấy lề = dù khó khăn vẫn giữ nền nếp, phẩm giá
Cây ngay không sợ chết đứng = người ngay thẳng không sợ bị nói xấu
Ở hiền gặp lành = sống tốt thì sẽ gặp điều tốt
Thuốc đắng dã tật, sự thật mất lòng = lời nói thật khó nghe nhưng có ích
Không thầy đố mày làm nên = đề cao công ơn dạy dỗ của người thầy
Học thầy không tày học bạn = nên học hỏi cả từ bạn bè
Muốn biết phải hỏi, muốn giỏi phải học = phải chịu khó hỏi và học
Học ăn, học nói, học gói, học mở = phải học cách cư xử từ việc nhỏ
Đi một ngày đàng, học một sàng khôn = đi nhiều nơi thì hiểu biết thêm nhiều
Trăm hay không bằng tay quen = thực hành nhiều quan trọng hơn chỉ biết lí thuyết
Ăn trông nồi, ngồi trông hướng = cư xử phải ý tứ, biết để ý xung quanh
Tay làm hàm nhai, tay quai miệng trễ = chăm làm thì có ăn, lười biếng thì đói
Có làm thì mới có ăn = muốn có ăn thì phải lao động
Con có cha như nhà có nóc = người cha là chỗ dựa vững chắc của con
Tấc đất tấc vàng = đất đai rất quý
Người ta là hoa đất = con người là thứ quý giá nhất
Nhất nước, nhì phân, tam cần, tứ giống = bốn điều quan trọng khi trồng lúa
Chuồn chuồn bay thấp thì mưa, bay cao thì nắng, bay vừa thì râm = nhìn chuồn chuồn để đoán thời tiết
Mau sao thì nắng, vắng sao thì mưa = nhìn sao trên trời để đoán thời tiết
Ráng mỡ gà, có nhà thì giữ = trời có ráng vàng là sắp có bão
Đêm tháng năm chưa nằm đã sáng, ngày tháng mười chưa cười đã tối = tháng năm đêm ngắn, tháng mười ngày ngắn (âm lịch)
`);
export const TU_LAY: Record<string, string[]> = {
    "từ láy âm đầu": words(`lung linh, long lanh, lấp lánh, xinh xắn, nhỏ nhắn, gọn gàng, sạch sẽ, vội vàng, nhanh nhẹn, chăm chỉ, vui vẻ, buồn bã, mập mạp, mềm mại, dễ dàng, thật thà, rực rỡ, róc rách, rì rào, xào xạc, phập phồng,
        thẳng thắn, ngay ngắn, sẵn sàng, run rẩy, khúc khích, nhút nhát, mát mẻ, lạnh lẽo, nhẹ nhàng, dịu dàng`),
    "từ láy vần": words("lao xao, chót vót, lom khom, liêu xiêu, lon ton, lưa thưa, loanh quanh, lác đác, lấm tấm, bồn chồn, lim dim, bối rối, cheo leo, bỡ ngỡ, lơ mơ, chênh vênh, khéo léo, chơi vơi, lộp độp, bâng khuâng"),
    "từ láy cả tiếng": words("xinh xinh, xanh xanh, xa xa, ào ào, ầm ầm, luôn luôn, khăng khăng, đều đều, nho nhỏ, đo đỏ, trăng trắng, tim tím, đăm đăm"),
    "từ ghép (không phải từ láy)": words("tươi tốt, mặt mũi, đi đứng, buôn bán, nhỏ nhẹ"),
};
export const TU_GHEP: Record<string, string[]> = {
    "từ ghép tổng hợp": words("quần áo, sách vở, bánh kẹo, nhà cửa, ruộng đồng, làng xóm, núi non, bàn ghế, ăn uống, xe cộ, cha mẹ, anh em, ông bà, giày dép, hoa quả, bát đĩa, màu sắc, hình dạng, gò đống, bờ bãi"),
    "từ ghép phân loại": words("xe đạp, xe máy, tàu hoả, đường sắt, bánh rán, bánh chưng, hoa hồng, cá rô, bút chì, núi lửa, nước ngọt, nhà sàn, cây cam, xanh ngắt, đỏ rực, áo mưa, ghế đá, máy bay"),
};

/**
 * Chủ đề gõ không dấu: model tự đoán dấu sai ở cả chủ đề rất hay gặp ("chu ngu vi ngu" → bài về chữ N và M, "trang ngu" → dấu gạch ngang, "thu cung" → thư hỏi mua quà),
 * nên code thêm dấu sẵn cho các cụm chỉ có một cách đọc trong nhà trường. Cụm đọc được hai cách ("van uong" = uông/ương, "so tu" = số từ/số tự nhiên, "luong tu" = lượng từ/lượng tử, "noi qua" = nói quá/nói qua) không ghi vào đây.
 */
const TERMS = `chủ ngữ, vị ngữ, trạng ngữ, bổ ngữ, định ngữ, khởi ngữ, trạng ngữ chỉ nơi chốn, trạng ngữ chỉ thời gian, trạng ngữ chỉ nguyên nhân, trạng ngữ chỉ mục đích, trạng ngữ chỉ phương tiện, thành ngữ, tục ngữ, quán ngữ, điệp ngữ, ngữ pháp, danh từ, động từ, tính từ, đại từ, phó từ, thán từ, trợ từ,
    tình thái từ, quan hệ từ, kết từ, cụm từ, từ láy, từ ghép, từ đơn, từ phức, từ tượng hình, từ tượng thanh, từ mượn, từ Hán Việt, từ đồng nghĩa, từ trái nghĩa, từ đồng âm, từ nhiều nghĩa, từ đa nghĩa, từ vựng,
    từ chỉ sự vật, từ chỉ hoạt động, từ chỉ đặc điểm, từ chỉ trạng thái, từ ngữ, câu ghép, câu đơn, câu phức, câu khiến, câu cầu khiến, câu cảm, câu cảm thán, câu kể, câu trần thuật, câu hỏi, câu nghi vấn, câu phủ định,
    câu ghép chính phụ, câu ghép đẳng lập, câu bị động, câu chủ động, câu rút gọn, câu đặc biệt, dấu chấm, dấu phẩy, dấu hỏi, dấu ngã, dấu hai chấm, dấu chấm phẩy, dấu chấm hỏi, dấu chấm than, dấu chấm lửng,
    dấu gạch ngang, dấu gạch nối, dấu ngoặc kép, dấu ngoặc đơn, nhân hoá, so sánh, ẩn dụ, hoán dụ, nói giảm nói tránh, liệt kê, tương phản, biện pháp tu từ, chính tả, tập làm văn, tập đọc, kể chuyện,
    luyện từ và câu, mở rộng vốn từ, mở bài, thân bài, kết bài, trực tiếp, gián tiếp, đoạn văn, bài văn, văn bản, văn miêu tả, văn tự sự, văn biểu cảm, văn nghị luận, văn thuyết minh, nghị luận xã hội, nghị luận văn học,
    tả cảnh, tả người, tả con vật, tả đồ vật, tả cây cối, viết thư, thơ lục bát, truyện ngắn, truyện cổ tích, truyện ngụ ngôn, truyện cười, truyền thuyết, ca dao,
    truyện Kiều, lão Hạc, tức nước vỡ bờ, tắt đèn, chí Phèo, vợ chồng A Phủ, tấm Cám, thánh Gióng, dế Mèn phiêu lưu kí, chiếc lược ngà, lặng lẽ Sa Pa, bình Ngô đại cáo, nam quốc sơn hà,
    bảng chữ cái, nguyên âm, phụ âm, âm đầu, vần, thanh điệu, thú cưng, thú cưng của em, đồ ăn nhanh, làm thêm giờ, cá voi, cá heo, cá mập, ô nhiễm môi trường, bảo vệ môi trường, biến đổi khí hậu, phản xạ ánh sáng, hoá trị, số hữu tỉ, số vô tỉ, đòn bẩy, thể tích,
    Lý Thường Kiệt, Trần Hưng Đạo, Trần Quốc Tuấn, Trần Quốc Toản, Trần Thủ Độ, Trần Nhân Tông, Trần Bình Trọng, Trần Nhật Duật, Trần Quang Khải, Hai Bà Trưng, khởi nghĩa Bà Triệu, Đinh Bộ Lĩnh, Đinh Tiên Hoàng, Lý Thái Tổ, Lý Công Uẩn,
    Lý Nam Đế, Triệu Quang Phục, Mai Thúc Loan, Khúc Thừa Dụ, Dương Đình Nghệ, Lê Đại Hành, Lê Thánh Tông, Hồ Quý Ly, Mạc Đăng Dung, Lương Thế Vinh, Ngô Sĩ Liên, Lê Văn Hưu, Lê Quý Đôn, Chu Văn An, Mạc Đĩnh Chi, Nguyễn Bỉnh Khiêm, Lê Hữu Trác,
    Nguyễn Công Trứ, Nguyễn Trường Tộ, Nguyễn Trung Trực, Phan Đình Phùng, Tôn Thất Thuyết, Hoàng Hoa Thám, Phan Bội Châu, Phan Châu Trinh, Nguyễn Tất Thành, Nguyễn Ái Quốc, Hồ Chí Minh, Võ Nguyên Giáp, Tôn Đức Thắng, Nguyễn Thị Minh Khai,
    Võ Thị Sáu, Phan Đình Giót, Bế Văn Đàn, Tô Vĩnh Diện, Cù Chính Lan, Nguyễn Văn Trỗi, An Dương Vương, nước Âu Lạc, nước Văn Lang, phong trào Cần Vương, phong trào Đông Du, khởi nghĩa Lam Sơn, khởi nghĩa Yên Thế, khởi nghĩa Tây Sơn,
    Ngô Quyền, Lê Lợi, Quang Trung, Nguyễn Huệ, Nguyễn Trãi, Lý Bí, Phùng Hưng, Trương Định, Lê Hoàn, Kim Đồng, Bác Hồ, Hùng Vương, Hồ Xuân Hương, Bà Huyện Thanh Quan, Đoàn Thị Điểm, Nguyễn Đình Chiểu, Nguyễn Khuyến, Trần Tế Xương, Tố Hữu,
    Xuân Diệu, Huy Cận, Hàn Mặc Tử, Chế Lan Viên, Nam Cao, Ngô Tất Tố, Vũ Trọng Phụng, Thạch Lam, Tô Hoài, Xuân Quỳnh, Phạm Tiến Duật, Nguyễn Quang Sáng, Nguyễn Thành Long, Nguyễn Minh Châu, Lê Minh Khuê, Trần Đăng Khoa,
    Thục Phán, Yết Kiêu, Sọ Dừa, Huỳnh Thúc Kháng, Mỵ Châu Trọng Thuỷ, Mị Châu Trọng Thuỷ, Hoàng Liên Sơn`;
/** Bỏ thanh điệu, giữ ă â ê ô ơ ư. */
export const toneless = (s: string) => s.normalize("NFD").replace(/[\u0300\u0301\u0303\u0309\u0323]/g, "").normalize("NFC");
export const unmark = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").replace(/đ/g, "d").replace(/Đ/g, "D");
const TERM_OF = new Map(TERMS.split(/\s*,\s*/).filter((t) => t.includes(" ")).map((t) => [unmark(t).toLowerCase(), t]));
const oneOf = (terms: string[]) => `(?<![\\p{L}\\p{M}])(?:${terms.sort((a, b) => b.length - a.length).join("|")})(?![\\p{L}\\p{M}])`;
const TERM_RE = new RegExp(oneOf([...TERM_OF.keys()]), "giu");
// Cụm hai tiếng chỉ thêm dấu khi cả chủ đề là thuật ngữ và chữ nối: "dao dong tu do", "tet trung thu cung gia dinh", "yeu cau ke ten" đều chứa một cụm như vậy (review 27/12).
// Vài cụm ba tiếng cũng vậy: "moi quan he tu nhien", "tu tuong thanh nien", "tu dong am thanh", "mua thu cung cua em", "so nguyen cong tru", "chu van an at", "gia tri mac dinh chi doc", "mat tran thu do".
const WHOLE_ONLY = /^(?:quan he tu|tu tuong (?:hinh|thanh)|tu dong am|thu cung cua em|nguyen cong tru|chu van an|mac dinh chi|tran thu do)$/;
const LONG_RE = new RegExp(oneOf([...TERM_OF.keys()].filter((t) => t.split(" ").length > 2 && !WHOLE_ONLY.test(t))), "giu");
const JOINING = /(?<!\p{L})(?:phan biet|on tap|luyen tap|bai tap|nhan biet|tim hieu|ve|dat cau|nhan vat|tac gia|nha tho|nha van|vua|anh hung|khoi nghia|chien thang|va|voi|hay|hoac|cac|trong cau|(?:lop|bai|tiet|tuan) \d+)(?!\p{L})/giu;
const MARKED_RE = new RegExp(`(?<!\\p{L})(?:${[...TERM_OF.values()].sort((a, b) => b.length - a.length).join("|")})(?!\\p{L})`, "giu");
/** Phần chủ đề ngoài các thuật ngữ đã có dấu: "trạng ngữ chi noi chon" còn "chi noi chon" để model đọc nốt. */
export const withoutTerms = (topic: string) => topic.normalize("NFC").replace(MARKED_RE, " ");
const RHYME_TOPIC = /^\s*(?:bai \d+\s*[:.-]?\s*)?van(?:(?:\s*[,/-]\s*|\s+(?:(?:va|hay)\s+)?)(?:[aeiouy]{1,3}(?:ch|nh|ng|[cmnpt])|[aeiouy]{2,3}))+\s*$/i;
/** Thêm dấu cho thuật ngữ nhà trường gõ không dấu; chủ đề đã có dấu (người gõ có bộ gõ tiếng Việt) thì để nguyên. Phần không chắc thì model đọc (TOPIC_READ). */
export function markTerms<T extends string | null | undefined>(text: T): T | string {
    if (!text || unmark(text) !== text.normalize("NFC")) return text;
    // "van an at", "Van uong": bài học vần lớp 1; model đọc thành "An toàn cho bé", tên người (đo 27/12).
    if (RHYME_TOPIC.test(text)) return text.replace(/van/i, (v) => (v === "van" ? "vần" : v === "VAN" ? "VẦN" : "Vần"));
    const whole = !/[\p{L}\d]/u.test(text.replace(TERM_RE, " ").replace(JOINING, " "));
    return text.replace(whole ? TERM_RE : LONG_RE, (hit) => {
        const term = TERM_OF.get(hit.toLowerCase())!;
        return hit === hit.toUpperCase() ? term.toUpperCase() : /^\p{Lu}/u.test(hit) ? term[0]!.toUpperCase() + term.slice(1) : term;
    });
}

/**
 * Cụm từ viết đúng cho bài phân biệt âm đầu (s/x, tr/ch…). Không có kho thì model bịa: "Mẹ đi ... chợ", "Con ...á", 6/24 bài 422 (đo 27/12).
 * Mỗi cụm chỉ có một tiếng mang âm đang luyện (c/k: tính tiếng cuối), không có tiếng nào mang âm kia, và đổi sang âm kia là sai hẳn: "nấu xôi" (nấu sôi), "con nai" (con lai),
 * "dòng sông" cho d (giòng sông là cách viết cũ) thì để ngoài.
 */
const phrases = (text: string) => text.trim().split(/\s*,\s*/);
export const INITIAL_PHRASES: Record<string, string[]>[] = [
    {
        s: phrases("quyển sách, dòng sông, ngôi sao, buổi sáng, hoa sen, con sóc, sân bóng, tiếng sấm, con suối, sửa nhà, con sâu, con sên, sinh nhật, giọt sương, chim sẻ, sóng biển, ly sữa, số chín"),
        x: phrases("xe đạp, mùa xuân, màu xanh, quả xoài, cái xẻng, khúc xương, xay lúa, xà phòng, xem phim, xin lỗi, xếp hàng, gói xôi, thợ xây, xuồng ba lá, lối xóm, xa nhà, xúc cát, cây xoan"),
    },
    {
        tr: phrases("con trâu, cây tre, quả trứng, mặt trăng, bầu trời, trường học, trái tim, bức tranh, trồng cây, đánh trống, tết Trung thu, con trăn, trời mưa, bên trái, trang vở, trèo cây, trả bài, trẻ em"),
        ch: phrases("con chó, con chim, quả chuối, cái chăn, cái chổi, cha mẹ, chạy bộ, chú mèo, chị gái, đi chợ, cái chén, bát cháo, chiếc áo, chữ viết, con chuột, bàn chân, chia kẹo, chín giờ"),
    },
    {
        l: phrases("quả lê, lá cây, con lợn, bông lúa, lớp học, tờ lịch, lọ hoa, cái lược, làng xóm, con lừa, túp lều, ngọn lửa, lau bảng, lễ phép, cái lưới, lưng áo, lội sông"),
        n: phrases("quả na, nấu cơm, nước uống, ngọn núi, cái nón, nụ hoa, trời nắng, trời nóng, nằm ngủ, năm học, cái nồi, cái nơ, nói chuyện, nải chuối, bác nông dân, màu nâu, cái nôi"),
    },
    {
        r: phrases("rau cải, cá rô, cái rổ, rửa tay, rừng cây, con rùa, con rắn, rạp xiếc, răng sữa, rèm cửa, rét buốt, mưa rào, ra chơi, hàng rào, bộ râu, rót nước"),
        d: phrases("dưa hấu, con dế, đôi dép, cây dừa, con dê, dạy học, sợi dây, quả dứa, thả diều, con dao, dắt xe, dấu phẩy, nhảy dây, dép nhựa, cái dù"),
        gi: phrases("cô giáo, giúp đỡ, giấc mơ, tờ giấy, đôi giày, gió mát, cái giếng, giọt nước, giờ học, giá sách, con gián, giã gạo, giỏ hoa, giặt quần áo, tháng giêng"),
    },
    {
        c: phrases("con cá, cái cốc, cô giáo, con cua, cây cối, nồi cơm, củ cải, lá cờ, quả cam, cổng trường, cầu vồng, cánh diều, cái cặp, con công"),
        k: phrases("dao kéo, viên kẹo, kể chuyện, đàn kiến, mắt kính, que kem, kim chỉ, kẻ vở, kênh rạch, kì nghỉ, kiên trì, chữ kí, kiểm tra, kết bạn"),
    },
    {
        g: phrases("con gà, nhà ga, tủ gỗ, cái gối, gấu bông, hạt gạo, gương soi, gõ cửa, củ gừng, gặp bạn, gót chân, gánh lúa, gầy yếu, gội đầu"),
        gh: phrases("bàn ghế, ghi bài, ghé thăm, con ghẹ, ghép hình, ghe thuyền, ghim giấy, ghi nhớ, ghen tị"),
    },
    {
        ng: phrases("con ngựa, ngôi nhà, ngủ trưa, bắp ngô, ngọn núi, ngày mai, con ngỗng, ngón tay, rất ngoan, ngửi hoa, cá ngừ, ngã ba"),
        ngh: phrases("nghỉ hè, nghe nhạc, con nghé, củ nghệ, suy nghĩ, nghiêng đầu, nghịch nước, nghèo khó, lắng nghe, một nghìn"),
    },
];
const INITIAL = /^(?:ngh|ng|nh|gh|gi|kh|ph|qu|th|tr|ch|[bcdđghklmnprstvx])?/iu;
export const initialOf = (syllable: string) => INITIAL.exec(syllable)![0].toLowerCase();
/** Đổi âm đầu đang luyện trong cụm từ: "quyển sách", s → x: "quyển xách". */
export const misspell = (phrase: string, from: string, to: string) => {
    const syllables = phrase.split(" ");
    const at = syllables.map(initialOf).lastIndexOf(from);
    return syllables.map((s, i) => {
        if (i !== at) return s;
        // "giếng" là gi + iêng, "giềng" viết một chữ i: "riếng", không phải "rếng"; "củ giềng", không phải "giiềng".
        const rest = from === "gi" && /^ê/u.test(toneless(s.slice(2))) ? s.slice(1) : s.slice(from.length);
        const start = to === "gi" && /^i/u.test(rest.normalize("NFD")) ? "g" : to;
        return (/^\p{Lu}/u.test(s) ? start[0]!.toUpperCase() + start.slice(1) : start) + rest;
    }).join(" ");
};
// Từ chắc chắn viết đúng của bài c/k, g/gh, ng/ngh: cụm trong kho, từng tiếng của cụm có âm đầu đó, và các từ AI hay lấy làm đáp án (đo 27/12).
const KNOWN_SPELLINGS = new Set([
    ...INITIAL_PHRASES.flatMap((g) => ["c", "k", "g", "gh", "ng", "ngh"].flatMap((x) => (g[x] ?? []).flatMap((p) => [p, ...p.split(" ").filter((s) => initialOf(s) === x)]))),
    ...phrases("nghỉ ngơi, nghĩ ngợi, nghi ngờ, nghề, người, ngồi, kính, kê, cáo, cô, cửa, ghé, ghép, gạo, gấu"),
]);
export const knownSpelling = (text: string) => KNOWN_SPELLINGS.has(text.normalize("NFC").toLowerCase().trim());
/** Cụm từ của các âm đầu bài đang luyện; các âm không cùng một nhóm dễ lẫn thì không có. */
export function initialPhrases(initials: readonly string[]): Record<string, string[]> | undefined {
    const group = initials.length >= 2 ? INITIAL_PHRASES.find((g) => initials.every((x) => x in g)) : undefined;
    return group && Object.fromEntries(initials.map((x) => [x, group[x]!]));
}

// Cách đọc theo sách Tiếng Việt lớp 1. Không đưa thì bài lý thuyết dạy ngược ("ch cong lưỡi, tr thẳng lưỡi") và bịa mẹo theo nghĩa
// ("từ bắt đầu bằng x thường chỉ hành động di chuyển"): 9/12 bài đo 27/12.
const SOUNDS: Record<string, string> = {
    s: "s: cong đầu lưỡi về phía vòm miệng, hơi xát mạnh",
    x: "x: không cong lưỡi, đầu lưỡi gần chân răng, hơi ra nhẹ",
    tr: "tr: cong đầu lưỡi chạm vòm miệng rồi bật hơi",
    ch: "ch: không cong lưỡi, mặt lưỡi chạm vòm miệng rồi bật hơi",
    l: "l: đầu lưỡi chạm lợi trên, hơi ra hai bên lưỡi, bịt mũi vẫn đọc được",
    n: "n: đầu lưỡi chạm lợi trên, hơi ra đằng mũi, bịt mũi thì khó đọc",
    r: "r: cong đầu lưỡi, lưỡi hơi rung",
    d: "d: không cong lưỡi",
    gi: "gi: đọc giống d",
};
/** Lời dặn cho bài lý thuyết phân biệt âm đầu. */
export function soundFacts(initials: readonly string[]): string {
    // Chỉ d và gi: hai chữ đọc như nhau, không có gì để tả khác nhau.
    const alike = initials.every((x) => x === "d" || x === "gi");
    const facts = alike ? [] : initials.flatMap((x) => SOUNDS[x] ?? []);
    const how = facts.length
        ? `Explain how the sounds differ with exactly these facts, in simple words: ${facts.join("; ")}. Many people mix them up when speaking, so the spelling of each word has to be remembered. Say nothing else about the tongue, lips, breath or voice, and unless the teacher asks for a tip give no rule by meaning or kind of word (things, animals, nature, movement…): none holds for every word.`
        : `${initials.map((x) => `"${x}"`).join(" and ")} are read exactly alike; ${alike ? "the spelling of each word has to be remembered" : "only the spelling rule tells them apart"}.`;
    return `${how} For each letter give 6 phrases of spelling_bank as examples, a few of them inside short, natural sentences.`;
}
// Kiến thức mà bài Tiếng Việt hay dạy sai khi không được nhắc (đo 27/12): "c đứng trước a, o, ê", "vần qu đọc giống âm g", "ghi" làm ví dụ cho chữ g;
// "Cô: em gái của bố hoặc mẹ". Chỉ xét chủ đề viết thường.
const LETTER = /(?<!\p{L})(?:ngh?|gh?|qu?|c|k)(?!\p{L})/gu;
// Vitamin C và K, chữ hoa C, bảng chữ cái, công thức Q = mc: không phải bài chính tả c/k/q.
const NOT_SPELLING = /vitamin|chữ hoa|chu hoa|tập viết|tap viet|bảng chữ cái|bang chu cai|công thức|cong thuc|(?:kí|ký) hiệu|k[iy] hieu/u;
const SPELLING_CUE = /(?<!\p{L})(?:chính tả|chinh ta|quy tắc|quy tac|luật|luat|phân biệt|phan biet|cách viết|cach viet|điền|dien|dùng|dung|khi nào|khi nao|âm|am)(?!\p{L})/u;
// "c, k, q" đi liền nhau thì chỉ có thể là bài chính tả, không cần chữ báo hiệu ("Tuần 5: c k q", "Viết c, k hay q?").
const CKQ = /(?<!\p{L})[ckq](?:[\s,/–-]+(?:(?:và|va|hay|hoặc|hoac|với|voi)\s+)?(?:c|k|qu?)(?!\p{L})){2}/u;
// "Đại từ xưng hô", "chú bác sĩ", "hồ nói gì" không phải bài họ hàng.
const FAMILY = /(?<!\p{L})(?:gia đình|gia dinh|họ hàng|ho hang|họ (?:nội|ngoại)|ho noi(?:,| va)? ho ngoai|(?:ông|bà) (?:nội|ngoại)|ông bà|chú,? thím|cậu,? mợ|người thân|nguoi than|(?<!từ )(?<!tu )(?:xưng hô|xung ho)|cô,? dì|co,? di,? chu|chú,? bác(?! sĩ)|chu,? bac(?! (?:si|ho)(?!\p{L})))(?!\p{L})/u;
const BACK_VOWELS = "a, ă, â, o, ô, ơ, u, ư";
const LETTER_FACTS: [string[], string][] = [
    [["c", "k"], `k is written before i, y, e, ê (kẻ, kính, kéo, kể, kiến); c is written before ${BACK_VOWELS} (cá, cô, cửa, cơm)`],
    [["q", "qu"], 'q is always followed by u, and "qu" is read "quờ" (quả, quê, quyển, quà)'],
    [["g", "gh"], `gh is written before i, e, ê (ghế, ghi, ghé, ghép); g is written before ${BACK_VOWELS} (gà, gỗ, gạo, gấu)`],
    [["ng", "ngh"], `ngh is written before i, e, ê (nghỉ, nghe, nghề, nghĩ); ng is written before ${BACK_VOWELS} (ngủ, ngồi, người, ngày)`],
];
/** Các chữ c/k/q, g/gh, ng/ngh mà bài chính tả nhắc tới; rỗng khi không phải bài về các chữ này. */
export function topicLetters(topic: string): Set<string> {
    const t = topic.normalize("NFC").toLowerCase().replace(/\s+/g, " ");
    const letters = new Set(t.match(LETTER));
    // "gh", "ngh", "qu" đứng riêng chỉ có thể là bài chính tả; "c, k" thì cần chữ báo hiệu, hoặc chủ đề không còn gì ngoài các chữ đó ("Bài 5: c, k, q").
    const bare = !/\p{L}/u.test(t.replace(LETTER, " ").replace(/(?<!\p{L})(?:bài|bai|ôn tập|on tap|luyện tập|luyen tap|và|va|hay|hoặc|hoac)(?!\p{L})/gu, " "));
    return !NOT_SPELLING.test(t) && (["gh", "ngh", "qu"].some((x) => letters.has(x)) || CKQ.test(t) || (letters.size >= 2 && (bare || SPELLING_CUE.test(t)))) ? letters : new Set();
}
export function topicFacts(topic: string): string | null {
    const letters = topicLetters(topic);
    if (letters.size) {
        // Chỉ nêu điều đúng và ví dụ có sẵn: dặn "nghe không phải ví dụ của ng" thì model lôi ra bàn trong bài ("Tôi sẽ tránh dùng từ nghe…", đo 27/12: 4/10 bài).
        const facts = LETTER_FACTS.filter(([group]) => group.some((x) => letters.has(x))).map(([, fact]) => fact);
        if (letters.has("c") && (letters.has("q") || letters.has("qu"))) facts.push('before u both c and q are found ("cuốc", "quốc"), so the spelling of such a word has to be remembered');
        return `Everything this activity says about these letters must agree with these facts: ${facts.join("; ")}. Unless the teacher asks for other words, take the examples of each letter from the brackets after it. State no other rule or exception, and compare these letters only with each other.`;
    }
    if (FAMILY.test(topic.normalize("NFC").toLowerCase().replace(/\s+/g, " "))) {
        // Chỉ nêu cách gọi giống nhau ở mọi miền: chị của bố là "bác" (Bắc) hay "cô" (Nam), chồng của dì là "chú" hay "dượng".
        return "Whatever this activity says about relatives must agree with these facts: ông bà nội là bố mẹ của bố; ông bà ngoại là bố mẹ của mẹ; bác là anh của bố; chú là em trai của bố; cô là em gái của bố; cậu là em trai của mẹ; dì là em gái của mẹ; thím là vợ của chú; mợ là vợ của cậu. When this activity explains or asks about relatives beyond parents, grandparents, brothers and sisters, use only those listed here, worded as here, unless the teacher names others. Never mix up the father's side and the mother's side, in example sentences too.";
    }
    return null;
}
export const TONE_FACTS =
    'This lesson is about the tone marks dấu hỏi and dấu ngã on a vowel, not about the question mark. Explain them with exactly these facts, in simple words: dấu hỏi: giọng đi xuống rồi hơi lên ở cuối, như "hỏi"; dấu ngã: giọng đi lên và bị ngắt ở giữa, như "ngã". In many regions people say them alike, so the mark of each word has to be remembered. Unless the teacher asks for a tip, give no rule by meaning or kind of word.';
