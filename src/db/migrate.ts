import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import postgres from "postgres";

/**
 * Migration runner tối giản: chạy drizzle/*.sql theo thứ tự tên, ghi vào `_migrations`.
 * Đã chạy = KHÔNG chạy lại, KHÔNG sửa file cũ (cùng kỷ luật Flyway bên BE).
 * Không import config.ts để có thể chạy với DATABASE_URL truyền tay (test).
 */
export async function runMigrations(url: string): Promise<string[]> {
    const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../drizzle");
    const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
    const sql = postgres(url, { max: 1, onnotice: () => {} });
    const applied: string[] = [];
    try {
        await sql`CREATE TABLE IF NOT EXISTS _migrations (
            name text PRIMARY KEY,
            applied_at timestamptz NOT NULL DEFAULT now()
        )`;
        const rows = await sql`SELECT name FROM _migrations`;
        const done = new Set(rows.map((r) => r.name as string));
        for (const f of files) {
            if (done.has(f)) continue;
            const body = await readFile(path.join(dir, f), "utf8");
            await sql.begin(async (tx) => {
                await tx.unsafe(body);
                await tx`INSERT INTO _migrations (name) VALUES (${f})`;
            });
            applied.push(f);
        }
    } finally {
        await sql.end();
    }
    return applied;
}

// Chạy trực tiếp: npm run db:migrate
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
    const { config } = await import("../config.js");
    runMigrations(config.databaseUrl)
        .then((a) => {
            console.log(a.length ? `Applied: ${a.join(", ")}` : "Up to date");
            process.exit(0);
        })
        .catch((e) => {
            console.error(e);
            process.exit(1);
        });
}
