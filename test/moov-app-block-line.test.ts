import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { registerMoovAppRoutes } from "../src/http/moov-app.js";

/** POST /api/moov-app/blocks/line — dòng tên khối khi giáo viên sửa rubric bài khối (BE 16/12 mục 3.2). Không gọi AI. */
describe("POST /api/moov-app/blocks/line", () => {
    const headers = { "x-ai-service-key": process.env.AI_SERVICE_KEY ?? "" };
    const post = async (payload: object, h: Record<string, string> = headers) => {
        const app = Fastify();
        registerMoovAppRoutes(app);
        const res = await app.inject({ method: "POST", url: "/api/moov-app/blocks/line", headers: h, payload });
        await app.close();
        return res;
    };

    it("giống hệt dòng lúc sinh bài; theo ngôn ngữ đề; id lạ bỏ ra unknown_ids; rỗng thì dòng rỗng", async () => {
        const stage = await post({ activity_type: "BLOCK_STAGE", content_language: "vi", block_ids: ["event_whenflagclicked", "control_start_as_clone", "motion_movesteps", "motion_movesteps"] });
        expect(stage.statusCode).toBe(200);
        expect(stage.json()).toEqual({ line: 'Em cần dùng các khối: "Khi bấm vào cờ xanh", "Khi tôi bắt đầu là một bản sao", "Di chuyển … bước".', unknown_ids: [] });
        // Bản nháp BE gửi instruction_language: vẫn nhận; có content_language thì theo content_language (dòng nằm trong đề).
        expect((await post({ activity_type: "BLOCK_JR", instruction_language: "en", block_ids: ["onflag", "forward"] })).json().line).toBe('Use these blocks: "When the green flag is tapped", "Move right".');
        expect((await post({ activity_type: "BLOCK_JR", content_language: "en", instruction_language: "vi", block_ids: ["say"] })).json().line).toMatch(/^Use these blocks: /);
        // Id của công cụ khác hoặc khối không có trong danh sách thì không in tên thô.
        expect((await post({ activity_type: "BLOCK_JR", content_language: "vi", block_ids: ["say", "looks_say", "music_playDrumForBeats"] })).json()).toMatchObject({ unknown_ids: ["looks_say", "music_playDrumForBeats"] });
        expect((await post({ activity_type: "BLOCK_STAGE", content_language: "vi", block_ids: [] })).json()).toEqual({ line: "", unknown_ids: [] });
        expect((await post({ activity_type: "BLOCK_STAGE", content_language: "vi", block_ids: ["x_y"] })).json()).toEqual({ line: "", unknown_ids: ["x_y"] });
    });

    it("401 không key, 400 body sai", async () => {
        expect((await post({ activity_type: "BLOCK_STAGE", content_language: "vi", block_ids: [] }, {})).statusCode).toBe(401);
        for (const bad of [
            { activity_type: "MCQ", content_language: "vi", block_ids: [] },
            { activity_type: "BLOCK_STAGE", block_ids: [] },
            { activity_type: "BLOCK_STAGE", content_language: "vi", block_ids: Array(41).fill("looks_say") },
            { activity_type: "BLOCK_STAGE", content_language: "vi" },
        ]) {
            const res = await post(bad);
            expect([res.statusCode, res.json().error.code]).toEqual([400, "INVALID_REQUEST"]);
        }
    });
});
