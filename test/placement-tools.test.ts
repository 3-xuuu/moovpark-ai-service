import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startFakeBe, type FakeBe } from "./fake-be.js";

let be: FakeBe;
let execTool: typeof import("../src/chat/tools.js").execTool;
type ToolCtx = import("../src/chat/tools.js").ToolCtx;

beforeAll(async () => {
    be = await startFakeBe();
    process.env.BE_BASE_URL = be.url;
    ({ execTool } = await import("../src/chat/tools.js"));
});
afterAll(async () => { await be?.close(); });

function ctx(overrides: Partial<ToolCtx> = {}): ToolCtx {
    return { partnerId: 12, rootId: 12, chatId: "placement-chat", lang: "vi", mode: "live", piiMap: new Map([["<PHONE_1>", "0912345678"]]), today: "2026-10-13", ...overrides };
}

describe("schedule_placement_test tool", () => {
    beforeEach(() => { be.placements.length = 0; });

    it("schedules an exact time and links the returned lead", async () => {
        const out = await execTool("schedule_placement_test", JSON.stringify({ scheduled_at: "2026-10-20T09:30", course_id: 7, phone_ref: "<PHONE_1>", child_age: 8, summary: "Needs a level test" }), ctx());
        expect(be.placements).toHaveLength(1);
        expect(be.placements[0]).toMatchObject({ scheduledAt: "2026-10-20T09:30", courseId: 7, parentPhone: "0912345678", childAge: 8 });
        expect(out.content).toContain('type="placement_test_booking"');
        expect(out.content).toContain('"status":"scheduled"');
        expect(out.leadId).toBe(801);
    });

    it("rejects missing contact, vague time and parent mode without calling backend", async () => {
        const missing = await execTool("schedule_placement_test", JSON.stringify({ scheduled_at: "2026-10-20T09:30" }), ctx({ piiMap: new Map() }));
        const vague = await execTool("schedule_placement_test", JSON.stringify({ scheduled_at: "next Tuesday", phone_ref: "<PHONE_1>" }), ctx());
        const parent = await execTool("schedule_placement_test", JSON.stringify({ scheduled_at: "2026-10-20T09:30", phone_ref: "<PHONE_1>" }), ctx({ parentMode: true }));
        expect(missing.content).toContain("phone_ref or email_ref");
        expect(vague.content).toContain("yyyy-MM-ddTHH:mm");
        expect(parent.content).toContain("handled by staff");
        expect(be.placements).toHaveLength(0);
    });
});
