import { describe, expect, it } from "vitest";
import { BLOCK_LABELS, JR_BLOCKS, STAGE_BLOCKS, STAGE_EVENTS, courseBlockMentions } from "../src/blocks/index.js";

const LEGACY_STAGE_BLOCKS = [
    "event_broadcast", "event_broadcastandwait",
    "motion_movesteps", "motion_turnright", "motion_turnleft", "motion_goto", "motion_gotoxy", "motion_glideto", "motion_glidesecstoxy", "motion_pointindirection",
    "motion_pointtowards", "motion_changexby", "motion_setx", "motion_changeyby", "motion_sety", "motion_ifonedgebounce", "motion_setrotationstyle",
    "motion_xposition", "motion_yposition",
    "looks_say", "looks_sayforsecs", "looks_think", "looks_thinkforsecs", "looks_switchcostumeto", "looks_nextcostume", "looks_switchbackdropto", "looks_nextbackdrop",
    "looks_changesizeby", "looks_setsizeto", "looks_changeeffectby", "looks_seteffectto", "looks_show", "looks_hide",
    "sound_play", "sound_playuntildone", "sound_stopallsounds", "sound_changevolumeby", "sound_setvolumeto",
    "control_wait", "control_repeat", "control_forever", "control_if", "control_if_else", "control_wait_until", "control_repeat_until", "control_stop",
    "control_create_clone_of", "control_delete_this_clone",
    "sensing_touchingobject", "sensing_touchingcolor", "sensing_askandwait", "sensing_keypressed", "sensing_mousedown", "sensing_answer", "sensing_timer", "sensing_mousex", "sensing_mousey",
    "operator_add", "operator_subtract", "operator_multiply", "operator_divide", "operator_random", "operator_gt", "operator_lt", "operator_equals",
    "operator_and", "operator_or", "operator_not", "operator_join",
    "data_setvariableto", "data_changevariableby", "data_showvariable", "data_hidevariable",
    "pen_clear", "pen_penDown", "pen_penUp", "pen_setPenColorToColor", "pen_changePenSizeBy", "pen_setPenSizeTo", "pen_stamp",
];

describe("generated block source", () => {
    it("labels every allowed Stage/Jr id in both languages and keeps the legacy Stage rubric set", () => {
        for (const id of [...STAGE_EVENTS, ...STAGE_BLOCKS, ...JR_BLOCKS]) {
            expect(BLOCK_LABELS[id]?.vi, `${id} Vietnamese`).toBeTruthy();
            expect(BLOCK_LABELS[id]?.en, `${id} English`).toBeTruthy();
        }
        // Mười một nhãn nằm ngoài tập rubric cũ được loại trong src/blocks/index.ts theo quy tắc đã ghi ở đó.
        expect([...STAGE_BLOCKS].sort()).toEqual([...LEGACY_STAGE_BLOCKS].sort());
    });

    it("uses only generated ScratchJr opcodes, never editor caret markers", () => {
        expect(JR_BLOCKS).toHaveLength(28);
        expect(JR_BLOCKS.some((id) => id.startsWith("caret"))).toBe(false);
        expect(courseBlockMentions("Say hello, then move right.", JR_BLOCKS)).toEqual([]);
        expect(courseBlockMentions('Use "Quay phải".', JR_BLOCKS)).toEqual([["right"]]);
    });
});

describe("courseBlockMentions sau review 18/12", () => {
    const stage = [...STAGE_EVENTS, ...STAGE_BLOCKS];
    it("nhãn có dấu ? cuối vẫn khớp khi cả đoạn bị cắt dấu câu; chữ \"và\" không khớp trong \"vào\"", () => {
        expect(courseBlockMentions("Đang chạm vào …?", stage)).toEqual([["sensing_touchingobject"]]);
        expect(courseBlockMentions("Khối 'Đang chạm vào Bóng?' dùng để kiểm tra.", stage)).toEqual([["sensing_touchingobject"]]);
        expect(courseBlockMentions("Đang chạm vào …?", stage).flat()).not.toContain("operator_and");
        expect(courseBlockMentions("'Mèo và Chó'", stage)).toEqual([["operator_and"]]);
    });
    it("cả đoạn ngắn có chữ em điền trong ngoặc vẫn là tên khối", () => {
        expect(courseBlockMentions('Nói "Xin chào" trong 2 giây', stage).flat()).toContain("looks_sayforsecs");
        expect(courseBlockMentions("Khối 'Hỏi ... và đợi' làm gì?", stage).flat()).not.toContain("operator_and");
        expect(courseBlockMentions("Từ khối 'Hỏi ... và đợi'", stage).flat()).toEqual(["sensing_askandwait"]);
    });
    it("tên khối cũ trong bài đã lưu vẫn được nhận", () => {
        expect(courseBlockMentions("đang chạm", stage)).toEqual([["sensing_touchingobject"]]);
        expect([...new Set(courseBlockMentions('"bắt đầu khi bấm cờ xanh"', JR_BLOCKS).flat())]).toEqual(["onflag"]);
    });
});

describe("blocksOf đọc dòng tên khối của bài đã lưu (review 18/12)", async () => {
    const { blocksOf } = await import("../src/evaluation/block-projects.js");
    it("nhận cả tên cũ lẫn tên mới để dịch đúng", () => {
        const content = { prompt: [{ type: "TEXT", markdown: 'Bấm cờ xanh thì mèo nói.\n\nEm cần dùng các khối: "bắt đầu khi bấm cờ xanh", "Nói", "Gửi thư", "khối lạ"' }] };
        expect(blocksOf("BLOCK_JR", content)).toEqual(["onflag", "say", "message", "khối lạ"]);
        const stage = { prompt: [{ type: "TEXT", markdown: 'Em cần dùng các khối: "khi bấm cờ xanh", "Đang chạm vào …?"' }] };
        expect(blocksOf("BLOCK_STAGE", stage)).toEqual(["event_whenflagclicked", "sensing_touchingobject"]);
    });
});
