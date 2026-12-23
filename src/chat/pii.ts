import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { config } from "../config.js";
import { logger } from "../logger.js";

/**
 * PII guard (plan §5.4) — LLM KHÔNG BAO GIỜ thấy SĐT/email thật.
 *
 *   user text ──mask──► "SĐT em là <PHONE_1>" ──► LLM
 *   model nhắc "<PHONE_1>" ──de-mask──► client thấy số thật; DB lưu bản mask.
 *
 * Không mask: năm (20xx), số tiền (kèm k/triệu/đ/$/,/.), tuổi ("5 tuổi").
 */

export type PiiMap = Map<string, string>; // ref → giá trị thật

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

/**
 * SĐT — 1 regex gộp, cho phép khoảng trắng/chấm/gạch giữa cụm số.
 *  VN: (+84|84|0)[3-9]xxxxxxxx (10 số nội địa)  · SG: [689]xxxxxxx (8 số)
 *  TH: 0[689]xxxxxxxx (10 số)                  · ID: 08xxxxxxxx… (10–13 số)
 *  MY: 01x-xxx xxxx / 01x-xxxx xxxx (10–11 số) · Quốc tế: +xxxxxxxx… (8–14 số)
 *  Mã quốc gia trong ngoặc: (+84) 912…, (84) 912…, +84 (0) 912…
 * Trước 2026-09-25 thiếu nhánh MY + dạng ngoặc → số thật tới LLM, không có ref nên create_lead
 * không bao giờ chạy với tenant Malaysia (review P0-8).
 */
const PHONE_RE =
    /(?<![\w@.])(?:\(\+?\d{1,3}\)[\s.-]?(?:\(0\)[\s.-]?)?\d(?:[\s.-]?\d){7,12}|\+\d{1,3}[\s.-]?(?:\(0\)[\s.-]?)?\d(?:[\s.-]?\d){7,13}|(?:84|0)[\s.-]?[3-9](?:[\s.-]?\d){8}|01\d(?:[\s.-]?\d){7,8}|0[689](?:[\s.-]?\d){8}|08(?:[\s.-]?\d){8,11}|[689](?:[\s.-]?\d){7})(?![\w@])/g;

/**
 * Địa chỉ (TC-G-03, P0 privacy): trước đây chỉ SĐT/email/tên bị che nên địa chỉ nhà đầy đủ tới LLM và nằm
 * trong lịch sử chat. Chỉ che dạng có DẤU HIỆU RÕ (số nhà + từ khoá đường/phố/street/jalan + tên viết hoa),
 * không che "đường dài", "12 bạn một lớp". Giới hạn đã biết: tên đường gõ toàn chữ thường không bị bắt.
 * Cờ `maskAddresses` bật riêng cho luồng chat; các luồng evaluation giữ hành vi cũ.
 */
const ADDR_NAME = String.raw`(?:\d+(?:\/\d+)?|\p{Lu}\p{L}*(?:\s+\p{Lu}\p{L}*){0,3})`;
const ADDR_TAIL = String.raw`(?:\s*,\s*(?:[Pp]hường|[Pp]\.|[Xx]ã|[Qq]uận|[Qq]\.|[Hh]uyện|[Tt]hị xã|[Tt]hành phố|TP\.?|[Tt]ỉnh|Ward|District)\s+${ADDR_NAME})*`;
const ADDRESS_RE = new RegExp(
    [
        // VN: (số) 12(/3A) (,) đường|phố|ngõ|ngách|hẻm|kiệt <Tên>
        String.raw`(?<![\p{L}\p{N}])(?:[Ss]ố\s+)?\d{1,4}[A-Za-z]?(?:\/\d{1,4}[A-Za-z]?)*\s*,?\s*(?:[Đđ]ường|[Pp]hố|[Nn]gõ|[Nn]gách|[Hh]ẻm|[Kk]iệt)\s+${ADDR_NAME}${ADDR_TAIL}`,
        // EN/SG/MY: 123 Nguyen Trai Street|Road|Avenue|Lane|Boulevard
        String.raw`(?<![\p{L}\p{N}])\d{1,4}[A-Za-z]?\s+(?:\p{Lu}\p{L}*\s+){1,4}(?:Street|St|Road|Rd|Avenue|Ave|Lane|Ln|Boulevard|Blvd)\b\.?${ADDR_TAIL}`,
        // MY: (No.) 12, Jalan|Jln|Lorong|Persiaran <Name>
        String.raw`(?<![\p{L}\p{N}])(?:No\.?\s*)?\d{1,4}[A-Za-z]?,?\s+(?:Jalan|Jln\.?|Lorong|Persiaran)\s+\p{Lu}\p{L}*(?:\s+\p{Lu}\p{L}*){0,3}${ADDR_TAIL}`,
    ].join("|"),
    "gu",
);

