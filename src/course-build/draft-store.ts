import { createHash, randomBytes } from "node:crypto";
import { createReadStream, type ReadStream } from "node:fs";
import { link, mkdir, open, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";

/**
 * Kho bản nháp khoá (T1) cho moov-app kéo về (BE `TRA-LOI-BE-LAN-3` 21/12): mỗi lần dựng = một `jobId`, mỗi lần sửa = một phiên bản
 * `v<n>`; `draftId` = `<jobId>:v<n>`. Ảnh / dự án mẫu lưu theo sha256, dùng chung giữa các phiên bản của cùng job.
 *
 * Trên đĩa: `<dir>/<jobId>/v<n>.json` và `<dir>/<jobId>/media/<sha256>`. Ghi file tạm, fsync rồi đổi tên → BE không bao giờ đọc phải file dở.
 * Giữ ít nhất `keepMs` kể từ lần ghi cuối của job (BE kéo lúc giáo viên bấm nhập, có thể vài ngày sau), quá hạn thì xoá nội dung job
 * nhưng để lại file `retired` ghi số phiên bản cuối: ghi lại vào job cũ đi tiếp từ số đó, một `draftId` không bao giờ trỏ hai nội dung
 * (BE nhớ `draftId` đã nhập và trả lại khoá cũ khi gặp lại).
 * Đĩa VPS ít chỗ: tổng dung lượng có trần `maxBytes`; đầy thì xoá job quá hạn trước, vẫn đầy thì báo lỗi, KHÔNG xoá bản còn hạn.
 */

export const JOB_ID = /^[A-Za-z0-9_-]{1,56}$/;
export const SHA256 = /^[0-9a-f]{64}$/;
/** Trần bản nháp = trần BE đọc (`CourseImportService.MAX_DRAFT_BYTES`), tính cả `draftId` server chèn vào. */
export const DRAFT_MAX_BYTES = 16 * 1024 * 1024;
/** Trần mỗi ảnh của moov-app (`media.max_image_bytes`, BE 22/12): ảnh to hơn thì BE kéo về bị 413 và cả lần nhập hỏng. */
const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
/** Câu BE chốt 22/12 (giáo viên đọc nguyên văn). */
const STORAGE_FULL = "Máy chủ đang đầy, dựng lại sau.";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VERSION_FILE = /^v(\d{1,6})\.json$/;
const RETIRED = "retired";
/** Số lần lấy số phiên bản kế tiếp khi bị lượt ghi khác chiếm (đủ cho vài lượt cùng lúc; vượt thì có gì đó hỏng, đừng quay mãi). */
const VERSION_TRIES = 10;
/** Bao lâu mới đếm lại dung lượng cả kho (đếm mỗi lần ghi thì tải 300 ảnh = 300 lần duyệt cả cây thư mục). */
const USAGE_TTL_MS = 30_000;

export class DraftStoreError extends Error {
    constructor(readonly status: number, readonly code: string, message: string) {
        super(message);
    }
}

export const newJobId = () => `cb_${randomBytes(10).toString("hex")}`;

type MediaRef = { sha256: string; bytes: number };

export class DraftStore {
    private usage: { bytes: number; at: number } | null = null;

    constructor(readonly dir: string, readonly maxBytes: number, readonly keepMs: number) {}

    private jobDir(jobId: string): string {
        if (!JOB_ID.test(jobId)) throw new DraftStoreError(400, "INVALID_REQUEST", "jobId gồm chữ, số, _ và -, tối đa 56 ký tự.");
        return path.join(this.dir, jobId);
    }

    /**
     * Lưu phiên bản mới của bản nháp. Server tự đặt `draftId` (đè giá trị gửi lên) để bản BE kéo về luôn khớp đường dẫn.
     * @returns sha256 của media bản nháp khai mà kho chưa có (BE chỉ lấy được bản nháp khi danh sách này rỗng)
     */
    async putDraft(jobId: string, draft: Record<string, unknown>): Promise<{ draftId: string; version: number; missingMedia: string[] }> {
        const dir = this.jobDir(jobId);
        if (typeof draft.targetCenterId !== "string" || !UUID.test(draft.targetCenterId)) {
            throw new DraftStoreError(400, "INVALID_REQUEST", "Bản nháp cần targetCenterId (UUID trung tâm nhận khoá).");
        }
        const media = mediaRefs(draft);
        if (!media) throw new DraftStoreError(400, "INVALID_REQUEST", "media[] cần sha256 (64 chữ số hex viết thường) và bytes (số nguyên dương).");
        const conflict = shaConflict(draft);
        if (conflict) throw new DraftStoreError(400, "MEDIA_SHA_CONFLICT", `Hai media cùng sha256 ${conflict} mà khác kind/locale/alt/hasText/source: dùng chung một mục.`);
        // shortcut: chưa kiểm trần 16 triệu điểm ảnh của moov-app (ảnh khối dựng ra nhỏ hơn nhiều); thêm khi ảnh lấy từ file nguồn vào bản nháp.
        const big = ((draft.media ?? []) as { id?: unknown; kind?: unknown; bytes: number }[]).find((m) => m.kind === "IMAGE" && m.bytes > IMAGE_MAX_BYTES);
        if (big) throw new DraftStoreError(400, "MEDIA_TOO_LARGE", `Ảnh ${String(big.id)} lớn hơn 5 MB (trần ảnh của moov-app): nén lại rồi tính sha256/bytes của file đã nén.`);
        // Chuỗi hoá một lần; draftId chèn vào đầu cho từng số phiên bản thử.
        const { draftId: _ignored, ...rest } = draft;
        const json = JSON.stringify(rest);
        const bodyOf = (draftId: string) => `{"draftId":${JSON.stringify(draftId)},${json.slice(1)}`;
        if (Buffer.byteLength(bodyOf(`${jobId}:v999999`)) > DRAFT_MAX_BYTES) {
            throw new DraftStoreError(413, "DRAFT_TOO_LARGE", `Bản nháp vượt ${DRAFT_MAX_BYTES} byte (trần BE đọc).`);
        }
        try {
            await this.reserve(Buffer.byteLength(json) + 64);
            await mkdir(path.join(dir, "media"), { recursive: true });
            // Hai lần gửi cùng lúc không được đè nhau: link() báo EEXIST nếu số phiên bản vừa bị lấy → lấy số kế tiếp.
            for (let attempt = 0; attempt < VERSION_TRIES; attempt++) {
                const version = (await this.lastVersion(jobId)) + 1;
                const draftId = `${jobId}:v${version}`;
                const tmp = path.join(dir, `.v${version}.${randomBytes(4).toString("hex")}.tmp`);
                try {
                    await writeSynced(tmp, bodyOf(draftId));
                    await link(tmp, path.join(dir, `v${version}.json`));
                } catch (e) {
                    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
                    continue;
                } finally {
                    await rm(tmp, { force: true });
                }
                return { draftId, version, missingMedia: await this.missing(jobId, media) };
            }
        } catch (e) {
            throw fullDisk(e);
        }
        throw new Error(`course draft ${jobId}: could not claim a version number after ${VERSION_TRIES} tries`);
    }

    /** Lưu một file media; sha256 phải khớp nội dung. Đã có đúng cỡ thì thôi (gọi lại an toàn); file hỏng (khác cỡ) thì ghi lại. */
    async putMedia(jobId: string, sha: string, bytes: Buffer): Promise<void> {
        const dir = this.jobDir(jobId);
        if (!SHA256.test(sha)) throw new DraftStoreError(400, "INVALID_REQUEST", "sha256 là 64 chữ số hex viết thường.");
        if (createHash("sha256").update(bytes).digest("hex") !== sha) throw new DraftStoreError(400, "MEDIA_SHA_MISMATCH", "sha256 không khớp nội dung file.");
        if ((await this.versions(jobId)).length === 0) throw new DraftStoreError(404, "DRAFT_NOT_FOUND", "Chưa có bản nháp nào của jobId này: gửi bản nháp trước.");
        const file = path.join(dir, "media", sha);
        if ((await sizeOf(file)) === bytes.length) return;
        try {
            await this.reserve(bytes.length);
            await atomicWrite(file, bytes);
        } catch (e) {
            throw fullDisk(e);
        }
    }

    /** Bản nháp (mới nhất khi không nêu `version`), hoặc null khi không có, đã hết hạn, hỏng, hay còn thiếu / sai cỡ media. */
    async getDraft(jobId: string, version?: number): Promise<Buffer | null> {
        if (!JOB_ID.test(jobId)) return null;
        const v = version ?? (await this.versions(jobId)).at(-1);
        if (v === undefined) return null;
        const body = await readFile(path.join(this.dir, jobId, `v${v}.json`)).catch(() => null);
        if (!body) return null;
        let draft: Record<string, unknown>;
        try {
            draft = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
        } catch {
            return null;
        }
        // shortcut: parse cả bản nháp mỗi lần GET (≤ 16 MB, bản thật ~1 MB); bản nháp to thường xuyên thì lưu kèm danh sách sha lúc PUT.
        return (await this.missing(jobId, mediaRefs(draft) ?? [])).length ? null : body;
    }

    /** Luồng đọc file media + cỡ (gửi dạng luồng: BE kéo 4 file cùng lúc, file tới 32 MB, container chỉ 400 MB). */
    async getMedia(jobId: string, sha: string): Promise<{ stream: ReadStream; size: number } | null> {
        if (!JOB_ID.test(jobId) || !SHA256.test(sha)) return null;
        const file = path.join(this.dir, jobId, "media", sha);
        const size = await sizeOf(file);
        return size === null ? null : { stream: createReadStream(file), size };
    }

    /** Xoá nội dung các job không ghi gì trong `keepMs` (để lại số phiên bản cuối). Trả số job đã xoá. */
    async sweep(now = Date.now()): Promise<number> {
        let removed = 0;
        for (const jobId of await readdir(this.dir).catch(() => [] as string[])) {
            if (!JOB_ID.test(jobId)) continue;
            const dir = path.join(this.dir, jobId);
            let names: string[];
            let newest: number;
            try {
                names = await readdir(dir);
                if (names.every((n) => n === RETIRED)) continue;
                const [inside, own] = await Promise.all([walk(dir), stat(dir)]);
                newest = Math.max(inside.newest, own.mtimeMs);
            } catch {
                // Đọc lỗi (không phải "hết rồi") thì để lần sau: đừng xoá nhầm job còn hạn chỉ vì một lần readdir/stat hỏng.
                continue;
            }
            if (now - newest <= this.keepMs) continue;
            const last = await this.lastVersion(jobId);
            await Promise.all(names.filter((n) => n !== RETIRED).map((n) => rm(path.join(dir, n), { recursive: true, force: true })));
            await atomicWrite(path.join(dir, RETIRED), String(last));
            removed++;
        }
        if (removed) this.usage = null;
        return removed;
    }

    private async versions(jobId: string): Promise<number[]> {
        const names = await readdir(path.join(this.dir, jobId)).catch((e: NodeJS.ErrnoException) => {
            if (e.code === "ENOENT") return [] as string[];
            throw e;
        });
        return names.map((n) => VERSION_FILE.exec(n)?.[1]).filter((v): v is string => !!v).map(Number).sort((a, b) => a - b);
    }

    /** Số phiên bản lớn nhất từng cấp cho job (kể cả các bản đã xoá khi hết hạn), 0 khi chưa có. */
    private async lastVersion(jobId: string): Promise<number> {
        const retired = Number(await readFile(path.join(this.dir, jobId, RETIRED), "utf8").catch(() => "0")) || 0;
        return Math.max(retired, (await this.versions(jobId)).at(-1) ?? 0);
    }

    /** sha256 mà kho chưa có đúng số byte bản nháp khai (BE kiểm `bytes` từng file, lệch là lỗi vĩnh viễn). */
    private async missing(jobId: string, media: MediaRef[]): Promise<string[]> {
        const dir = path.join(this.dir, jobId, "media");
        const out = new Set<string>();
        for (const m of media) if ((await sizeOf(path.join(dir, m.sha256))) !== m.bytes) out.add(m.sha256);
        return [...out];
    }

    /** Đủ chỗ cho `bytes` nữa không; thiếu thì xoá job quá hạn rồi xét lại. Trần mềm khi nhiều lượt ghi cùng lúc (chấp nhận). */
    private async reserve(bytes: number): Promise<void> {
        const now = Date.now();
        if (!this.usage || now - this.usage.at > USAGE_TTL_MS) this.usage = { bytes: (await walk(this.dir)).size, at: now };
        if (this.usage.bytes + bytes > this.maxBytes) {
            await this.sweep();
            this.usage = { bytes: (await walk(this.dir)).size, at: Date.now() };
            if (this.usage.bytes + bytes > this.maxBytes) {
                throw new DraftStoreError(507, "STORAGE_FULL", STORAGE_FULL);
            }
        }
        this.usage.bytes += bytes;
    }
}

/** sha256 + bytes của mọi media bản nháp khai; null khi có mục sai dạng. */
function mediaRefs(draft: Record<string, unknown>): MediaRef[] | null {
    if (draft.media != null && !Array.isArray(draft.media)) return null;
    const media = Array.isArray(draft.media) ? (draft.media as { sha256?: unknown; bytes?: unknown }[]) : [];
    const refs = media.map((m) => ({ sha256: m?.sha256, bytes: m?.bytes }));
    return refs.every((r): r is MediaRef => typeof r.sha256 === "string" && SHA256.test(r.sha256) && Number.isInteger(r.bytes) && (r.bytes as number) > 0) ? refs : null;
}

/** sha256 đầu tiên xuất hiện ở hai media khác mô tả (luật `MEDIA_SHA_CONFLICT` của BE: một sha256 = một dòng media mỗi trung tâm). */
function shaConflict(draft: Record<string, unknown>): string | null {
    const seen = new Map<string, string>();
    for (const m of (Array.isArray(draft.media) ? draft.media : []) as Record<string, unknown>[]) {
        const sha = m.sha256 as string;
        const look = JSON.stringify([m.kind, m.locale ?? null, m.alt ?? null, m.hasText ?? null, m.source ?? null]);
        if (seen.has(sha) && seen.get(sha) !== look) return sha;
        seen.set(sha, look);
    }
    return null;
}

/** Ghi file mới rồi fsync: máy sập ngay sau đổi tên cũng không để lại file rỗng / cụt mang tên thật. */
async function writeSynced(file: string, data: string | Buffer): Promise<void> {
    const fh = await open(file, "wx");
    try {
        await fh.writeFile(data);
        await fh.sync();
    } finally {
        await fh.close();
    }
}

/** Đĩa VPS dùng chung, `maxBytes` chỉ là trần mềm: đĩa đầy thật (mkdir, ghi, link, rename) cũng báo đúng câu đã chốt với BE. */
function fullDisk(e: unknown): unknown {
    const code = (e as NodeJS.ErrnoException).code;
    return code === "ENOSPC" || code === "EDQUOT" ? new DraftStoreError(507, "STORAGE_FULL", STORAGE_FULL) : e;
}

async function atomicWrite(file: string, data: string | Buffer): Promise<void> {
    const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
    try {
        await writeSynced(tmp, data);
        await rename(tmp, file);
    } catch (e) {
        await rm(tmp, { force: true });
        throw e;
    }
}

const sizeOf = (file: string) => stat(file).then((s) => (s.isFile() ? s.size : null), () => null);

/** Tổng byte và mốc ghi mới nhất (ms) của mọi file và thư mục con dưới `dir`. Lỗi đọc (trừ "không còn") ném ra. */
async function walk(dir: string): Promise<{ size: number; newest: number }> {
    let size = 0;
    let newest = 0;
    const gone = (e: NodeJS.ErrnoException) => {
        if (e.code === "ENOENT") return null;
        throw e;
    };
    for (const e of (await readdir(dir, { withFileTypes: true }).catch(gone)) ?? []) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
            // Mốc của chính thư mục cũng tính: job vừa tạo (chưa có file) không bị coi là quá hạn rồi bị xoá giữa lúc đang ghi.
            const [sub, s] = await Promise.all([walk(p), stat(p).catch(gone)]);
            size += sub.size;
            newest = Math.max(newest, sub.newest, s?.mtimeMs ?? 0);
        } else {
            const s = await stat(p).catch(gone);
            if (s) {
                size += s.size;
                newest = Math.max(newest, s.mtimeMs);
            }
        }
    }
    return { size, newest };
}
