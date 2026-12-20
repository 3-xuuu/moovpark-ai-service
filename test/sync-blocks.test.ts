import { describe, expect, it } from "vitest";
import { createSnapshot, parseAppBlockTypes, parseAppCatalogue, parseAppMessagesJson, parseJavaConstant, parseJavaIntMap, parseJavaSetConstant, parseJavaSetMap, parseJrOpcodes, parseMessagesJson } from "../scripts/sync-blocks.ts";
import { STAGE_EVENTS } from "../src/blocks/events.js";

const appJava = `
static Set<String> TYPES = Set.of("Button", "Notifier", // "Screen" không tính (bước 1)
    "Canvas", /* ) */ "Ball", "ShakeSensor");
static Set<String> CONTAINERS = Set.of("Canvas");
static Set<String> SPRITES = Set.of("Ball");
static Set<String> HIDDEN = Set.of("Notifier");
static Set<String> SENSORS = Set.of("ShakeSensor");
static Map<String, Set<String>> EVENTS = Map.ofEntries(
    Map.entry("Button", Set.of("Click", "LongClick")),
    Map.entry("Screen", Set.of("Initialize")));
static Map<String, Map<String, Integer>> METHODS = Map.ofEntries(
    Map.entry("Notifier", Map.of("ShowAlert", 1, "ShowChooseDialog", 3)));
`;
const BLK_KEYS = ["if", "then", "repeat", "times", "while", "do", "and", "not", "random", "randomTo", "join", "textLength", "listCreate", "listAdd", "listTo", "listGet", "listOf", "listLength", "declare", "declareTo", "set", "to", "dbGet", "dbFallback", "dbIn", "openScreen", "closeScreen", "procDef", "procParams", "procCall"];
const appBlocks = `define('ws_event', function () {}); define("ws_if", function () {}); block('ws_if');`;
const appMessages = (locale: "vi" | "en") => JSON.stringify({ student: { learn: { appBuilder: {
    type: { Button: locale === "vi" ? "Nút" : "Button", Notifier: locale === "vi" ? "Hộp thông báo" : "Notifier", Canvas: locale === "vi" ? "Khung vẽ" : "Canvas", Ball: "Ball", ShakeSensor: "ShakeSensor" },
    blk: { ...Object.fromEntries(BLK_KEYS.map((key) => [key, `${locale}-${key}`])), when: locale === "vi" ? "Khi" : "When", if: locale === "vi" ? "Nếu" : "If" },
} } } });

