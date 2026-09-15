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
 *  Quốc tế: +xxxxxxxx… (8–14 số)
 */
const PHONE_RE =
    /(?<![\w@.])(?:\+\d{1,3}[\s.-]?\d(?:[\s.-]?\d){7,13}|(?:84|0)[\s.-]?[3-9](?:[\s.-]?\d){8}|0[689](?:[\s.-]?\d){8}|08(?:[\s.-]?\d){8,11}|[689](?:[\s.-]?\d){7})(?![\w@])/g;

/** Số tiền / năm / tuổi — KHÔNG mask dù regex phone bắt trúng. */
function looksLikeNonPhone(match: string, text: string, idx: number): boolean {
    const digits = match.replace(/\D/g, "");
    const after = text.slice(idx + match.length, idx + match.length + 12).toLowerCase();
    const before = text.slice(Math.max(0, idx - 4), idx).toLowerCase();
    if (/^\s*(k|tr|triệu|trieu|đ|d|vnd|\$|usd|sgd|baht|฿|rp)\b/.test(after)) return true;
    if (/^\s*(tuổi|tuoi|yo|years?)\b/.test(after)) return true;
    if (/(\$|₫|rp|฿)\s*$/.test(before)) return true;
    // Chuỗi toàn 20xx lặp (năm) hoặc số có dấu phân cách nghìn đều đặn kiểu 1.000.000
    if (/^(19|20)\d{2}$/.test(digits)) return true;
    if (/^\d{1,3}([.,]\d{3})+$/.test(match)) return true;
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
export function maskPii(text: string, existing: PiiMap = new Map()): MaskResult {
    const added: PiiMap = new Map();
    const all: PiiMap = new Map(existing);
    const counters = { PHONE: 0, EMAIL: 0 };
    for (const [ref] of all) {
        const m = /^<(PHONE|EMAIL)_(\d+)>$/.exec(ref);
        if (m) {
            const k = m[1] as "PHONE" | "EMAIL";
            counters[k] = Math.max(counters[k], Number(m[2]));
        }
    }
    const refFor = (kind: "PHONE" | "EMAIL", value: string): string => {
        const norm = kind === "PHONE" ? value.replace(/\D/g, "") : value.toLowerCase();
        for (const [ref, v] of all) {
            const vn = ref.startsWith("<PHONE") ? v.replace(/\D/g, "") : v.toLowerCase();
            if (ref.startsWith(`<${kind}`) && vn === norm) return ref;
        }
        counters[kind] += 1;
        const ref = `<${kind}_${counters[kind]}>`;
        all.set(ref, value);
        added.set(ref, value);
        return ref;
    };

    let out = text.replace(EMAIL_RE, (m) => refFor("EMAIL", m));
    out = out.replace(PHONE_RE, (m, ...rest) => {
        const idx = rest[rest.length - 2] as number;
        const src = rest[rest.length - 1] as string;
        if (looksLikeNonPhone(m, src, idx)) return m;
        return refFor("PHONE", m.trim());
    });
    return { masked: out, added };
}

/** Thay ref → giá trị thật (chiều ra cho client). NAME/CHILD = tên PH/con đã đăng nhập (parent-block.ts). */
export function demaskPii(text: string, map: PiiMap): string {
    if (map.size === 0) return text;
    return text.replace(/<(?:PHONE|EMAIL|NAME|CHILD)_\d+>/g, (ref) => map.get(ref) ?? ref);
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
