import { describe, expect, it } from "vitest";
import { joinMp3 } from "../src/llm/mp3.js";

/** Ghép mp3 cho bài nghe nhiều dòng (src/llm/mp3.ts). */
describe("joinMp3", () => {
    // Google Chirp 3 HD: MPEG-2 Layer III 32 kbps 24 kHz mono, khung 96 byte, 24 ms.
    const google = (n: number, fill = 7) => Buffer.concat(Array.from({ length: n }, () => Buffer.concat([Buffer.from([0xff, 0xf3, 0x44, 0xc4]), Buffer.alloc(92, fill)])));
    // Máy đọc dự phòng / mock: MPEG-1 Layer III 128 kbps 44,1 kHz, khung 417 byte.
    const mpeg1 = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x64]), Buffer.alloc(413, 1)]);

    it("nối theo thứ tự, chèn khung im lặng cùng định dạng (700 ms = 29 khung 24 ms)", () => {
        const a = google(3, 1);
        const b = google(2, 2);
        const out = joinMp3([a, b], 700);
        expect(out.length).toBe(a.length + 29 * 96 + b.length);
        expect(out.subarray(0, a.length)).toEqual(a);
        const gap = out.subarray(a.length, a.length + 96);
        expect([...gap.subarray(0, 4)]).toEqual([0xff, 0xf3, 0x44, 0xc4]);
        expect(gap.subarray(4).every((x) => x === 0)).toBe(true);
        expect(out.subarray(out.length - b.length)).toEqual(b);
        expect(joinMp3([a, b, a], 0)).toEqual(Buffer.concat([a, b, a]));
    });

    it("khung im lặng bỏ CRC và bit đệm của khung đầu", () => {
        // Bit bảo vệ 0 (có CRC) + bit đệm 1: khung im lặng phải là 0xF3 / 0x44 và 96 byte.
        const withCrc = Buffer.concat([Buffer.from([0xff, 0xf2, 0x46, 0xc4]), Buffer.alloc(93, 3)]);
        const out = joinMp3([withCrc, withCrc], 24);
        expect(out.length).toBe(97 * 2 + 96);
        expect([...out.subarray(97, 101)]).toEqual([0xff, 0xf3, 0x44, 0xc4]);
    });

    it("bỏ thẻ ID3v2 đầu, ID3v1 cuối và khung Xing/Info của từng file", () => {
        const id3 = Buffer.concat([Buffer.from("ID3\x04\x00\x00\x00\x00\x00\x05", "latin1"), Buffer.alloc(5)]);
        const tag = Buffer.concat([Buffer.from("TAG", "latin1"), Buffer.alloc(125)]);
        // Khung Info của MPEG-2 mono: chữ "Info" sau 4 byte đầu khung + 9 byte side info.
        const info = Buffer.alloc(96);
        Buffer.from([0xff, 0xf3, 0x44, 0xc4]).copy(info);
        info.write("Info", 13, "latin1");
        const body = google(2, 5);
        const out = joinMp3([Buffer.concat([id3, info, body, tag]), body], 0);
        expect(out).toEqual(Buffer.concat([body, body]));
        // Chữ "Info" lọt vào chỗ khác trong dữ liệu nén thì không phải khung Xing: giữ nguyên.
        const stray = google(1, 5);
        stray.write("Info", 40, "latin1");
        expect(joinMp3([stray, body], 0)).toEqual(Buffer.concat([stray, body]));
    });

    it("khác định dạng (một dòng đọc bằng máy dự phòng) hoặc không phải mp3 → ném lỗi", () => {
        expect(() => joinMp3([google(2), mpeg1], 700)).toThrow(/mixed/);
        expect(() => joinMp3([google(2), Buffer.from("not audio")], 700)).toThrow(/layer III/);
        // Cùng MPEG-2 24 kHz nhưng stereo: cũng không ghép.
        expect(() => joinMp3([google(2), Buffer.concat([Buffer.from([0xff, 0xf3, 0x44, 0x04]), Buffer.alloc(92)])], 0)).toThrow(/mixed/);
        // MPEG-1 44,1 kHz: 700 ms = 27 khung 1152 mẫu, mỗi khung 417 byte.
        expect(joinMp3([mpeg1, mpeg1], 700).length).toBe(417 * 2 + 27 * 417);
    });
});
