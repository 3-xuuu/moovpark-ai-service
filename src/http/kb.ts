import type { FastifyInstance, FastifyRequest } from "fastify";
import { requireServiceKey } from "./auth.js";
import * as kb from "../kb/index.js";
import { config } from "../config.js";
import { monthlyKbChunks } from "../repo/chats.js";

/**
 * KB admin (BE gọi, gate service-key — plan §8 B6/B8). partnerId do BE ép (root; 0 = GLOBAL).
 *
 *   POST   /api/kb/documents            multipart: partnerId, title?, createdBy?, file  (hoặc JSON {partnerId,title,fileUrl})
 *   GET    /api/kb/documents?partnerId=
 *   GET    /api/kb/documents/:id?partnerId=
 *   DELETE /api/kb/documents/:id?partnerId=
 *   POST   /api/kb/documents/:id/reindex  multipart file mới (re-upload cùng id)
 *   POST   /api/kb/search  {partnerId, query}   (debug/sandbox)
 */

const MAX_FILE = 20 * 1024 * 1024;

type Q = { partnerId?: string };
type P = { id: string };

function pid(v: unknown): number | null {
    const n = Number(v);
    return Number.isInteger(n) && n >= 0 ? n : null;
}

async function readUpload(req: FastifyRequest) {
    // Multipart → fields + file bytes; JSON → fileUrl fetch.
    if (req.isMultipart()) {
        const fields: Record<string, string> = {};
        let file: { name: string; mime: string; bytes: Buffer } | null = null;
        for await (const part of req.parts({ limits: { fileSize: MAX_FILE, files: 1 } })) {
            if (part.type === "file") {
                file = { name: part.filename, mime: part.mimetype, bytes: await part.toBuffer() };
            } else {
                fields[part.fieldname] = String(part.value);
            }
        }
        return { fields, file };
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const fields: Record<string, string> = {};
    for (const [k, v] of Object.entries(body)) if (typeof v === "string" || typeof v === "number") fields[k] = String(v);
    let file: { name: string; mime: string; bytes: Buffer } | null = null;
    if (typeof body.fileUrl === "string") {
        const res = await fetch(body.fileUrl, { signal: AbortSignal.timeout(20_000) });
        if (!res.ok) throw new Error(`fetch fileUrl ${res.status}`);
        const bytes = Buffer.from(await res.arrayBuffer());
        if (bytes.length > MAX_FILE) throw new Error("file too large");
        const name = fields.fileName ?? decodeURIComponent(new URL(body.fileUrl).pathname.split("/").pop() ?? "file");
        file = { name, mime: res.headers.get("content-type") ?? "", bytes };
    }
    return { fields, file };
}

export function registerKbRoutes(app: FastifyInstance) {
    app.addHook("onRequest", async (req, reply) => {
        if (req.url.startsWith("/api/kb/") && !requireServiceKey(req, reply)) return reply;
    });

    app.post("/api/kb/documents", async (req, reply) => {
        if (!(await kb.kbAvailable())) return reply.code(503).send({ error: "knowledge base unavailable on this server (no pgvector)" });
        let up;
        try {
            up = await readUpload(req);
        } catch (e) {
            return reply.code(400).send({ error: (e as Error).message });
        }
        const partnerId = pid(up.fields.partnerId);
        if (partnerId === null || !up.file) return reply.code(400).send({ error: "partnerId and file required" });

        // Chặn sớm khi ví CHUNK đã cạn (§2.1). Không thay thế được kiểm ở indexDocument
        // — ở đây chưa extract nên chưa biết tài liệu này nặng bao nhiêu chunk, chỉ
        // biết được là "đã hết sạch rồi". Có nó thì khách nhận 402 ngay lúc bấm upload
        // thay vì chờ index xong mới thấy dòng FAILED trong danh sách.
        const cap = config.credits.kbMaxChunksPerMonth;
        if (cap > 0 && partnerId > 0) {
            const monthStart = `${new Date().toISOString().slice(0, 7)}-01`;
            const usedChunks = await monthlyKbChunks(partnerId, monthStart);
            if (usedChunks >= cap) {
                return reply.code(402).send({
                    error: "kb_chunk_cap_reached",
                    used: usedChunks,
                    cap,
                });
            }
        }

        try {
            const doc = await kb.createDocument({
                partnerId,
                title: (up.fields.title || up.file.name).slice(0, 200),
                fileName: up.file.name,
                mime: up.file.mime,
                bytes: up.file.bytes,
                createdBy: up.fields.createdBy,
            });
            return reply.code(202).send(doc);
        } catch (e) {
            return reply.code(400).send({ error: (e as Error).message });
        }
    });

    app.get<{ Querystring: Q }>("/api/kb/documents", async (req, reply) => {
        const partnerId = pid(req.query.partnerId);
        if (partnerId === null) return reply.code(400).send({ error: "partnerId required" });
        if (!(await kb.kbAvailable())) return [];
        return kb.listDocuments(partnerId);
    });

    app.get<{ Querystring: Q; Params: P }>("/api/kb/documents/:id", async (req, reply) => {
        const partnerId = pid(req.query.partnerId);
        if (partnerId === null) return reply.code(400).send({ error: "partnerId required" });
        if (!(await kb.kbAvailable())) return reply.code(404).send({ error: "not found" });
        const d = await kb.getDocument(partnerId, req.params.id);
        return d ?? reply.code(404).send({ error: "not found" });
    });

    app.delete<{ Querystring: Q; Params: P }>("/api/kb/documents/:id", async (req, reply) => {
        const partnerId = pid(req.query.partnerId);
        if (partnerId === null) return reply.code(400).send({ error: "partnerId required" });
        if (!(await kb.kbAvailable())) return reply.code(404).send({ error: "not found" });
        const ok = await kb.deleteDocument(partnerId, req.params.id);
        return ok ? { deleted: true } : reply.code(404).send({ error: "not found" });
    });

    app.post<{ Params: P }>("/api/kb/documents/:id/reindex", async (req, reply) => {
        if (!(await kb.kbAvailable())) return reply.code(503).send({ error: "knowledge base unavailable" });
        let up;
        try {
            up = await readUpload(req);
        } catch (e) {
            return reply.code(400).send({ error: (e as Error).message });
        }
        const partnerId = pid(up.fields.partnerId);
        if (partnerId === null || !up.file) return reply.code(400).send({ error: "partnerId and file required" });
        try {
            const doc = await kb.createDocument({
                partnerId,
                docId: req.params.id,
                title: (up.fields.title || up.file.name).slice(0, 200),
                fileName: up.file.name,
                mime: up.file.mime,
                bytes: up.file.bytes,
            });
            return reply.code(202).send(doc);
        } catch (e) {
            return reply.code(400).send({ error: (e as Error).message });
        }
    });

    app.post<{ Body: { partnerId?: number; query?: string } }>("/api/kb/search", async (req, reply) => {
        const partnerId = pid(req.body?.partnerId);
        if (partnerId === null || !req.body?.query) return reply.code(400).send({ error: "partnerId and query required" });
        return kb.searchDocs(partnerId, req.body.query);
    });
}
