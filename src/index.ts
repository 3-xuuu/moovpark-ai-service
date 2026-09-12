import { config } from "./config.js";
import { logger } from "./logger.js";
import { runMigrations, skipped } from "./db/migrate.js";
import { buildApp } from "./app.js";
import { sql } from "./db/client.js";

/**
 * Boot: migrate → listen. Graceful shutdown (plan §11): SIGTERM → fastify.close() đóng WS
 * (code 1001) → FE tự reconnect sau 1.5s; lượt đang stream bị abort qua socket close.
 */
const applied = await runMigrations(config.databaseUrl);
if (applied.length) logger.info({ applied }, "migrations applied");
if (skipped.length) logger.warn({ skipped }, "migrations skipped — KB/RAG disabled on this server");

const app = await buildApp();
await app.listen({ port: config.port, host: "0.0.0.0" });
logger.info({ port: config.port, llm: config.llmMode, model: config.dashscope.chatModel }, "moovpark-ai-service up");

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
