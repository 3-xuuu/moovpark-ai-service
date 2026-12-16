-- Đọc to Moov App: số ký tự đã gửi Google Cloud TTS mỗi tháng (tháng theo giờ Thái Bình Dương, như kỳ tính tiền Google),
-- để không vượt trần GOOGLE_TTS_MONTHLY_CHARS. Chạm trần thì đọc bằng Alibaba tới tháng sau.
CREATE TABLE IF NOT EXISTS tts_google_monthly (
    month text PRIMARY KEY,
    chars bigint NOT NULL DEFAULT 0
);
