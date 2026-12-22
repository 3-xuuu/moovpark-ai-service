import Fastify, { type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import multipart from "@fastify/multipart";
import { config } from "./config.js";
import { sql } from "./db/client.js";
import { registerChatWs } from "./ws/chat-ws.js";
import { registerConversationRoutes } from "./http/conversation.js";
import { registerKbRoutes } from "./http/kb.js";
import { recoverPendingOnBoot } from "./kb/index.js";
import { registerSettingsRoutes } from "./http/settings.js";
import { registerEvaluationRoutes } from "./http/evaluation.js";
import { registerMigrationRoutes } from "./http/migration.js";
import { registerMoovAppRoutes } from "./http/moov-app.js";
import { registerContentTranslateRoutes } from "./http/content-translate.js";
import { registerUsageRoutes } from "./http/usage.js";
import { registerSandboxTokenRoutes } from "./http/sandbox-token.js";
import { registerCreditLedgerRoutes } from "./http/credit-ledger.js";
import { registerCourseDraftRoutes } from "./http/course-drafts.js";

/** buildApp tách khỏi listen → contract test khởi động server thật trên port ngẫu nhiên. */
export async function buildApp(): Promise<FastifyInstance> {
    // logger: false → request log Fastify tắt (ồn); log nghiệp vụ dùng pino riêng (logger.ts).
    const app = Fastify({ logger: false, trustProxy: true });

    const origins = config.corsOrigins === "*" ? true : config.corsOrigins.split(",").map((s) => s.trim());
    await app.register(cors, { origin: origins });
    await app.register(websocket, { options: { maxPayload: 64 * 1024 } });
    await app.register(multipart, { limits: { fileSize: 30 * 1024 * 1024, files: 1 } });

    // Spring RestClient (HttpURLConnection) gắn "Content-Type: application/x-www-form-urlencoded" vào MỌI request
    // DELETE dù không có body → Fastify trả 415 và BE không xoá được tài liệu KB (TC-G-06). Chấp nhận kiểu này CHỈ khi
    // body rỗng; form thật có nội dung vẫn bị từ chối 415 như trước.
    app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_req, body, done) => {
        if (body === "") return done(null, undefined);
        done(Object.assign(new Error("Unsupported Media Type"), { statusCode: 415 }));
    });

    app.get("/healthz", async (_req, reply) => {
        try {
            await sql`SELECT 1`;
            return { ok: true, llm: config.llmMode, provider: config.llm.provider, model: config.llm.chatModel, version: process.env.GIT_SHA ?? "dev" };
        } catch (e) {
            return reply.code(503).send({ ok: false, error: (e as Error).message });
        }
    });

    registerChatWs(app);
    registerConversationRoutes(app);
    registerSandboxTokenRoutes(app);
    registerKbRoutes(app);
    // Doc PENDING từ trước restart (queue RAM) → FAILED + nhắc upload lại (kb/index.ts).
    app.addHook("onReady", async () => {
        try {
            await recoverPendingOnBoot();
        } catch (e) {
            app.log.warn({ err: e }, "kb recover on boot failed");
        }
    });
    registerSettingsRoutes(app);
    registerEvaluationRoutes(app);
    registerMigrationRoutes(app);
    registerMoovAppRoutes(app);
    registerContentTranslateRoutes(app);
    registerUsageRoutes(app);
    registerCreditLedgerRoutes(app);
    registerCourseDraftRoutes(app);
    return app;
}
