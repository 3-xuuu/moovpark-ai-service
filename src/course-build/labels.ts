import { BLOCK_LABELS, STAGE_BLOCKS, STAGE_EVENTS, courseBlockMentions as findBlockMentions, courseOpcodesInText as findOpcodes } from "../blocks/index.js";

// Re-export giữ nguyên import cũ trong các consumer của course-builder.
export const COURSE_BLOCK_NAMES = BLOCK_LABELS;
export const COURSE_EVENT_IDS = [...STAGE_EVENTS];
export const COURSE_ALL_IDS = [...COURSE_EVENT_IDS, ...STAGE_BLOCKS];
export const COURSE_BLOCK_IDS = [...STAGE_BLOCKS];
export const courseBlockMentions = (text: string) => findBlockMentions(text, COURSE_ALL_IDS, BLOCK_LABELS);
export const courseOpcodesInText = (text: string) => findOpcodes(text, COURSE_ALL_IDS, BLOCK_LABELS);
