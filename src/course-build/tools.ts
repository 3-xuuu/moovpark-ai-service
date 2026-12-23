import { APP_ALL_IDS, APP_CODE_IDS, APP_COMPONENT_TYPES, APP_EVENT_IDS, APP_LABELS, APP_METHOD_IDS, APP_SENSORS, BLOCK_LABELS, STAGE_EVENTS, STAGE_LABEL_IDS, appConceptMentions, blockLabel, courseBlockMentions } from "../blocks/index.js";
import { checkJrRubric, checkStageRubric, JR_TEACHABLE, maxBlocksForAge } from "../evaluation/block-projects.js";

export const TOOL_KEYS = ["SCRATCH3", "SCRATCHJR", "APPINVENTOR"] as const;
export type CourseTool = (typeof TOOL_KEYS)[number];
type RubricKind = "stage" | "jr" | "app";

export type ToolPack = {
    displayName: string;
    promptPackName: string;
    eventIds: readonly string[];
    blockIds: readonly string[];
    label: (id: string, language: "vi" | "en") => string;
    rubricChecker: (raw: unknown, task: string, age: number | null | undefined) => unknown;
    rubricKind: RubricKind;
    imageKinds: readonly ("blocks" | "screenshot" | "stage")[];
    stepImageKind: "screenshot" | null;
    mentions: (text: string, options?: { shortNames?: boolean; anyOf?: boolean }) => string[][];
    facts: string;
};

const JR_EVENTS = ["onflag", "onmessage", "onclick", "ontouch"] as const;

export const TOOL_PACKS: Record<CourseTool, ToolPack> = {
    SCRATCH3: {
        displayName: "Scratch 3",
        promptPackName: "programming-scratch3",
        eventIds: STAGE_EVENTS,
        // Khóa học giữ nguyên cả catalogue Stage (gồm extension); rubric dự án được giới hạn riêng bởi checkStageRubric.
        blockIds: STAGE_LABEL_IDS.filter((id) => !STAGE_EVENTS.includes(id as (typeof STAGE_EVENTS)[number])),
        label: (id, language) => blockLabel(id, language),
        rubricChecker: checkStageRubric,
        rubricKind: "stage",
        imageKinds: ["blocks", "screenshot", "stage"],
        stepImageKind: null,
        // Cả catalogue như trước (gồm extension): nhắc khối extension chưa dạy vẫn phải bị bắt.
        mentions: (text, options) => courseBlockMentions(text, toolIds("SCRATCH3"), BLOCK_LABELS, options),
        facts: "Sân khấu Khối is built on TurboWarp. It has built-in libraries of 64 sprites (Cat, Dog, Robot…), 32 backdrops and 40 sounds, plus painting and uploading; there is no sound recording; only the Pen and Music extensions are available.",
    },
    SCRATCHJR: {
        displayName: "ScratchJr",
        promptPackName: "programming-scratchjr",
        eventIds: JR_EVENTS,
        blockIds: JR_TEACHABLE.filter((id) => !JR_EVENTS.includes(id as (typeof JR_EVENTS)[number])),
        label: (id, language) => blockLabel(id, language),
        rubricChecker: checkJrRubric,
        rubricKind: "jr",
        imageKinds: ["blocks", "screenshot", "stage"],
        stepImageKind: null,
        mentions: (text, options) => courseBlockMentions(text, toolIds("SCRATCHJR"), BLOCK_LABELS, options),
        facts: "ScratchJr is for young children and has no Vietnamese interface. Teach with icons rather than requiring children to read; each block affects only its own character. Forward moves right and back moves left, while right and left turn. Messages are orange envelopes, not speech bubbles. Block palettes by colour: yellow = start (triggering), blue = motion (move, turn, hop, go home), purple = looks (say, grow, shrink, reset size, hide, show), green = sound, orange = control (wait, stop, set speed, repeat), red = end (end, repeat forever, go to page). A program runs when the child taps the green flag above the stage; there is no triangle Play button. Sound recording and the camera are turned off.",
    },
    APPINVENTOR: {
        displayName: "Xưởng App",
        promptPackName: "programming-appinventor",
        eventIds: APP_EVENT_IDS,
        blockIds: [...APP_COMPONENT_TYPES, ...APP_METHOD_IDS, ...APP_CODE_IDS],
        label: (id, language) => APP_LABELS[id]?.[language] ?? id,
        rubricChecker: checkAppRubric,
        rubricKind: "app",
        imageKinds: ["screenshot"],
        stepImageKind: "screenshot",
        mentions: (text) => appConceptMentions(text, APP_ALL_IDS),
        facts: `Xưởng App runs in a browser with a simulated phone and Design, Blocks, and Run tabs; it does not use MIT AI2 Companion or require installing MIT tools. Finished apps can be installed from “Cài app lên điện thoại”, and another device can test with an MV-XXXX code. Hidden components (Timer, Notifier, TinyDB, sensors, and others) sit below the screen. Sensors in ${APP_SENSORS.join(", ")} need a parent to enable them; on a computer, use the simulator panel. ImageSprite and Ball exist only inside a Canvas. Blocks refer to component instance names such as Button1 and Label1. The target learners are ages 11–15.`,
    },
};

