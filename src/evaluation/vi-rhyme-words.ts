/**
 * Kho chữ theo vần cho bài điền luyện vần lớp 1: model ít khi tự nghĩ ra chữ mang vần (đo 26/12, 24 lượt: 7 lượt không ra bài, trung bình 1,4 ô/bài).
 * Chỉ danh từ, động từ, tính từ bé đã biết; hư từ thì model đặt câu gượng (như TONE_WORDS). Vần ít chữ thì để ít, không nhét chữ lạ.
 * Không để hai chữ cùng vần hợp một câu ("rửa mắt/mặt", "quả táo/đào", "con sóc/cóc nhảy"): bé điền chữ kia là bị chấm sai. Không để chữ phải láy
 * ("chuồn chuồn": `dropEchoes` xoá chữ lặp cạnh ô).
 */
const WORDS = `
ai: tai vải nai chai hái mái bài trai
ay: tay máy bay chạy cày váy gáy
ây: cây mây dây gậy giấy thầy tẩy bầy
ao: sao áo gạo cao táo cáo chào
au: rau cau tàu màu lau cháu đau sáu
âu: trâu gấu bầu cầu câu nấu chậu sâu
eo: mèo kẹo leo béo kéo treo dẻo
êu: lều kêu thêu trêu rêu
iu: rìu địu dịu chịu
ưu: cừu lựu cứu
iêu: diều chiều chiếu
yêu: yêu yếu
oi: voi còi nói ngói sói khói đói tỏi
ôi: nồi xôi đồi chổi gối môi đôi ngồi
ơi: bơi trời dơi phơi mới đợi
ui: túi núi mũi vui bụi cúi
ưi: gửi ngửi
uôi: chuối muối suối đuôi ruồi nuôi
ươi: cười lưới tươi lưỡi sưởi mười
ươu: hươu khướu bướu
ia: bìa đĩa mía thìa chia
ua: cua rùa múa đũa lúa mua búa
ưa: mưa dừa sữa cửa ngựa cưa rửa
am: cam khám làm tám
ăm: tắm tằm nằm chăm tăm cằm năm thăm
âm: ấm mầm nấm cầm đầm sấm đấm
em: kem xem em rèm tem
êm: đêm nệm đếm mềm
im: chim kim tim phim lim tìm
om: đóm khóm gom chòm xóm
ôm: tôm ôm cốm gốm hôm
ơm: cơm thơm rơm bơm
um: chum cúm chùm trùm
iêm: tiêm kiếm diêm điểm liềm
yêm: yếm
uôm: buồm nhuộm
ươm: bướm lượm gươm
an: bàn đàn sàn gián nhãn bán
ăn: ăn khăn rắn lặn ngắn
ân: chân sân cân phấn gần lân
en: đèn sen khen len chén
ên: nến bến tên đền lên
in: pin chín xin nhìn in tin kín
on: con ngon tròn nón lon bón
ôn: chồn thôn trốn bốn khôn
ơn: lợn sơn trơn cơn
un: giun bún phun run đun
iên: biển kiến điện tiên tiền
yên: yên yến
uôn: cuốn buồn khuôn cuộn muộn
ươn: vườn vượn lươn mượn sườn
ang: vàng hàng mang bảng làng bàng
ăng: măng trăng răng nắng trắng
âng: tầng nâng vâng dâng
eng: xẻng kẻng
iêng: giếng riềng chiêng miệng tiếng nghiêng
yêng: yểng
ong: ong bóng vòng phòng nóng võng dong
ông: sông trống trồng bông hồng rộng cổng
ung: thùng bụng súng rung
ưng: trứng rừng lưng gừng sừng bưng
uông: chuông xuồng chuồng ruộng uống muống
ương: gương đường trường giường nướng hương
anh: bánh tranh xanh chanh cành canh lạnh nhanh
ênh: kênh bệnh lệnh bênh
inh: kính bình hình xinh lính đỉnh
ac: bác lạc hạc nhạc vác thác
ăc: mặc lắc tắc bắc đặc
âc: bậc gấc nấc giấc
oc: sóc học tóc ngọc khóc
ôc: ốc cốc dốc gốc lốc
uc: cúc trúc bục xúc chục
ưc: mực thức sức đực
iêc: xiếc tiệc việc biếc chiếc
uôc: đuốc thuốc cuốc buộc guốc luộc
ươc: nước thước lược bước rước
ach: sách gạch vách khách
êch: ếch lệch
ich: lịch xích kịch bịch thích
ap: đạp tháp rạp cáp nháp
ăp: bắp cặp lắp nắp đắp
âp: tập nấp đập mập thấp
ep: dép chép đẹp kẹp tép
êp: bếp nếp xếp
ip: nhíp kịp chíp
op: họp cọp góp
ôp: hộp xốp lốp nộp
ơp: lớp chớp lợp đớp
up: búp chụp giúp túp cúp
iêp: thiếp tiếp hiệp
ươp: mướp ướp
at: hát cát bát mát quạt nhạt
ăt: cắt tắt mặt giặt
ât: đất mật bật cất gật
et: vẹt két sét nét
êt: tết dệt rết vết
it: vịt mít hít
ot: hót ngọt rót sọt gọt
ôt: cột bột tốt đốt một
ơt: ớt vợt thớt bớt
ut: bút hút lụt sút nút
ưt: mứt nứt đứt vứt
iêt: viết biết nhiệt
uôt: chuột vuốt nuốt
ươt: lướt ướt vượt trượt
oa: hoa loa khóa tòa xóa
oe: khoe xòe khỏe lóe
uê: huệ thuê Huế
uy: thủy khuy huy lũy nhụy
uya: khuya
oai: khoai xoài thoại ngoài
oay: xoay xoáy ngoáy
uây: khuấy
oan: toán ngoan khoan đoàn
oăn: xoăn khoăn
uân: xuân tuần khuân
uyên: thuyền truyện chuyền luyện
oang: khoang choàng hoảng thoáng
oăng: hoẵng
oanh: khoanh toanh doanh
oat: hoạt thoát
uât: thuật luật xuất
uyt: huýt tuýt buýt suýt
uyêt: tuyết khuyết
oac: khoác toạc
`;

export const RHYME_WORDS: ReadonlyMap<string, readonly string[]> = new Map(
    WORDS.trim().split("\n").map((line) => {
        const [rhyme, words] = line.split(": ") as [string, string];
        return [rhyme, words.split(" ")];
    }),
);
