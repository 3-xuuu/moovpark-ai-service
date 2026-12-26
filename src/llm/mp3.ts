/**
 * Ghép nhiều file mp3 của cùng một máy đọc thành một file, chèn khoảng lặng giữa các đoạn (bài nghe nhiều dòng, nhiều giọng).
 * Không giải mã/nén lại (Dockerfile không có ffmpeg): nối khung MPEG Layer III, khoảng lặng là khung toàn số 0 cùng định dạng
 * (side info rỗng = giải mã ra im lặng). Khung đầu mỗi file không mượn byte của khung trước (main_data_begin = 0) nên nối thẳng được.
 */

type Format = { version: number; sampleRate: number; samples: number; mono: boolean; header: Buffer; kbps: number };

// Bit phiên bản: 3 = MPEG-1, 2 = MPEG-2, 0 = MPEG-2.5 (1 = không dùng).
const RATES: Record<number, number[]> = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
const KBPS_V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const KBPS_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

/** Đọc đầu khung Layer III ở vị trí `i`, null nếu không phải. */
function frameAt(b: Buffer, i: number): Format | null {
    if (i + 4 > b.length || b[i] !== 0xff || (b[i + 1]! & 0xe0) !== 0xe0) return null;
    const version = (b[i + 1]! >> 3) & 3;
    const layer = (b[i + 1]! >> 1) & 3;
    const bitrate = b[i + 2]! >> 4;
    const rate = (b[i + 2]! >> 2) & 3;
    if (version === 1 || layer !== 1 || bitrate === 0 || bitrate === 15 || rate === 3) return null;
    return {
        version,
        sampleRate: RATES[version]![rate]!,
        samples: version === 3 ? 1152 : 576,
        mono: b[i + 3]! >> 6 === 3,
        header: b.subarray(i, i + 4),
        kbps: (version === 3 ? KBPS_V1 : KBPS_V2)[bitrate]!,
    };
}

const frameBytes = (f: Format, padding: number) => Math.floor(((f.version === 3 ? 144 : 72) * f.kbps * 1000) / f.sampleRate) + padding;

/** Phần khung âm thanh của một file: bỏ thẻ ID3v2 đầu, ID3v1 cuối, khung Xing/Info/VBRI (đếm khung của riêng file đó, ghép rồi thì sai). */
function audioOf(b: Buffer): { body: Buffer; format: Format } {
    let start = 0;
    if (b.length >= 10 && b.toString("latin1", 0, 3) === "ID3") {
        start = 10 + (((b[6]! & 0x7f) << 21) | ((b[7]! & 0x7f) << 14) | ((b[8]! & 0x7f) << 7) | (b[9]! & 0x7f)) + (b[5]! & 0x10 ? 10 : 0);
    }
    let end = b.length;
    if (end - start >= 128 && b.toString("latin1", end - 128, end - 125) === "TAG") end -= 128;
    const format = frameAt(b, start);
    if (!format) throw new Error("not an mp3 layer III frame");
    // Thẻ Xing/Info nằm ngay sau side info (và 2 byte CRC nếu có), VBRI ở byte 36: dò đúng chỗ, dò cả khung thì dữ liệu nén có thể trùng chữ.
    const at = start + 4 + (b[start + 1]! & 1 ? 0 : 2) + (format.version === 3 ? (format.mono ? 17 : 32) : format.mono ? 9 : 17);
    const tag = b.toString("latin1", at, at + 4);
    if (tag === "Xing" || tag === "Info" || b.toString("latin1", start + 36, start + 40) === "VBRI") start += frameBytes(format, (b[start + 2]! >> 1) & 1);
    return { body: b.subarray(start, end), format };
}

/** Khung im lặng cùng định dạng: không CRC, không đệm, phần còn lại toàn 0. */
function silentFrame(f: Format): Buffer {
    const frame = Buffer.alloc(frameBytes(f, 0));
    f.header.copy(frame);
    frame[1] = frame[1]! | 1;
    frame[2] = frame[2]! & ~2;
    return frame;
}

/**
 * Nối các file theo thứ tự, mỗi chỗ nối chèn `pauseMs` im lặng. Ném lỗi khi các file khác định dạng (tần số mẫu, phiên bản MPEG,
 * mono/stereo), vd một dòng đọc bằng máy dự phòng: trình phát dừng hay đọc sai tốc độ ở chỗ đổi định dạng.
 */
export function joinMp3(pieces: Buffer[], pauseMs: number): Buffer {
    const parts = pieces.map(audioOf);
    const f = parts[0]!.format;
    if (parts.some(({ format: g }) => g.version !== f.version || g.sampleRate !== f.sampleRate || g.mono !== f.mono)) throw new Error("mixed mp3 formats");
    const gap = Buffer.concat(Array<Buffer>(Math.round((pauseMs / 1000) * (f.sampleRate / f.samples))).fill(silentFrame(f)));
    return Buffer.concat(parts.flatMap((p, i) => (i ? [gap, p.body] : [p.body])));
}