describe("moov-app block sync parsers", () => {
    it("reads Stage and ScratchJr labels from the locale message paths", () => {
        const parsed = parseMessagesJson(JSON.stringify({ student: { learn: {
            stage: { opcode: { zed: "Stage Z", alpha: "Stage A" } },
            jr: { opcode: { forward: "move right" } },
        } } }), "en.json");
        expect(parsed).toEqual({ stage: { alpha: "Stage A", zed: "Stage Z" }, scratchjr: { forward: "move right" } });
    });

    it("reads Java string constants and drops internal caret opcodes", () => {
        expect(parseJrOpcodes('class Jr { static Set<String> OPCODES = Set.of("onflag", "caretAdd", "forward"); }', "JrInspector.java"))
            .toEqual(["forward", "onflag"]);
        expect(parseJavaConstant('static List<String> ALLOWED_EXTENSIONS = List.of("pen", "music");', "ALLOWED_EXTENSIONS", "Sb3Inspector.java"))
            .toEqual(["music", "pen"]);
    });

    it("reports a missing Java constant clearly", () => {
        expect(() => parseJavaConstant("class Inspector {}", "ALLOWED_EXTENSIONS", "Sb3Inspector.java"))
            .toThrow("Sb3Inspector.java is missing ALLOWED_EXTENSIONS constant");
    });

    it("parses multiline App sets, nested map entries, Blockly ids and appBuilder locale fragments", () => {
        expect(parseAppCatalogue(appJava, appBlocks, { vi: appMessages("vi"), en: appMessages("en") }).types).toEqual(["Ball", "Button", "Canvas", "Notifier", "ShakeSensor"]);
        expect(parseJavaSetMap(appJava, "EVENTS", "AppProjects.java")).toEqual({ Button: ["Click", "LongClick"], Screen: ["Initialize"] });
        expect(parseJavaIntMap(appJava, "METHODS", "AppProjects.java")).toEqual({ Notifier: { ShowAlert: 1, ShowChooseDialog: 3 } });
        expect(parseAppBlockTypes(appBlocks, "blocks.ts")).toEqual(["ws_event", "ws_if"]);
        expect(parseAppMessagesJson(appMessages("vi"), "vi.json").type.Notifier).toBe("Hộp thông báo");
        const app = parseAppCatalogue(appJava, appBlocks, { vi: appMessages("vi"), en: appMessages("en") });
        expect(app.sensors).toEqual(["ShakeSensor"]);
    });

    it("fails clearly when a required App constant, locale, or component label is missing", () => {
        expect(() => parseJavaSetConstant("class App {}", "TYPES", "AppProjects.java")).toThrow("AppProjects.java is missing TYPES constant");
        expect(() => parseAppCatalogue(appJava, appBlocks, { vi: appMessages("vi") })).toThrow("messages/en.json is missing");
        const withoutType = JSON.stringify({ student: { learn: { appBuilder: { type: { Button: "Button" }, blk: { if: "If" } } } } });
        expect(() => parseAppCatalogue(appJava, appBlocks, { vi: withoutType, en: appMessages("en") })).toThrow(/appBuilder.type has no label for .*Notifier/);
        const withoutBlk = JSON.stringify({ student: { learn: { appBuilder: { type: JSON.parse(appMessages("vi")).student.learn.appBuilder.type, blk: { if: "Nếu" } } } } });
        expect(() => parseAppCatalogue(appJava, appBlocks, { vi: withoutBlk, en: appMessages("en") })).toThrow(/appBuilder.blk has no then/);
        expect(() => parseAppCatalogue(appJava.replace('Set.of("Ball")', 'Set.of("Ghost")'), appBlocks, { vi: appMessages("vi"), en: appMessages("en") })).toThrow(/SPRITES has types not in TYPES: Ghost/);
        expect(() => parseAppCatalogue(appJava.replace('Map.entry("Notifier"', 'Map.entry("Phantom"'), appBlocks, { vi: appMessages("vi"), en: appMessages("en") })).toThrow(/METHODS has types not in TYPES: Phantom/);
    });

    it("không ghi snapshot thiếu ngôn ngữ hay thiếu nhãn (server đọc cả vi lẫn en khi khởi động)", () => {
        const msg = (stage: Record<string, string>, jr: Record<string, string>) => JSON.stringify({ student: { learn: { stage: { opcode: stage }, jr: { opcode: jr } } } });
        const java = { jrInspector: 'Set<String> OPCODES = Set.of("onflag");', sb3Inspector: 'List<String> ALLOWED_EXTENSIONS = List.of("pen");', appProjects: appJava, appBlocks, sourceCommit: null };
        const en = msg({ looks_say: "Say …" }, { onflag: "When the green flag is tapped" });
        const appLocale = (locale: "vi" | "en") => appMessages(locale);
        expect(() => createSnapshot({ messages: { en }, ...java })).toThrow("messages/vi.json is missing");
        expect(() => createSnapshot({ messages: { en, vi: msg({}, { onflag: "Khi bấm cờ xanh" }) }, ...java })).toThrow(/messages\/vi.json has no label for .*looks_say/);
        // Thiếu nhãn khối mũ (server bắt buộc) thì cũng dừng.
        expect(() => createSnapshot({ messages: { en, vi: msg({ looks_say: "Nói …" }, { onflag: "Khi bấm cờ xanh" }) }, ...java })).toThrow(/no label for event_whenflagclicked/);
        const validMessages = Object.fromEntries((["vi", "en"] as const).map((locale) => [locale, JSON.stringify({ student: { learn: {
            stage: { opcode: Object.fromEntries([...STAGE_EVENTS.map((id) => [id, `${locale} ${id}`]), ["looks_say", locale === "vi" ? "Nói …" : "Say …"]]) },
            jr: { opcode: { onflag: locale === "vi" ? "Khi bấm cờ xanh" : "When flag clicked" } },
            appBuilder: JSON.parse(appLocale(locale)).student.learn.appBuilder,
        } } })]));
        expect(createSnapshot({ messages: validMessages, ...java }).app.types).toEqual(["Ball", "Button", "Canvas", "Notifier", "ShakeSensor"]);
    });
});