function checkAppRubric(raw: unknown, _task: string, age: number | null | undefined) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("rubric must be an object");
    const value = raw as Record<string, unknown>;
    const components = value.requiredComponents;
    if (!Array.isArray(components) || components.length > 9) throw new Error("rubric.requiredComponents must be a list of at most 9 App component types");
    if (new Set(components).size !== components.length) throw new Error("rubric.requiredComponents has the same component type twice");
    for (const component of components) if (typeof component !== "string" || !APP_COMPONENT_TYPES.includes(component)) {
        throw new Error(`rubric.requiredComponents: ${JSON.stringify(component)} is not an allowed App component type`);
    }
    const events = value.requiredEvents;
    // moov-app ActivityContent: @Size(max = 10) + requireDistinct("sự kiện bắt buộc").
    if (!Array.isArray(events) || events.length > 10 || new Set(events).size !== events.length) throw new Error("rubric.requiredEvents must be a list of 1-10 different App event ids");
    for (const event of events) {
        if (typeof event !== "string" || !APP_EVENT_IDS.includes(event)) throw new Error(`rubric.requiredEvents: ${JSON.stringify(event)} is not an allowed App event id`);
        const type = event.slice(0, event.lastIndexOf("."));
        if (type !== "Screen" && !components.includes(type)) throw new Error(`rubric.requiredEvents includes ${event}, but ${type} is not in requiredComponents`);
    }
    // moov-app nhận requiredEvents rỗng; bài chỉ thiết kế màn hình (minBlocks 0) không cần sự kiện (dựng thử 18/12: bài 1 bị ép thêm Screen.Initialize chưa dạy).
    if (!events.length && value.minBlocks !== 0) throw new Error("rubric.requiredEvents needs at least one event when minBlocks > 0 (a design-only rubric uses minBlocks 0)");
    if (!Number.isInteger(value.minBlocks) || (value.minBlocks as number) < 0 || (value.minBlocks as number) > maxBlocksForAge(age)) {
        throw new Error(`rubric.minBlocks must be an integer 0-${maxBlocksForAge(age)} for learners aged ${age ?? "unknown"}`);
    }
    return raw;
}

export const toolIds = (tool: CourseTool) => [...TOOL_PACKS[tool].eventIds, ...TOOL_PACKS[tool].blockIds];

/** "(forward)", "(show/hide)" sau tên bài là mã khối thô, bé và phụ huynh không đọc được (dựng khoá ScratchJr 18/12: 19/20 tên bài) → bỏ. */
export function withoutRawIds(text: string, tool: CourseTool): string {
    const ids = new Set(toolIds(tool));
    return text.replace(/\s*\(([^()]{1,80})\)/gu, (whole, inner: string) =>
        inner.split(/\s*(?:[/,]|(?<!\p{L})(?:and|và)(?!\p{L}))\s*/u).every((part) => ids.has(part.trim())) ? "" : whole).trim();
}
export const toolLabels = BLOCK_LABELS;
