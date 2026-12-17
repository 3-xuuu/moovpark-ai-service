import { createHash } from "node:crypto";
import { and, desc, eq, inArray } from "drizzle-orm";
import { db, sql } from "../db/client.js";
import { embCache, kbChunks, kbDocuments } from "../db/schema.js";
import { config } from "../config.js";
import { logger } from "../logger.js";
import { embed } from "../llm/gateway.js";
import { chunkText, embedText } from "./chunk.js";
import { creditsForKbIndex, embeddingCostUsd } from "../llm/credits.js";
import { recordSpend } from "../billing/gate.js";
import { monthlyKbChunks } from "../repo/chats.js";

/**
 * Ước lượng token embedding của các chunk — CHỈ để ghi giá vốn vào sổ, không dùng
 * tính tiền khách. ~3,5 ký tự/token cho hỗn hợp Việt-Anh; chưa xác minh với bảng giá
 * text-embedding-v4 (AI_ADDON_PRICING_PLAN §8.3.2 còn treo).
 */
function estimateEmbTokens(chunks: { content: string }[]): number {
    return Math.round(chunks.reduce((n, c) => n + c.content.length, 0) / 3.5);
}
import { detectKind, extractText, type Kind } from "./extract.js";

/**
 * kb — ingest + search tài liệu (plan §6). Mọi hàm scope partner_id; GLOBAL = 0.
 * Server không có pgvector (dev) → `kbAvailable()` false → upload trả 503, search trả rỗng.
 */

let available: boolean | null = null;
export async function kbAvailable(): Promise<boolean> {
    if (available !== null) return available;
    const r = await sql`SELECT to_regclass('public.kb_chunks') AS t`;
    available = r[0]?.t != null;
    if (!available) logger.warn("kb_chunks missing (no pgvector) — KB disabled");
    return available;
}

export type KbDoc = typeof kbDocuments.$inferSelect;

/** Queue ingest in-process tuần tự (plan §2: volume nhỏ, không cần Redis). */
let queue: Promise<void> = Promise.resolve();
function enqueue(job: () => Promise<void>) {
    queue = queue.then(job).catch((e) => logger.error({ err: e }, "ingest job crashed"));
}

/** Test synchronization for the in-process queue; production callers should not block uploads. */
export async function waitForIngestIdle(): Promise<void> {
    await queue;
}

/**
 * Chuỗi giống lệnh trong tài liệu (plan §16.5) — chunk khớp bị BỎ khỏi index (quarantine), đếm vào
 * kb_documents.error để admin thấy; cả tài liệu toàn lệnh → FAILED (audit 2026-09-15 RAG-3).
 */
// Hẹp hơn bản log-only cũ vì giờ chunk bị BỎ: "system:" chỉ ở đầu dòng (tránh "Operating system: …"),
// không bắt "assistant:" (tài liệu nhân sự có "Teaching assistant: …").
const INJECTION = /ignore (all )?(previous|above) instructions|^\s*system\s*:|you are now (a|an|the)\b|disregard (all|the|previous) (instructions|rules)|<<<META>>>/im;
const INJECTION_LINE = /ignore (all )?(previous|above) instructions|^\s*system\s*:|you are now (a|an|the)\b|disregard (all|the|previous) (instructions|rules)|<<<META>>>/i;
/** Bỏ mọi thẻ scaffolding/prompt trong nội dung tài liệu trước khi đưa vào prompt (tool result search_docs). */
const SCAFFOLD_TAGS = /<\/?(?:data|reminder|state)\b[^>]*>/gi;
export function sanitizeChunkText(s: string): string {
    return s.replace(SCAFFOLD_TAGS, " ").replace(/[ \t]{2,}/g, " ").trim();
}

