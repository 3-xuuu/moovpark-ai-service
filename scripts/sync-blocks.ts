import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { STAGE_EVENTS } from "../src/blocks/events.ts";

export type LocaleBlocks = { stage: Record<string, string>; scratchjr: Record<string, string> };
export type BlocksSnapshot = {
    source_commit: string | null;
    locales: Record<string, LocaleBlocks>;
    scratchjr_opcodes: string[];
    allowed_stage_extensions: string[];
};

function sortedRecord<T>(record: Record<string, T>): Record<string, T> {
    return Object.fromEntries(Object.entries(record).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

function messageTable(messages: unknown, key: "stage" | "scratchjr", file: string): Record<string, string> {
    let node: unknown = messages;
    for (const part of ["student", "learn", key === "stage" ? "stage" : "jr", "opcode"]) {
        if (!node || typeof node !== "object" || Array.isArray(node) || !(part in node)) {
            throw new Error(`${file} is missing student.learn.${key === "stage" ? "stage" : "jr"}.opcode`);
        }
        node = (node as Record<string, unknown>)[part];
    }
    if (!node || typeof node !== "object" || Array.isArray(node)) {
        throw new Error(`${file} student.learn.${key === "stage" ? "stage" : "jr"}.opcode must be an object`);
    }
    const labels: Record<string, string> = {};
    for (const [id, label] of Object.entries(node)) {
        if (typeof label !== "string") throw new Error(`${file} opcode label ${id} must be a string`);
        labels[id] = label;
    }
    return sortedRecord(labels);
}

export function parseMessagesJson(raw: string, file: string): LocaleBlocks {
    let messages: unknown;
    try { messages = JSON.parse(raw) as unknown; }
    catch (error) { throw new Error(`${file} is not valid JSON: ${(error as Error).message}`, { cause: error }); }
    return {
        stage: messageTable(messages, "stage", file),
        scratchjr: messageTable(messages, "scratchjr", file),
    };
}

export function parseJavaConstant(source: string, name: "OPCODES" | "ALLOWED_EXTENSIONS", file: string): string[] {
    const match = new RegExp(`\\b${name}\\s*=\\s*([\\s\\S]*?);`, "u").exec(source);
    if (!match) throw new Error(`${file} is missing ${name} constant`);
    const values: string[] = [];
    for (const literal of match[1]!.matchAll(/"((?:\\.|[^"\\])*)"/gu)) {
        try { values.push(JSON.parse(`"${literal[1]}"`) as string); }
        catch { throw new Error(`${file} has an invalid string in ${name}`); }
    }
    if (!values.length) throw new Error(`${file} ${name} constant contains no string values`);
    return [...new Set(values)].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
}

export function parseJrOpcodes(source: string, file: string): string[] {
    return parseJavaConstant(source, "OPCODES", file).filter((id) => !id.startsWith("caret"));
}

export function createSnapshot(input: {
    messages: Record<string, string>;
    jrInspector: string;
    sb3Inspector: string;
    sourceCommit: string | null;
}): BlocksSnapshot {
    const locales: Record<string, LocaleBlocks> = {};
    for (const [locale, raw] of Object.entries(input.messages).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
        locales[locale] = parseMessagesJson(raw, `messages/${locale}.json`);
    }
    // Thiếu vi/en hay thiếu nhãn thì dừng, không ghi file: src/blocks/index.ts đọc cả hai và ném lỗi khi khởi động server (review 18/12).
    const jrOpcodes = parseJrOpcodes(input.jrInspector, "JrInspector.java");
    for (const locale of ["vi", "en"]) if (!locales[locale]) throw new Error(`messages/${locale}.json is missing`);
    const stageIds = new Set([...STAGE_EVENTS, ...Object.keys(locales.vi!.stage), ...Object.keys(locales.en!.stage)]);
    for (const locale of ["vi", "en"]) {
        const missing = [...[...stageIds].filter((id) => !locales[locale]!.stage[id]), ...jrOpcodes.filter((id) => !locales[locale]!.scratchjr[id])];
        if (missing.length) throw new Error(`messages/${locale}.json has no label for ${missing.join(", ")}`);
    }
    return {
        source_commit: input.sourceCommit,
        locales: sortedRecord(locales),
        scratchjr_opcodes: jrOpcodes,
        allowed_stage_extensions: parseJavaConstant(input.sb3Inspector, "ALLOWED_EXTENSIONS", "Sb3Inspector.java"),
    };
}

export function syncBlocks(appPath = "../moov-app", servicePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")): BlocksSnapshot {
    const app = path.resolve(appPath);
    const messagesDir = path.join(app, "web/messages");
    const messages = Object.fromEntries(readdirSync(messagesDir).filter((file) => file.endsWith(".json")).sort().map((file) => [path.basename(file, ".json"), readFileSync(path.join(messagesDir, file), "utf8")]));
    const java = (file: string) => readFileSync(path.join(app, "api/src/main/java/com/moovpark/moovapp/content", file), "utf8");
    let sourceCommit: string | null = null;
    try { sourceCommit = execFileSync("git", ["-C", app, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim() || null; }
    catch { /* Không có metadata git thì snapshot vẫn dùng được với commit null. */ }
    const snapshot = createSnapshot({ messages, jrInspector: java("JrInspector.java"), sb3Inspector: java("Sb3Inspector.java"), sourceCommit });
    const output = path.join(servicePath, "src/blocks/moov-app-blocks.json");
    mkdirSync(path.dirname(output), { recursive: true });
    writeFileSync(output, `${JSON.stringify(snapshot, null, 2)}\n`);
    return snapshot;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    try {
        const snapshot = syncBlocks(process.argv[2] ?? "../moov-app");
        console.log(`Wrote src/blocks/moov-app-blocks.json (${Object.keys(snapshot.locales).length} locales, ${snapshot.scratchjr_opcodes.length} ScratchJr opcodes).`);
    } catch (error) {
        console.error((error as Error).message);
        process.exitCode = 1;
    }
}
