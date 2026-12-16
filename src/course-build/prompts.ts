import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../prompts/course-packs");
const cache = new Map<string, { prompt: string; version: string }>();

export function coursePrompt(subject: string): { prompt: string; version: string } {
    if (!/^[a-z-]+$/u.test(subject)) throw new Error(`Unsupported course subject: ${subject}`);
    const cached = cache.get(subject);
    if (cached) return cached;
    const read = (file: string) => {
        const raw = readFileSync(path.join(ROOT, file), "utf8");
        const version = /prompt_version:\s*([\w.-]+)/u.exec(raw)?.[1];
        if (!version) throw new Error(`${file} is missing prompt_version`);
        return { prompt: raw.replace(/^prompt_version:\s*[\w.-]+\s*$/mu, "").trim(), version };
    };
    const common = read("common.system.md");
    const specific = read(`${subject}.system.md`);
    const result = { prompt: `${common.prompt}\n\n${specific.prompt}`, version: `${common.version}+${specific.version}` };
    cache.set(subject, result);
    return result;
}