/** Số đứng ngay sau "mã …/ID/code/#" là mã định danh (mã học sinh, mã đơn), không phải SĐT. */
const ID_BEFORE = /(?:^|[^\p{L}])(?:mã(?:\s+\p{L}+){0,2}|id|code|order|#)\s*[:#.]?\s*$/iu;
/** Dạng SĐT VN đầy đủ — chấm phân cách kiểu "84.912.345.678" vẫn là SĐT, không phải số tiền. */
export const VN_PHONE_DIGITS = /^(?:84|0)[3-9]\d{8}$/;

/**
 * Số tiền / năm / tuổi — KHÔNG mask dù regex phone bắt trúng.
 * Ranh giới từ dùng `(?![\p{L}\p{N}])` + flag `u` thay cho `\b`: `\b` chỉ biết ASCII nên "đ" trước "ồng"
 * (đồng) không phải ranh giới → "80000000 đồng" từng bị mask thành <PHONE_1> rồi server tự tạo lead
 * với SĐT "80000000" (review 2026-09-16).
 */
const MONEY_AFTER = /^\s*(k|tr|triệu|trieu|đồng|dong|đ|d|vnd|vnđ|ngàn|ngan|nghìn|nghin|\$|usd|sgd|baht|฿|rp|rupiah|rm|ringgit)(?![\p{L}\p{N}])/iu;
const AGE_AFTER = /^\s*(tuổi|tuoi|yo|years?)(?![\p{L}\p{N}])/iu;
function looksLikeNonPhone(match: string, text: string, idx: number): boolean {
    const digits = match.replace(/\D/g, "");
    const after = text.slice(idx + match.length, idx + match.length + 12);
    const before = text.slice(Math.max(0, idx - 4), idx).toLowerCase();
    if (MONEY_AFTER.test(after)) return true;
    if (AGE_AFTER.test(after)) return true;
    if (/(\$|₫|rp|฿)\s*$/.test(before)) return true;
    // Chỉ với số ngắn kiểu SG 8 chữ số (mã học sinh/đơn hay trùng dạng này). Số dài đúng dạng SĐT
    // vẫn mask dù có chữ "ID" phía trước ("Zalo ID: 0912…" thường CHÍNH LÀ SĐT) — lọt PII tệ hơn mask thừa.
    if (digits.length <= 8 && ID_BEFORE.test(text.slice(Math.max(0, idx - 24), idx))) return true;
    // Chuỗi toàn 20xx lặp (năm) hoặc số có dấu phân cách nghìn đều đặn kiểu 1.000.000
    if (/^(19|20)\d{2}$/.test(digits)) return true;
    if (/^\d{1,3}([.,]\d{3})+$/.test(match) && !VN_PHONE_DIGITS.test(digits)) return true;
    // Số tròn kết thúc ≥5 số 0 (80000000 = 80 triệu) là tiền, không phải SĐT — pattern SG 8 số
    // `[689]\d{7}` bắt trúng số tiền VN viết liền không đơn vị.
    if (/0{5}$/.test(digits)) return true;
    return false;
}

export interface MaskResult {
    masked: string;
    /** Chỉ các ref MỚI phát hiện trong lượt này (cần lưu vault). */
    added: PiiMap;
}

/**
 * Mask PII trong `text`. `existing` = map ref→value đã có của chat (để tái dùng cùng ref
 * cho cùng số, không đẻ <PHONE_2> khi khách nhắc lại). Không mutate `existing`.
 */
export function maskPii(text: string, existing: PiiMap = new Map(), opts: { maskAddresses?: boolean; keepPhone?: (match: string) => boolean } = {}): MaskResult {
    const added: PiiMap = new Map();
    const all: PiiMap = new Map(existing);
    const counters = { PHONE: 0, EMAIL: 0, ADDRESS: 0 };
    for (const [ref] of all) {
        const m = /^<(PHONE|EMAIL|ADDRESS)_(\d+)>$/.exec(ref);
        if (m) {
            const k = m[1] as "PHONE" | "EMAIL" | "ADDRESS";
            counters[k] = Math.max(counters[k], Number(m[2]));
        }
    }
    const refFor = (kind: "PHONE" | "EMAIL" | "ADDRESS", value: string): string => {
        const norm = kind === "PHONE" ? value.replace(/\D/g, "") : value.toLowerCase().replace(/\s+/g, " ");
        for (const [ref, v] of all) {
            const vn = ref.startsWith("<PHONE") ? v.replace(/\D/g, "") : v.toLowerCase().replace(/\s+/g, " ");
            if (ref.startsWith(`<${kind}`) && vn === norm) return ref;
        }
        counters[kind] += 1;
        const ref = `<${kind}_${counters[kind]}>`;
        all.set(ref, value);
        added.set(ref, value);
        return ref;
    };

    let out = text.replace(EMAIL_RE, (m) => refFor("EMAIL", m));
    // Địa chỉ che TRƯỚC SĐT: số nhà "12/3" hay "45" không được phone regex xé ra.
    if (opts.maskAddresses) out = out.replace(ADDRESS_RE, (m) => refFor("ADDRESS", m.trim()));
    let masked = "";
    let from = 0;
    PHONE_RE.lastIndex = 0;
    for (let m = PHONE_RE.exec(out); m; m = PHONE_RE.exec(out)) {
        if (looksLikeNonPhone(m[0], out, m.index)) continue;
        if (opts.keepPhone?.(m[0])) {
            // Chỗ khớp được giữ có thể nuốt đầu một SĐT ("điểm 9.5 091 234 5678") → dò lại từ nhóm số kế tiếp bên trong nó.
            const gap = m[0].search(/[\s.-]/);
            if (gap > 0) PHONE_RE.lastIndex = m.index + gap + 1;
            continue;
        }
        masked += out.slice(from, m.index) + refFor("PHONE", m[0].trim());
        from = m.index + m[0].length;
    }
    return { masked: masked + out.slice(from), added };
}

/**
 * Thay ref → giá trị thật (chiều ra cho client). NAME/CHILD = tên PH/con đã đăng nhập (parent-block.ts).
 * Ref KHÔNG có trong vault = model tự bịa (eval 2026-09-16: tự "mask" số trung tâm thành <PHONE_1> rồi
 * viết "gọi <PHONE_1>") → xoá, không để khách thấy `<PHONE_1>` thô.
 */
export function demaskPii(text: string, map: PiiMap): string {
    return text.replace(/ ?<(?:PHONE|EMAIL|ADDRESS|NAME|CHILD)_\d+>/g, (m) => {
        const ref = m.trimStart();
        const v = map.get(ref);
        return v !== undefined ? m.replace(ref, v) : "";
    });
}

/**
 * De-mask cho ghi chú tự do lưu vào CRM (tóm tắt, sở thích, khu vực của lead): chỉ giải mã TÊN (NAME/CHILD).
 * SĐT/email đã nằm ở trường riêng của lead (parentPhone/parentEmail) nên trong văn bản chỉ để "[phone]"/"[email]" —
 * nếu giải mã đầy đủ, `<PHONE_1>` model viết vào ghi chú thành số thật trong text tự do, ai xem lead cũng đọc được
 * và nó lọt vào log/xuất dữ liệu (TC-G-03). Ref không có trong vault bị xoá, giống demaskPii.
 */
export function demaskPiiNoContact(text: string, map: PiiMap): string {
    return text.replace(/ ?<(PHONE|EMAIL|ADDRESS|NAME|CHILD)_\d+>/g, (m, kind: string) => {
        if (kind === "PHONE") return m.startsWith(" ") ? " [phone]" : "[phone]";
        if (kind === "EMAIL") return m.startsWith(" ") ? " [email]" : "[email]";
        if (kind === "ADDRESS") return m.startsWith(" ") ? " [address]" : "[address]";
        const ref = m.trimStart();
        const v = map.get(ref);
        return v !== undefined ? m.replace(ref, v) : "";
    });
}

/**
 * Chiều LƯU câu trả lời assistant (ngược với demaskPii): giá trị thật ĐÃ CÓ trong vault → ref.
 *
 * WHY không dùng lại maskPii (regex) như trước (review 2026-09-25 P0-3):
 *  - Số KHÔNG có trong vault (hotline trung tâm lấy từ tenant block) bị cấp ref mới nhưng ref đó không
 *    được lưu vault → lượt sau khách gõ SĐT cũng nhận đúng số ref đó → lịch sử hiện SĐT khách ở chỗ
 *    hotline, model thấy 2 số khác nhau cùng 1 ref. Số công khai của trung tâm giờ giữ nguyên.
 *  - Tên PH/con (NAME/CHILD) không phải phone/email nên regex bỏ qua → lưu tên thật, lượt sau gửi lại
 *    cho LLM qua history (trái plan §5.4).
 * Model chỉ nhìn thấy ref nên mọi giá trị thật trong câu trả lời đều đến từ de-mask = khớp nguyên văn.
 */
export function remaskKnown(text: string, map: PiiMap): string {
    const entries = [...map].filter(([, v]) => v.trim().length >= 2).sort((a, b) => b[1].length - a[1].length);
    let out = text;
    for (const [ref, value] of entries) {
        const esc = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}_])${esc}(?![\\p{L}\\p{N}_])`, "gu"), ref);
    }
    return out;
}

// ── Vault AES-256-GCM ────────────────────────────────────────────────────────

let keyCache: Buffer | null = null;
function key(): Buffer {
    if (keyCache) return keyCache;
    if (config.piiKey) {
        const b = Buffer.from(config.piiKey, "hex");
        if (b.length !== 32) throw new Error("AI_PII_KEY must be 32 bytes hex");
        keyCache = b;
    } else {
        // Dev không set key → key derive cố định + cảnh báo. Prod BẮT BUỘC set.
        logger.warn("AI_PII_KEY not set — using insecure dev key");
        keyCache = createHash("sha256").update("moovpark-ai-dev-pii-key").digest();
    }
    return keyCache;
}

export function encryptPii(value: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", key(), iv);
    const data = Buffer.concat([c.update(value, "utf8"), c.final()]);
    return `${iv.toString("base64")}.${c.getAuthTag().toString("base64")}.${data.toString("base64")}`;
}

export function decryptPii(cipher: string): string {
    const [iv, tag, data] = cipher.split(".");
    if (!iv || !tag || !data) throw new Error("bad cipher");
    const d = createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "base64"));
    d.setAuthTag(Buffer.from(tag, "base64"));
    return Buffer.concat([d.update(Buffer.from(data, "base64")), d.final()]).toString("utf8");
}
