import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startFakeBe } from "./fake-be.js";

let be: Awaited<ReturnType<typeof startFakeBe>>;
let app: Awaited<ReturnType<typeof import("../src/app.js").buildApp>>;
let base = "";

const ROOT = 14;
const BRANCH = 41;
const headers = () => ({ "Content-Type": "application/json", "X-AI-Service-Key": process.env.AI_SERVICE_KEY! });
const monthStart = () => `${new Date().toISOString().slice(0, 7)}-01`;

const skillMapping = {
    root_id: ROOT, partner_id: BRANCH, lang: "en",
    skills: [{ key: "logic", name: "Logical thinking" }, { key: "motor_skills", name: "Motor skills" }],
    sections: [
        { section_id: 10, heading: "Thinking", criteria: ["Solves a sequence"] },
        { section_id: 11, heading: "Movement", criteria: ["Controls the ball"] },
    ],
};
const executiveSummary = {
    root_id: ROOT, partner_id: ROOT, output_lang: "en", week_start: "2026-09-28", week_end: "2026-10-04",
    metrics: [
        { code: "REVENUE", direction: "UP", status: "NEUTRAL" },
        { code: "RECEIVABLE_OVERDUE", direction: "DOWN", status: "NEUTRAL" },
        { code: "ENROLLMENT_NET", direction: "UP", status: "GOOD" },
        { code: "CAPACITY", direction: "STEADY", status: "NEUTRAL" },
        { code: "SATISFACTION", direction: "DOWN", status: "WATCH" },
    ],
};
const salesDraft = {
    root_id: ROOT, partner_id: BRANCH, lead_id: 3, output_lang: "en", intent: "HOT", channel: "ZALO",
    evidence: [{ code: "INTEREST", text: "Weekend robotics class" }],
};
const activity = {
    root_id: ROOT, partner_id: BRANCH, requested_type: "MCQ", lesson_kind: "STANDARD",
    instruction_language: "vi", content_language: "en", topic: "Colors",
    source: { kind: "TEXT", text: "A banana is yellow. The sky is blue." }, points: 10, section: null,
};
const mapColumns = {
    partnerId: ROOT, lang: "en",
    // Same shape the backend sends: headers only, no sample rows.
    sheets: [{ name: "Students", headers: ["Name"] }],
    fields: [{ key: "student.name", label: "Student name" }],
};

const cases = [
    { name: "skill mapping", url: "/api/evaluation/skill-mapping", body: skillMapping, purpose: "skill_mapping", credits: 1, partnerId: BRANCH },
    { name: "executive summary", url: "/api/evaluation/executive-weekly-summary", body: executiveSummary, purpose: "executive_summary", credits: 2, partnerId: ROOT },
    { name: "sales message draft", url: "/api/evaluation/sales-message-draft", body: salesDraft, purpose: "sales_message_draft", credits: 1, partnerId: BRANCH },
    { name: "moov-app activity", url: "/api/moov-app/activities/generate", body: activity, purpose: "activity_generate", credits: 1, partnerId: BRANCH },
] as const;

beforeAll(async () => {
    be = await startFakeBe();
    process.env.BE_BASE_URL = be.url;
    const { buildApp } = await import("../src/app.js");
    app = await buildApp();
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
});

afterAll(async () => {
    await app?.close();
    await be?.close();
    const { sql } = await import("../src/db/client.js");
    await sql.end();
});

beforeEach(async () => {
    for (const key of Object.keys(be.profilePatch)) delete be.profilePatch[key];
    const { beClient } = await import("../src/context/be-client.js");
    beClient.invalidate(ROOT);
});

const post = (url: string, body: unknown) => fetch(`${base}${url}`, { method: "POST", headers: headers(), body: JSON.stringify(body) });

describe("fixed-price AI actions charge credits", () => {
    for (const c of cases) {
        it(`${c.name} settles ${c.credits} credit(s)`, async () => {
            be.profilePatch.aiMonthlyCredits = 1_000;
            const repo = await import("../src/repo/chats.js");
            const before = await repo.monthlyCredits(ROOT, monthStart());
            const response = await post(c.url, c.body);
            expect(response.status).toBe(200);
            expect(await repo.monthlyCredits(ROOT, monthStart())).toBe(before + c.credits);

            const { db } = await import("../src/db/client.js");
            const { aiCreditEvents } = await import("../src/db/schema.js");
            const { and, desc, eq } = await import("drizzle-orm");
            const rows = await db.select().from(aiCreditEvents)
                .where(and(eq(aiCreditEvents.rootId, ROOT), eq(aiCreditEvents.purpose, c.purpose)))
                .orderBy(desc(aiCreditEvents.id)).limit(1);
            expect(rows[0]).toMatchObject({ partnerId: c.partnerId, credits: c.credits });
        });

        it(`${c.name} returns 402 when AI is disabled`, async () => {
            be.profilePatch.aiMonthlyCredits = 0;
            const response = await post(c.url, c.body);
            expect(response.status).toBe(402);
            expect(await response.json()).toMatchObject({ error: "insufficient_credits", limit: 0 });
        });
    }

    it("skill mapping rejects a body without tenant identity", async () => {
        const { root_id: _root, partner_id: _partner, ...anonymous } = skillMapping;
        expect((await post("/api/evaluation/skill-mapping", anonymous)).status).toBe(400);
    });

    it("skill mapping returns catalog-only mock suggestions", async () => {
        be.profilePatch.aiMonthlyCredits = 1_000;
        const response = await post("/api/evaluation/skill-mapping", skillMapping);
        expect((await response.json()).suggestions).toEqual([
            { section_id: 10, skill_key: "logic", confidence: 0.5, reason: "Mock taxonomy suggestion" },
            { section_id: 11, skill_key: "logic", confidence: 0.5, reason: "Mock taxonomy suggestion" },
        ]);
    });

    it("map columns blocks when AI is disabled and does not charge the mock fallback", async () => {
        be.profilePatch.aiMonthlyCredits = 0;
        expect((await post("/api/migration/map-columns", mapColumns)).status).toBe(402);

        be.profilePatch.aiMonthlyCredits = 1_000;
        const { beClient } = await import("../src/context/be-client.js");
        beClient.invalidate(ROOT);
        const repo = await import("../src/repo/chats.js");
        const before = await repo.monthlyCredits(ROOT, monthStart());
        expect((await post("/api/migration/map-columns", mapColumns)).status).toBe(200);
        expect(await repo.monthlyCredits(ROOT, monthStart())).toBe(before);
    });
});
