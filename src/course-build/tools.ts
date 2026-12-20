import { BLOCK_LABELS, JR_BLOCKS, STAGE_EVENTS, STAGE_LABEL_IDS, blockLabel } from "../blocks/index.js";
import { checkJrRubric, checkStageRubric } from "../evaluation/block-projects.js";

export const TOOL_KEYS = ["SCRATCH3", "SCRATCHJR"] as const;
export type CourseTool = (typeof TOOL_KEYS)[number];

export type ToolPack = {
    displayName: string;
    promptPackName: string;
    eventIds: readonly string[];
    blockIds: readonly string[];
    label: (id: string, language: "vi" | "en") => string;
    rubricChecker: (raw: unknown, task: string, age: number | null | undefined) => unknown;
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
        facts: "Sân khấu Khối is built on TurboWarp. It has no sprite library or sound recording; only the Pen and Music extensions are available.",
    },
    SCRATCHJR: {
        displayName: "ScratchJr",
        promptPackName: "programming-scratchjr",
        eventIds: JR_EVENTS,
        // Sân khấu Bé của moov-app tắt thu âm (tools/jr-build moov-jr-shim.js): khối "phát tiếng em thu" không dạy được.
        blockIds: JR_BLOCKS.filter((id) => !JR_EVENTS.includes(id as (typeof JR_EVENTS)[number]) && id !== "playusersnd"),
        label: (id, language) => blockLabel(id, language),
        rubricChecker: checkJrRubric,
        facts: "ScratchJr is for young children and has no Vietnamese interface. Teach with icons rather than requiring children to read; each block affects only its own character. Forward moves right and back moves left, while right and left turn. Messages are orange envelopes, not speech bubbles. Sound recording and the camera are turned off.",
    },
};

export const toolIds = (tool: CourseTool) => [...TOOL_PACKS[tool].eventIds, ...TOOL_PACKS[tool].blockIds];

/** "(forward)", "(show/hide)" sau tên bài là mã khối thô, bé và phụ huynh không đọc được (dựng khoá ScratchJr 18/12: 19/20 tên bài) → bỏ. */
export function withoutRawIds(text: string, tool: CourseTool): string {
    const ids = new Set(toolIds(tool));
    return text.replace(/\s*\(([^()]{1,80})\)/gu, (whole, inner: string) =>
        inner.split(/\s*(?:[/,]|(?<!\p{L})(?:and|và)(?!\p{L}))\s*/u).every((part) => ids.has(part.trim())) ? "" : whole).trim();
}
export const toolLabels = BLOCK_LABELS;
