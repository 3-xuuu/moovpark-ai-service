# Tạo bản tiếng Anh của gen_kq.py (BE): thay đúng các chuỗi chữ hiện trong ảnh, mọi hình vẽ giữ nguyên.
# Dùng: python3 -I kq-en.py <gen_kq.py> <kq-strings.en.json> <ra gen_kq_en.py>
import json, sys

src, table, out = sys.argv[1:4]
s = open(src, encoding="utf-8").read()
t = json.load(open(table, encoding="utf-8"))
for vi, en in t.items():
    old = f"'{vi}'"
    n = s.count(old)
    assert n >= 1, f"không thấy chuỗi {old} trong gen_kq.py"
    # gen_kq.py ghi chữ thẳng vào SVG không thoát ký tự: & < > làm hỏng SVG (svg2png sẽ chụp trang lỗi XML).
    assert not any(c in en for c in '\\"&<>'), en
    s = s.replace(old, f'"{en}"')
# Còn ký tự ngoài ASCII (ngoài dòng chú thích) = bảng thiếu câu.
left = [line.strip()[:120] for line in s.splitlines() if not line.lstrip().startswith("#") and any(ord(c) > 0x7F for c in line)]
assert not left, left
open(out, "w", encoding="utf-8").write(s)
print("đã thay", len(t), "chuỗi")
