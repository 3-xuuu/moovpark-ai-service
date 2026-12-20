import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { STAGE_EVENTS } from "../src/blocks/events.ts";

export type LocaleBlocks = { stage: Record<string, string>; scratchjr: Record<string, string> };
export type AppLocale = { type: Record<string, string>; blk: Record<string, string> };
export type AppSnapshot = {
    types: string[];
    containers: string[];
    sprites: string[];
    hidden: string[];
    sensors: string[];
    events: Record<string, string[]>;
    methods: Record<string, Record<string, number>>;
    block_types: string[];
    locales: Record<string, AppLocale>;
};
export type BlocksSnapshot = {
    source_commit: string | null;
    locales: Record<string, LocaleBlocks>;
    scratchjr_opcodes: string[];
    allowed_stage_extensions: string[];
    app: AppSnapshot;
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

function appMessageTable(messages: unknown, part: "type" | "blk", file: string): Record<string, string> {
    let node: unknown = messages;
    for (const key of ["student", "learn", "appBuilder", part]) {
        if (!node || typeof node !== "object" || Array.isArray(node) || !(key in node)) {
            throw new Error(`${file} is missing student.learn.appBuilder.${part}`);
        }
        node = (node as Record<string, unknown>)[key];
    }
    if (!node || typeof node !== "object" || Array.isArray(node)) throw new Error(`${file} student.learn.appBuilder.${part} must be an object`);
    const labels: Record<string, string> = {};
    for (const [id, label] of Object.entries(node)) {
        if (typeof label !== "string" || !label.trim()) throw new Error(`${file} appBuilder.${part} label ${id} must be non-empty text`);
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

export function parseAppMessagesJson(raw: string, file: string): AppLocale {
    let messages: unknown;
    try { messages = JSON.parse(raw) as unknown; }
    catch (error) { throw new Error(`${file} is not valid JSON: ${(error as Error).message}`, { cause: error }); }
    return { type: appMessageTable(messages, "type", file), blk: appMessageTable(messages, "blk", file) };
}

function constantCallBody(source: string, name: string, call: "Set.of" | "Map.ofEntries", file: string): string {
    const match = new RegExp(`\\b${name}\\s*=\\s*${call.replace(".", "\\.")}\\s*\\(`, "u").exec(source);
    if (!match) throw new Error(`${file} is missing ${name} constant (${call})`);
    const start = match.index + match[0].length;
    let depth = 1;
    let quoted = false;
    let escaped = false;
    for (let i = start; i < source.length; i++) {
        const char = source[i]!;
        if (quoted) {
            if (escaped) escaped = false;
            else if (char === "\\") escaped = true;
            else if (char === '"') quoted = false;
        } else if (char === '"') quoted = true;
        else if (char === "(") depth++;
        else if (char === ")" && --depth === 0) return source.slice(start, i);
    }
    throw new Error(`${file} has an unterminated ${name} constant`);
}

function splitArguments(source: string): string[] {
    const out: string[] = [];
    let start = 0;
    let depth = 0;
    let quoted = false;
    let escaped = false;
    for (let i = 0; i < source.length; i++) {
        const char = source[i]!;
        if (quoted) {
            if (escaped) escaped = false;
            else if (char === "\\") escaped = true;
            else if (char === '"') quoted = false;
        } else if (char === '"') quoted = true;
        else if (char === "(" || char === "{" || char === "[") depth++;
        else if (char === ")" || char === "}" || char === "]") depth--;
        else if (char === "," && depth === 0) { out.push(source.slice(start, i).trim()); start = i + 1; }
    }
    const tail = source.slice(start).trim();
    if (tail) out.push(tail);
    return out;
}

function javaStringValues(source: string): string[] {
    const values: string[] = [];
    for (const literal of source.matchAll(/"((?:\\.|[^"\\])*)"/gu)) {
        try { values.push(JSON.parse(`"${literal[1]}"`) as string); }
        catch { throw new Error("invalid Java string literal"); }
    }
    return values;
}

export function parseJavaSetConstant(source: string, name: string, file: string): string[] {
    const body = constantCallBody(source, name, "Set.of", file);
    const values = javaStringValues(body);
    if (!values.length) throw new Error(`${file} ${name} constant contains no string values`);
    return [...new Set(values)].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
}

function mapEntries(source: string, name: string, file: string): string[][] {
    const body = constantCallBody(source, name, "Map.ofEntries", file);
    const entries: string[][] = [];
    for (let at = 0; at < body.length;) {
        const match = /Map\.entry\s*\(/gu;
        match.lastIndex = at;
        const found = match.exec(body);
        if (!found) break;
        const start = match.lastIndex;
        let depth = 1;
        let quoted = false;
        let escaped = false;
        let end = -1;
        for (let i = start; i < body.length; i++) {
            const char = body[i]!;
            if (quoted) {
                if (escaped) escaped = false;
                else if (char === "\\") escaped = true;
                else if (char === '"') quoted = false;
            } else if (char === '"') quoted = true;
            else if (char === "(") depth++;
            else if (char === ")" && --depth === 0) { end = i; break; }
        }
        if (end < 0) throw new Error(`${file} has an unterminated Map.entry in ${name}`);
        entries.push(splitArguments(body.slice(start, end)));
        at = end + 1;
    }
    if (!entries.length) throw new Error(`${file} ${name} constant contains no Map.entry values`);
    return entries;
}

export function parseJavaSetMap(source: string, name: string, file: string): Record<string, string[]> {
    const result: Record<string, string[]> = {};
    for (const [key, value] of mapEntries(source, name, file)) {
        const id = javaStringValues(key)[0];
        const values = javaStringValues(value);
        if (!id || !/Set\.of\s*\(/u.test(value) || !values.length) throw new Error(`${file} has an invalid ${name} entry`);
        result[id] = [...new Set(values)].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
    }
    return sortedRecord(result);
}

export function parseJavaIntMap(source: string, name: string, file: string): Record<string, Record<string, number>> {
    const result: Record<string, Record<string, number>> = {};
    for (const [key, value] of mapEntries(source, name, file)) {
        const id = javaStringValues(key)[0];
        const map = /Map\.of\s*\((.*)\)\s*$/su.exec(value);
        if (!id || !map) throw new Error(`${file} has an invalid ${name} entry`);
        const args = splitArguments(map[1]!);
        if (!args.length || args.length % 2) throw new Error(`${file} has an invalid ${name} map for ${id}`);
        const entries: Record<string, number> = {};
        for (let i = 0; i < args.length; i += 2) {
            const method = javaStringValues(args[i]!)[0];
            const arity = Number(args[i + 1]);
            if (!method || !Number.isInteger(arity) || arity < 0) throw new Error(`${file} has an invalid ${name} method for ${id}`);
            entries[method] = arity;
        }
        result[id] = sortedRecord(entries);
    }
    return sortedRecord(result);
}

export function parseAppBlockTypes(source: string, file: string): string[] {
    const found = [...source.matchAll(/\b(?:define|block)\s*\(\s*(['"])(ws_[A-Za-z0-9_]+)\1/gu)].map((match) => match[2]!);
    if (!found.length) throw new Error(`${file} has no define('ws_…') or block('ws_…') types`);
    return [...new Set(found)].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
}

/** Bỏ chú thích Java (dòng và khối) ngoài chuỗi: ")" hay "Screen" trong chú thích làm lệch danh sách (review 18/12). */
export function stripJavaComments(source: string): string {
    let out = "";
    for (let i = 0; i < source.length; i++) {
        const char = source[i]!;
        if (char === '"') {
            let j = i + 1;
            while (j < source.length && source[j] !== '"') j += source[j] === "\\" ? 2 : 1;
            out += source.slice(i, j + 1);
            i = j;
        } else if (char === "/" && source[i + 1] === "/") {
            while (i < source.length && source[i] !== "\n") i++;
            out += "\n";
        } else if (char === "/" && source[i + 1] === "*") {
            const end = source.indexOf("*/", i + 2);
            if (end < 0) throw new Error("unterminated /* comment */");
            out += " ";
            i = end + 1;
        } else out += char;
    }
    return out;
}

// Mảnh chữ src/blocks/app.ts ghép thành nhãn khối App.
const APP_BLK_KEYS = ["if", "then", "repeat", "times", "while", "do", "and", "not", "random", "randomTo", "join", "textLength", "listCreate", "listAdd", "listTo", "listGet", "listOf", "listLength", "declare", "declareTo", "set", "to", "dbGet", "dbFallback", "dbIn", "openScreen", "closeScreen", "procDef", "procParams", "procCall"];

export function parseAppCatalogue(javaSource: string, blocks: string, messages: Record<string, string>): AppSnapshot {
    const java = stripJavaComments(javaSource);
    const locales: Record<string, AppLocale> = {};
    for (const locale of ["en", "vi"]) {
        const raw = messages[locale];
        if (!raw) throw new Error(`messages/${locale}.json is missing`);
        locales[locale] = parseAppMessagesJson(raw, `messages/${locale}.json`);
    }
    const types = parseJavaSetConstant(java, "TYPES", "AppProjects.java");
    for (const locale of ["vi", "en"]) {
        const missing = types.filter((type) => !locales[locale]!.type[type]);
        if (missing.length) throw new Error(`messages/${locale}.json appBuilder.type has no label for ${missing.join(", ")}`);
        const blk = APP_BLK_KEYS.filter((key) => !locales[locale]!.blk[key]);
        if (blk.length) throw new Error(`messages/${locale}.json appBuilder.blk has no ${blk.join(", ")}`);
    }
    const snapshot: AppSnapshot = {
        types,
        containers: parseJavaSetConstant(java, "CONTAINERS", "AppProjects.java"),
        sprites: parseJavaSetConstant(java, "SPRITES", "AppProjects.java"),
        hidden: parseJavaSetConstant(java, "HIDDEN", "AppProjects.java"),
        sensors: parseJavaSetConstant(java, "SENSORS", "AppProjects.java"),
        events: parseJavaSetMap(java, "EVENTS", "AppProjects.java"),
        methods: parseJavaIntMap(java, "METHODS", "AppProjects.java"),
        block_types: parseAppBlockTypes(blocks, "blocks.ts"),
        locales: sortedRecord(locales),
    };
    for (const name of ["containers", "sprites", "hidden", "sensors"] as const) {
        const stray = snapshot[name].filter((type) => !types.includes(type));
        if (stray.length) throw new Error(`AppProjects.java ${name.toUpperCase()} has types not in TYPES: ${stray.join(", ")}`);
    }
    for (const name of ["events", "methods"] as const) {
        const stray = Object.keys(snapshot[name]).filter((type) => type !== "Screen" && !types.includes(type));
        if (stray.length) throw new Error(`AppProjects.java ${name.toUpperCase()} has types not in TYPES: ${stray.join(", ")}`);
    }
    return snapshot;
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
    appProjects: string;
    appBlocks: string;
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
        app: parseAppCatalogue(input.appProjects, input.appBlocks, input.messages),
    };
}

function findSourceFile(root: string, basename: string): string {
    const matches: string[] = [];
    const visit = (dir: string) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            if (entry.isDirectory()) {
                if (![".git", "node_modules", "build", "dist", ".next", ".turbo", ".cache", "coverage"].includes(entry.name)) visit(path.join(dir, entry.name));
            } else if (entry.isFile() && entry.name === basename) matches.push(path.join(dir, entry.name));
        }
    };
    visit(root);
    if (matches.length !== 1) throw new Error(`${root} must contain exactly one ${basename} (found ${matches.length})`);
    return matches[0]!;
}

export function syncBlocks(appPath = "../moov-app", servicePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")): BlocksSnapshot {
    const app = path.resolve(appPath);
    const messagesDir = path.join(app, "web/messages");
    const messages = Object.fromEntries(readdirSync(messagesDir).filter((file) => file.endsWith(".json")).sort().map((file) => [path.basename(file, ".json"), readFileSync(path.join(messagesDir, file), "utf8")]));
    const java = (file: string) => readFileSync(path.join(app, "api/src/main/java/com/moovpark/moovapp/content", file), "utf8");
    const appProjectsPath = findSourceFile(path.join(app, "api"), "AppProjects.java");
    const appBlocksPath = findSourceFile(path.join(app, "web"), "blocks.ts");
    let sourceCommit: string | null = null;
    try { sourceCommit = execFileSync("git", ["-C", app, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim() || null; }
    catch { /* Không có metadata git thì snapshot vẫn dùng được với commit null. */ }
    const snapshot = createSnapshot({
        messages, jrInspector: java("JrInspector.java"), sb3Inspector: java("Sb3Inspector.java"),
        appProjects: readFileSync(appProjectsPath, "utf8"), appBlocks: readFileSync(appBlocksPath, "utf8"), sourceCommit,
    });
    const output = path.join(servicePath, "src/blocks/moov-app-blocks.json");
    mkdirSync(path.dirname(output), { recursive: true });
    writeFileSync(output, `${JSON.stringify(snapshot, null, 2)}\n`);
    return snapshot;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    try {
        const snapshot = syncBlocks(process.argv[2] ?? "../moov-app");
        console.log(`Wrote src/blocks/moov-app-blocks.json (${Object.keys(snapshot.locales).length} locales, ${snapshot.scratchjr_opcodes.length} ScratchJr opcodes, ${snapshot.app.types.length} App component types).`);
    } catch (error) {
        console.error((error as Error).message);
        process.exitCode = 1;
    }
}
