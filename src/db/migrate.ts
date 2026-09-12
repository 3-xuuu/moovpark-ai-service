import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import postgres from "postgres";

/**
 * Migration runner tối giản: chạy drizzle/*.sql theo thứ tự tên, ghi vào `_migrations`.
 * Đã chạy = KHÔNG chạy lại, KHÔNG sửa file cũ (cùng kỷ luật Flyway bên BE).
 * Không import config.ts để có thể chạy với DATABASE_URL truyền tay (test).
 */
export const skipped: string[] = [];

export async function runMigrations(url: string): Promise<string[]> {
    skipped.length = 0;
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
        const available = new Set(
            (await sql`SELECT name FROM pg_available_extensions`).map((r) => r.name as string),
        );
        for (const f of files) {
            if (done.has(f)) continue;
            const body = await readFile(path.join(dir, f), "utf8");
            // Header `-- requires-extension: X` → server thiếu extension thì BỎ QUA (không đánh dấu
            // đã chạy) để lần sau có extension sẽ chạy. Dev không pgvector vẫn boot được.
            const req = /^--\s*requires-extension:\s*(\w+)/m.exec(body)?.[1];
            if (req && !available.has(req)) {
                skipped.push(`${f} (missing extension ${req})`);
                continue;
            }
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
            if (skipped.length) console.warn(`Skipped: ${skipped.join(", ")}`);
            process.exit(0);
        })
        .catch((e) => {
            console.error(e);
            process.exit(1);
        });
}
