import { config } from "./config.js";
import { logger } from "./logger.js";
import { runMigrations, skipped } from "./db/migrate.js";
import { buildApp } from "./app.js";
import { sql } from "./db/client.js";
import { purgeExpiredChats } from "./repo/chats.js";

/**
 * Boot: migrate → listen. Graceful shutdown (plan §11): SIGTERM → fastify.close() đóng WS
 * (code 1001) → FE tự reconnect sau 1.5s; lượt đang stream bị abort qua socket close.
 */
const applied = await runMigrations(config.databaseUrl);
if (applied.length) logger.info({ applied }, "migrations applied");
if (skipped.length) logger.warn({ skipped }, "migrations skipped — KB/RAG disabled on this server");

const app = await buildApp();
await app.listen({ port: config.port, host: "0.0.0.0" });
logger.info({ port: config.port, llm: config.llmMode, model: config.llm.chatModel }, "moovpark-ai-service up");

// TC-G-08: retention is opt-in via CHAT_RETENTION_DAYS so a deployment cannot silently
// hide history before the tenant has agreed on a policy.
if (config.chat.retentionDays > 0) {
    const sweep = async () => {
        try {
            const n = await purgeExpiredChats(config.chat.retentionDays);
            if (n > 0) logger.info({ purged: n, days: config.chat.retentionDays }, "chat retention sweep");
        } catch (e) {
            logger.warn({ err: e }, "chat retention sweep failed");
        }
    };
    void sweep();
    setInterval(() => void sweep(), 24 * 60 * 60_000).unref();
}

let closing = false;
async function shutdown(sig: string) {
    if (closing) return;
    closing = true;
    logger.info({ sig }, "shutting down");
    const timer = setTimeout(() => process.exit(1), 15_000).unref();
    try {
        await app.close();
        await sql.end({ timeout: 5 });
    } finally {
        clearTimeout(timer);
        process.exit(0);
    }
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
