import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TOOL_PACKS, type CourseTool } from "./tools.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../prompts/course-packs");
const cache = new Map<string, { prompt: string; version: string }>();

export function coursePrompt(subject: string, tool: CourseTool): { prompt: string; version: string } {
    if (!/^[a-z-]+$/u.test(subject)) throw new Error(`Unsupported course subject: ${subject}`);
    const key = `${subject}:${tool}`;
    const cached = cache.get(key);
    if (cached) return cached;
    const read = (file: string) => {
        const raw = readFileSync(path.join(ROOT, file), "utf8");
        const version = /prompt_version:\s*([\w.-]+)/u.exec(raw)?.[1];
        if (!version) throw new Error(`${file} is missing prompt_version`);
        return { prompt: raw.replace(/^prompt_version:\s*[\w.-]+\s*$/mu, "").trim(), version };
    };
    const common = read("common.system.md");
    const specific = read(`${subject}.system.md`);
    const toolPack = read(`${TOOL_PACKS[tool].promptPackName}.system.md`);
    const result = { prompt: `${common.prompt}\n\n${specific.prompt}\n\n${toolPack.prompt}`, version: `${common.version}+${specific.version}+${toolPack.version}` };
    cache.set(key, result);
    return result;
}
