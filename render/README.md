# block-render: dựng ảnh khối Scratch 3 theo ngôn ngữ (T8)

Container riêng: mở Sân khấu Khối thật (bản moov-app ghim trong `stage.lock.json`), dựng kịch bản khối bằng chính khối của phần mềm, trả PNG.
Nhãn khối lấy từ bản dịch có sẵn của TurboWarp theo `locale`. Chữ do người dùng gõ (lời nói, tên biến, tin nhắn, tên nhân vật…) nằm trong `strings`.
**Chưa nối vào prod** (docker-compose/CI): BE duyệt số đo RAM/CPU trước.

## API (chỉ mạng nội bộ)

`POST /render` `{frame, strings, locale: "vi" | "en"}` → `image/png`

- `frame` = `{layout?: "h"|"v"|"grid2", scale?: 0.5–2, sprites?, costumes?, backdrops?, stacks: [{caption?, blocks: [...]}]}`; khối như DSL của BE
  (`anh/HUONG-DAN-DSL.md`: `{op, a: [giá trị theo thứ tự ô], sub: [[...]]}`, `var`, `param`, `define`, `call`), khác ở hai điểm:
  - menu có sẵn ghi **mã nội bộ** (`_mouse_`, `space`, `all`, `ghost`…), không ghi nhãn tiếng Việt;
  - chữ hiển thị viết `$t(khoá)`, chữ thật ở `strings[khoá]`. Tên nhân vật/trang phục/phông nền/tin nhắn cũng là `$t(…)`; nhân vật, trang phục, phông nền khai trong `sprites`/`costumes`/`backdrops`.
  - Số, màu, ô trống `___` ghi thẳng.
  - Khối có `"blank": true`: nhãn in trên khối (vd dấu `>` của `operator_gt`) hiện `___`, dùng cho ảnh câu hỏi che đáp án (BE 21/12, ảnh 3/12.13). Khối biến, tham số, khối tự tạo không che được (422).
- Lỗi: 400 sai dạng, 422 `FRAME_INVALID` (opcode lạ, giá trị menu không có, thiếu chữ cho `$t(…)`), 503 `BUSY` (hàng đợi > 40), 504 `RENDER_TIMEOUT` (> 30 s).
- `GET /healthz` → `{ok, browser, waiting}`.

Nghe ở `HOST` (mặc định 127.0.0.1; image đặt 0.0.0.0 để `-p` của docker tới được). Chạy tuần tự một ảnh một lúc. Mỗi lúc chỉ mở một trang (một ngôn ngữ). Rảnh `RENDER_IDLE_MS` (mặc định 120 s) thì đóng trình duyệt.

## Đổi DSL cũ của BE

`blocks.js` có `MB.canonical(frame)` (chạy trên trang `?lang=vi`): đổi DSL tiếng Việt cũ → dạng trên + `strings.vi`. Đã đổi đủ 239 frame `anh/dsl-1..4`.

## Build, chạy, tự kiểm

```sh
docker build -t moov-block-render render
docker run --rm --memory 1g --cpus 1 --read-only --tmpfs /tmp:size=256m -p 127.0.0.1:8091:8091 moov-block-render
node render/check.mjs http://127.0.0.1:8091 [thư mục frame] [strings.vi.json] [strings.en.json] [thư mục ghi PNG]
```

## Số đo (21/12, container `--memory 1g --cpus 1`, 239 frame × vi + en)

| | |
|---|---|
| Ảnh dựng được | vi 239/239, en 239/239 |
| Ảnh vi so với PNG của BE | 237/239 giống (khác < 1,5% điểm ảnh); 2 ảnh lệch: một ảnh BE sửa tay khác DSL, một ảnh BE bị cắt mất khối cuối (bản này nới cửa sổ nên đủ) |
| Thời gian | ~0,65 s/ảnh; mở trình duyệt lần đầu ~10 s |
| RAM | đỉnh 596 MiB, lúc bận ~540 MiB, rảnh (trình duyệt đã đóng) ~90 MiB |
| CPU | 1 nhân, lúc bận ~40–100% |
| Image | node:22-bookworm-slim + chromium + font Liberation/Noto |

## Ảnh kết quả trên sân khấu (khoá mẫu Scratch 3, 22/12)

Ảnh kết quả của BE (`anh/png-kq/`) không chụp từ sân khấu mà vẽ bằng SVG (`anh/gen_kq.py` → `anh/ket-qua/*.svg` → `anh/svg2png.mjs`).
Bản tiếng Anh: thay đúng các câu chữ trong `gen_kq.py` theo bảng `kq-strings.en.json` (câu vi → en, lấy theo bảng T8 BE đã soát), hình giữ nguyên, bong bóng tự giãn theo câu.

```sh
python3 -I render/kq-en.py <anh/gen_kq.py> <kq-strings.en.json> <thư mục tạm>/gen_kq_en.py
(cd <thư mục ra> && python3 -I <thư mục tạm>/gen_kq_en.py)          # ghi ket-qua/*.svg
docker run --rm --network none --read-only --tmpfs /tmp -v <thư mục ra>:/kq -v $PWD/render:/tools:ro moov-block-render \
  node /tools/svg2png.mjs /kq/ket-qua /kq/png
```

Chạy `gen_kq.py` gốc ra 45/45 SVG giống hệt bản BE; PNG vi dựng lại lệch PNG của BE ≤ 0,46% điểm ảnh (nét chữ). 22/45 ảnh có chữ đổi theo ngôn ngữ (chép vào `<ảnh dựng>/en/kq/`);
ảnh không có thẻ `<text>` để `locale: null` trong bản nháp.
