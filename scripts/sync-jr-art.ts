// Chép danh mục nhân vật/nền/âm thanh của "Sân khấu Bé" (ScratchJr của moov-app) để kiểm chéo bắt "bịa nhân vật/âm thanh" (T11).
// Chạy: npx tsx scripts/sync-jr-art.ts ../moov-app  → ghi src/blocks/jr-art.json. moov-app đổi bộ hình thì chạy lại.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export type JrArt = { source_commit: string | null; defaultSound: string; characters: { name: string; sounds: string[] }[]; backgrounds: string[] };

// Tên âm thanh người dùng thấy bỏ tiền tố "moov-" của file (moov-pop.wav hiện "pop" như khối mặc định của ScratchJr).
const soundName = (id: string) => id.replace(/^moov-/u, "");

export function parseManifest(raw: string, file = "manifest.json"): Omit<JrArt, "source_commit"> {
    const manifest = JSON.parse(raw) as Record<string, unknown>;
    const list = (key: string) => {
        const value = manifest[key];
        if (!Array.isArray(value) || !value.length) throw new Error(`${file} has no ${key}`);
        return value.map((entry, i) => {
            const item = entry && typeof entry === "object" ? entry as Record<string, unknown> : {};
            if (typeof item.en !== "string" || !item.en.trim()) throw new Error(`${file} ${key}[${i}] has no en name`);
            return item;
        });
    };
    if (typeof manifest.defaultSound !== "string") throw new Error(`${file} has no defaultSound`);
    return {
        defaultSound: soundName(manifest.defaultSound),
        characters: list("characters").map((item, i) => {
            // Âm thanh bỏ sót thì kiểm chéo sẽ báo nhầm âm thanh thật là "bịa": sai dạng thì dừng.
            if (!Array.isArray(item.sounds) || !item.sounds.every((sound) => typeof sound === "string")) throw new Error(`${file} characters[${i}].sounds must be a list of sound ids`);
            return { name: item.en as string, sounds: (item.sounds as string[]).map(soundName) };
        }),
        backgrounds: list("backgrounds").map((item) => item.en as string),
    };
}

function main() {
    const repo = path.resolve(process.argv[2] ?? "../moov-app");
    const file = path.join(repo, "tools/jr-build/art/manifest.json");
    let commit: string | null = null;
    try { commit = execFileSync("git", ["-C", repo, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim(); } catch { /* không phải git */ }
    const art: JrArt = { source_commit: commit, ...parseManifest(readFileSync(file, "utf8"), file) };
    const out = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/blocks/jr-art.json");
    writeFileSync(out, `${JSON.stringify(art, null, 1)}\n`);
    console.log(`Wrote ${out}: ${art.characters.length} characters, ${art.backgrounds.length} backgrounds`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
