/**
 * Vitest setup — ép env TRƯỚC khi src/config.ts được import:
 *  - LLM_MODE=mock (không tốn tiền, không cần key)
 *  - DATABASE_URL → DB `<tên>-test` (tự tạo nếu chưa có), migrate sạch mỗi run.
 */
import "dotenv/config";
import postgres from "postgres";
import { beforeEach } from "vitest";
import { runMigrations } from "../src/db/migrate.js";
import { clearRecentActivities } from "../src/evaluation/recent-activities.js";

process.env.LLM_MODE = "mock";
// CODE_TEXT chạy lời giải mẫu ngay trong tiến trình test (Pyodide/QuickJS), không cần container code-runner.
process.env.CODE_RUNNER_URL = "inline";
process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? "warn";
process.env.NODE_ENV = "test";
process.env.WS_MSG_PER_MIN_PER_IP = "10000"; // contract test bắn từ 1 IP loopback
process.env.WS_MSG_PER_DAY_PER_IP_TENANT = process.env.WS_MSG_PER_DAY_PER_IP_TENANT ?? "10000";

const base = process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/moovpark-ai";
const u = new URL(base);
const dbName = u.pathname.slice(1).replace(/-test$/, "") + "-test";
u.pathname = `/${dbName}`;
process.env.DATABASE_URL = u.toString();

const admin = new URL(base);
admin.pathname = "/postgres";
const sql = postgres(admin.toString(), { max: 1, onnotice: () => {} });
const exists = await sql`SELECT 1 FROM pg_database WHERE datname = ${dbName}`;
if (exists.length === 0) await sql.unsafe(`CREATE DATABASE "${dbName}"`);
await sql.end();

const t = postgres(process.env.DATABASE_URL, { max: 1, onnotice: () => {} });
await t.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
await t.end();
await runMigrations(process.env.DATABASE_URL);

// Bài vừa sinh được nhớ theo đề (chống lặp câu): mỗi test bắt đầu sạch, không bị bài của test trước làm lại.
beforeEach(() => clearRecentActivities());
