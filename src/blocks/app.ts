import snapshot from "./moov-app-blocks.json" with { type: "json" };
import type { BlockLabels } from "./index.js";

const app = snapshot.app;
const locales = app.locales as Record<string, { type: Record<string, string>; blk: Record<string, string> }>;
export const APP_COMPONENT_TYPES = app.types;
export const APP_CONTAINERS = app.containers;
export const APP_SPRITES = app.sprites;
export const APP_HIDDEN = app.hidden;
export const APP_SENSORS = app.sensors;
export const APP_BLOCK_TYPES = app.block_types;
export const APP_EVENT_IDS = [...new Set([...Object.entries(app.events).flatMap(([type, events]) => events.map((event) => `${type}.${event}`)), "Screen.Initialize"])].sort();
export const APP_METHOD_IDS = Object.entries(app.methods).flatMap(([type, methods]) => Object.keys(methods).map((method) => `${type}.${method}`)).sort();

const CODE_LABELS: Record<string, (locale: Record<string, string>) => string> = {
    ws_if: (l) => `${l.if} … ${l.then}`,
    ws_repeat: (l) => `${l.repeat} … ${l.times}`,
    ws_while: (l) => `${l.while} … ${l.do}`,
    ws_compare: () => "… = …",
    ws_logic: (l) => `… ${l.and} …`,
    ws_not: (l) => `${l.not} …`,
    ws_math: () => "… + …",
    ws_random_int: (l) => `${l.random} … ${l.randomTo} …`,
    ws_join: (l) => `${l.join} … …`,
    ws_text_length: (l) => `${l.textLength} …`,
    ws_list_create: (l) => `${l.listCreate} …, …`,
    ws_list_add: (l) => `${l.listAdd} … ${l.listTo} …`,
    ws_list_get: (l) => `${l.listGet} … ${l.listOf} …`,
    ws_list_length: (l) => `${l.listLength} …`,
    ws_declare: (l) => `${l.declare} … ${l.declareTo} …`,
    ws_set_var: (l) => `${l.set} … ${l.to} …`,
    ws_get_var: (l) => `${l.declare} …`,
    ws_set_prop: (l) => `${l.set} …. … ${l.to} …`,
    ws_get_prop: () => "…. …",
    ws_db_get: (l) => `${l.dbGet} … ${l.dbFallback} … ${l.dbIn} …`,
    ws_open_screen: (l) => `${l.openScreen} …`,
    ws_close_screen: (l) => l.closeScreen!,
    ws_proc_def: (l) => `${l.procDef} … ${l.procParams} …`,
    ws_proc_call: (l) => `${l.procCall} …`,
};

// Nhãn khối Blockly lấy từ các mảnh locale; các phép toán chỉ có ký hiệu trong giao diện.
export const APP_CODE_IDS = Object.keys(CODE_LABELS).filter((id) => app.block_types.includes(id));

export const APP_LABELS: BlockLabels = {};
for (const type of APP_COMPONENT_TYPES) {
    APP_LABELS[type] = { vi: `${locales.vi!.type[type]} (${type})`, en: locales.en!.type[type]! };
}
for (const id of APP_EVENT_IDS) {
    const [type, event] = id.split(".");
    const viType = type === "Screen" ? "Màn hình" : locales.vi!.type[type!]!;
    const enType = type === "Screen" ? "Screen" : type!;
    APP_LABELS[id] = { vi: `Khi ${viType} ${event}`, en: `When ${enType} ${event}` };
}
for (const id of APP_METHOD_IDS) {
    const [type, method] = id.split(".");
    APP_LABELS[id] = { vi: `Gọi ${locales.vi!.type[type!]}.${method}`, en: `Call ${type}.${method}` };
}
for (const id of APP_CODE_IDS) {
    APP_LABELS[id] = {
        vi: CODE_LABELS[id]!(locales.vi!.blk),
        en: CODE_LABELS[id]!(locales.en!.blk),
    };
}

export const APP_CONCEPT_IDS = [...APP_COMPONENT_TYPES, ...APP_METHOD_IDS, ...APP_CODE_IDS];
export const APP_ALL_IDS = [...APP_EVENT_IDS, ...APP_CONCEPT_IDS];