/** Remove suspicious lines, not the complete chunk that contains one. */
export function quarantineInjectionLines(content: string): { content: string; droppedLines: number } {
    if (!INJECTION.test(content)) return { content, droppedLines: 0 };
    let droppedLines = 0;
    const safe = content
        .split("\n")
        .filter((line) => {
            if (!INJECTION_LINE.test(line)) return true;
            droppedLines++;
            return false;
        })
        .join("\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
    return { content: safe, droppedLines };
}

export async function createDocument(p: {
    partnerId: number;
    title: string;
    fileName?: string;
    mime?: string;
    bytes: Buffer;
    createdBy?: string;
    /** Re-upload cùng id → xoá chunk cũ, index lại. */
    docId?: string;
}): Promise<KbDoc> {
    const detectedKind = detectKind(p.fileName, p.mime, p.bytes);
    const kind = detectedKind === "image" ? null : detectedKind;
    if (!kind) throw new Error("unsupported file type (pdf, docx, pptx, xlsx, html, txt, md)");
    let doc: KbDoc;
    if (p.docId) {
        // Re-upload: KHÔNG xoá chunk cũ / không hạ status ở đây — bản cũ tiếp tục phục vụ search tới khi
        // index bản mới xong (swap trong transaction ở indexDocument). Bản mới lỗi → giữ bản cũ + error
        // (audit 2026-09-15 RAG-1).
        const r = await db
            .update(kbDocuments)
            .set({ title: p.title, fileName: p.fileName, mime: p.mime, size: p.bytes.length, error: null, updatedAt: new Date() })
            .where(and(eq(kbDocuments.id, p.docId), eq(kbDocuments.partnerId, p.partnerId)))
            .returning();
        if (!r[0]) throw new Error("document not found");
        doc = r[0];
    } else {
        const r = await db
            .insert(kbDocuments)
            .values({ partnerId: p.partnerId, title: p.title, fileName: p.fileName, mime: p.mime, size: p.bytes.length, createdBy: p.createdBy })
            .returning();
        doc = r[0]!;
    }
    const bytes = p.bytes;
    enqueue(() => indexDocument(doc.id, doc.partnerId, doc.title, bytes, kind));
    return doc;
}

async function indexDocument(docId: string, partnerId: number, title: string, bytes: Buffer, kind: Kind) {
    const t0 = Date.now();
    try {
        const text = await extractText(bytes, kind);
        if (text.length < 20) throw new Error("no extractable text (scanned PDF? OCR not supported yet)");
        const all = chunkText(text).map((c) => ({ ...c, content: sanitizeChunkText(c.content) })).filter((c) => c.content.length > 0);
        if (all.length === 0) throw new Error("no chunks");
        let droppedLines = 0;
        const chunks = all
            .map((c) => {
                const quarantined = quarantineInjectionLines(c.content);
                droppedLines += quarantined.droppedLines;
                return { ...c, content: quarantined.content };
            })
            .filter((c) => c.content.length > 0);
        const dropped = all.length - chunks.length;
        if (droppedLines > 0) logger.warn({ docId, droppedLines, droppedChunks: dropped, total: all.length }, "prompt-injection-like lines quarantined");
        if (chunks.length === 0) throw new Error(`document rejected: all ${all.length} chunks look like prompt injection`);
        // Trần chunk/tháng theo root (§2.1) — kiểm NGAY TRƯỚC embed, vì đó là chỗ
        // phát sinh chi phí thật. Kiểm ở tầng HTTP là không đủ: lúc đó chưa extract
        // nên chưa biết tài liệu này nặng bao nhiêu chunk.
        //
        // Global KB (partnerId 0) miễn trần: nội dung của chính ta, không phải tenant.
        const cap = config.credits.kbMaxChunksPerMonth;
        if (cap > 0 && partnerId > 0) {
            const monthStart = `${new Date().toISOString().slice(0, 7)}-01`;
            const usedChunks = await monthlyKbChunks(partnerId, monthStart);
            if (usedChunks + chunks.length > cap) {
                // Ném ra để rơi vào catch sẵn có → doc thành FAILED kèm lý do đọc
                // được ở màn KB, thay vì im lặng không index.
                throw new Error(
                    `vượt trần index KB tháng này (${usedChunks}/${cap} chunk, tài liệu này cần thêm ${chunks.length}). ` +
                    `Xoá bớt tài liệu cũ hoặc đợi sang tháng.`,
                );
            }
        }

        const { vectors, embedded } = await embedCachedCounted(chunks.map((c) => embedText(title, c)));
        await db.transaction(async (tx) => {
            await tx.delete(kbChunks).where(eq(kbChunks.docId, docId));
            // Batch 50 row/insert.
            for (let i = 0; i < chunks.length; i += 50) {
                await tx.insert(kbChunks).values(
                    chunks.slice(i, i + 50).map((c, j) => ({
                        docId,
                        partnerId,
                        seq: c.seq,
                        heading: c.heading,
                        content: c.content,
                        embedding: vectors[i + j]!,
                    })),
                );
            }
            await tx
                .update(kbDocuments)
                .set({
                    status: "INDEXED",
                    error: droppedLines > 0 ? `${droppedLines} line(s) skipped: instruction-like text (possible prompt injection)` : null,
                    chunkCount: chunks.length,
                    updatedAt: new Date(),
                })
                .where(eq(kbDocuments.id, docId));
        });
        // Tính tiền theo chunk THẬT SỰ phải embed, không theo tổng chunk (xem
        // embedCachedCounted). KB tenant đã scope theo ROOT (BE ép partnerId = root),
        // nên partnerId ở đây vừa là ví vừa là node.
        const billable = embedded;
        const credits = creditsForKbIndex(billable);
        if (credits > 0 && partnerId > 0) {
            await recordSpend({
                rootId: partnerId,
                partnerId,
                purpose: "kb_index",
                credits,
                costUsd: embeddingCostUsd(estimateEmbTokens(chunks.slice(0, billable))),
                day: new Date().toISOString().slice(0, 10),
                shape: { docId, chunks: chunks.length, embedded: billable, dropped, droppedLines },
            });
        }
        logger.info({ docId, partnerId, chunks: chunks.length, embedded: billable, credits, dropped, droppedLines, ms: Date.now() - t0 }, "kb indexed");
    } catch (e) {
        const msg = (e as Error).message.slice(0, 500);
        logger.warn({ docId, err: msg }, "kb index failed");
        // Re-index lỗi mà bản cũ còn chunk → giữ INDEXED (bản cũ vẫn phục vụ), chỉ ghi error.
        const old = await db.select({ n: kbDocuments.chunkCount, st: kbDocuments.status }).from(kbDocuments).where(eq(kbDocuments.id, docId)).limit(1);
        const keepOld = old[0]?.st === "INDEXED" && (old[0]?.n ?? 0) > 0;
        await db
            .update(kbDocuments)
            .set({ status: keepOld ? "INDEXED" : "FAILED", error: keepOld ? `re-index failed, previous version kept: ${msg}` : msg, updatedAt: new Date() })
            .where(eq(kbDocuments.id, docId));
    }
}

/**
 * Queue ingest nằm trong RAM (bytes không lưu) → restart giữa chừng = doc PENDING mãi (audit RAG-2).
 * Boot: đánh dấu FAILED kèm hướng dẫn upload lại, thay vì treo "processing" vô hạn trên UI.
 */
export async function recoverPendingOnBoot(): Promise<number> {
    if (!(await kbAvailable())) return 0;
    const r = await db
        .update(kbDocuments)
        .set({ status: "FAILED", error: "service restarted while indexing — please upload the file again", updatedAt: new Date() })
        .where(eq(kbDocuments.status, "PENDING"))
        .returning({ id: kbDocuments.id });
    if (r.length) logger.warn({ n: r.length }, "kb: PENDING documents from before restart marked FAILED");
    return r.length;
}

/**
 * Embed với cache sha256 (plan §16.4). Batch 25. Trả kèm `embedded` = số text phải gọi API
 * embedding thật (cache miss).
 *
 * WHY cần con số này: tính tiền index KB theo TỔNG chunk sẽ thu tiền cho cả phần
 * cache hit — mà cache hit tốn $0. Trung tâm sửa 1 dòng trong file chính sách rồi
 * upload lại thì gần như toàn bộ chunk trùng cũ; thu đủ giá là thu tiền cho việc
 * ta không hề làm.
 *
 * WHY trả trong kết quả, không qua biến module: bản trước dùng `lastEmbeddedCount` toàn cục với
 * giả định chỉ hàng đợi index gọi hàm này — sai, `searchDocs` của mọi lượt chat cũng gọi, song
 * song. Index tài liệu lớn đang chờ embed mà có khách chat → số bị ghi đè thành 0/1 → tính 0–1
 * credit và `shape.embedded` sai nên trần chunk/tháng không bao giờ đầy (review 2026-09-25 P1-2).
 */
export async function embedCachedCounted(texts: string[]): Promise<{ vectors: number[][]; embedded: number }> {
    const model = config.emb.model;
    const keys = texts.map((t) => createHash("sha256").update(`${model}\n${t}`).digest("hex"));
    const out: (number[] | null)[] = new Array(texts.length).fill(null);
    const hits = keys.length ? await db.select().from(embCache).where(inArray(embCache.sha256, keys)) : [];
    const byKey = new Map(hits.map((h) => [h.sha256, h.embedding]));
    const missing: number[] = [];
    keys.forEach((k, i) => {
        const v = byKey.get(k);
        if (v) out[i] = v;
        else missing.push(i);
    });
    for (let i = 0; i < missing.length; i += 25) {
        const idx = missing.slice(i, i + 25);
        const vecs = await embed(idx.map((j) => texts[j]!));
        idx.forEach((j, k) => (out[j] = vecs[k]!));
        await db
            .insert(embCache)
            .values(idx.map((j, k) => ({ sha256: keys[j]!, model, embedding: vecs[k]! })))
            .onConflictDoNothing();
    }
    return { vectors: out as number[][], embedded: missing.length };
}

/** Chỉ cần vector (search query). */
export async function embedCached(texts: string[]): Promise<number[][]> {
    return (await embedCachedCounted(texts)).vectors;
}

export async function listDocuments(partnerId: number): Promise<KbDoc[]> {
    return db.select().from(kbDocuments).where(eq(kbDocuments.partnerId, partnerId)).orderBy(desc(kbDocuments.createdAt));
}

export async function getDocument(partnerId: number, id: string): Promise<KbDoc | null> {
    const r = await db.select().from(kbDocuments).where(and(eq(kbDocuments.id, id), eq(kbDocuments.partnerId, partnerId))).limit(1);
    return r[0] ?? null;
}

export async function deleteDocument(partnerId: number, id: string): Promise<boolean> {
    return db.transaction(async (tx) => {
        const owned = await tx
            .select({ id: kbDocuments.id })
            .from(kbDocuments)
            .where(and(eq(kbDocuments.id, id), eq(kbDocuments.partnerId, partnerId)))
            .limit(1);
        if (!owned[0]) return false;
        // Explicit child cleanup also supports databases with an older FK lacking CASCADE.
        await tx.delete(kbChunks).where(eq(kbChunks.docId, id));
        const r = await tx
            .delete(kbDocuments)
            .where(and(eq(kbDocuments.id, id), eq(kbDocuments.partnerId, partnerId)))
            .returning({ id: kbDocuments.id });
        return r.length > 0;
    });
}

export interface SearchHit {
    doc_title: string;
    heading: string | null;
    text: string;
    score: number;
}

/**
 * Hybrid search (plan §6.3): cosine × 0.8 + ts_rank('simple') × 0.2, top 6,
 * scope partner_id IN (0, root), chỉ doc INDEXED. Ngưỡng score < 0.35 → loại.
 * Ứng viên = UNION(top vector, top full-text) rồi mới chấm điểm chung — trước đây chỉ lấy top vector
 * nên câu khớp chữ chính xác ("hoàn 80%") mà vector xếp thấp bị bỏ (audit 2026-09-15 RAG-4).
 */
export async function searchDocs(rootId: number, query: string, topK = 6, minScore = 0.35): Promise<SearchHit[]> {
    if (!(await kbAvailable())) return [];
    const q = query.trim().slice(0, 500);
    if (!q) return [];
    const [qv] = await embedCached([q]);
    const vec = `[${qv!.join(",")}]`;
    const n = topK * 3;
    const rows = await sql<{ doc_title: string; heading: string | null; content: string; score: number }[]>`
        WITH cand AS (
            (SELECT c.id FROM kb_chunks c JOIN kb_documents d ON d.id = c.doc_id
             WHERE c.partner_id IN (0, ${rootId}) AND d.status = 'INDEXED'
             ORDER BY c.embedding <=> ${vec}::vector LIMIT ${n})
            UNION
            (SELECT c.id FROM kb_chunks c JOIN kb_documents d ON d.id = c.doc_id
             WHERE c.partner_id IN (0, ${rootId}) AND d.status = 'INDEXED'
               AND c.tsv @@ plainto_tsquery('simple', ${q})
             ORDER BY ts_rank(c.tsv, plainto_tsquery('simple', ${q})) DESC LIMIT ${n})
        )
        SELECT d.title AS doc_title, c.heading, c.content,
               (0.8 * (1 - (c.embedding <=> ${vec}::vector))
                + 0.2 * LEAST(1, ts_rank(c.tsv, plainto_tsquery('simple', ${q})))) AS score
        FROM cand
        JOIN kb_chunks c ON c.id = cand.id
        JOIN kb_documents d ON d.id = c.doc_id`;
    return rows
        .map((r) => ({ doc_title: r.doc_title, heading: r.heading, text: r.content, score: Number(r.score) }))
        .filter((r) => r.score >= minScore)
        .sort((a, b) => b.score - a.score)
        .slice(0, topK);
}
