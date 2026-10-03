import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startFakeBe } from "./fake-be.js";

let be: Awaited<ReturnType<typeof startFakeBe>>;
let app: Awaited<ReturnType<typeof import("../src/app.js").buildApp>>;
let base = "";

const ROOT = 12;
const BRANCH = 33;
const headers = () => ({ "Content-Type": "application/json", "X-AI-Service-Key": process.env.AI_SERVICE_KEY! });
const monthStart = () => `${new Date().toISOString().slice(0, 7)}-01`;
const body = {
    root_id: ROOT,
    partner_id: BRANCH,
    lang: "en",
    student: { placeholder: "{{child}}", age: 9 },
    score: 30,
    level: "MEDIUM",
    signals: [{
        code: "CONSECUTIVE_UNEXCUSED_ABSENCE",
        points: 30,
        current_value: 2,
        baseline_value: null,
        occurrences: 2,
        evidence_date: "2026-10-03",
    }],
};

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

const post = () => fetch(`${base}/api/evaluation/churn-explanation`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify(body),
});

describe("churn explanation credit lifecycle", () => {
    it("reserves and settles one credit against the branch", async () => {
        be.profilePatch.aiMonthlyCredits = 1_000;
        const repo = await import("../src/repo/chats.js");
        const before = await repo.monthlyCredits(ROOT, monthStart());
        const response = await post();
        expect(response.status).toBe(200);
        expect(await repo.monthlyCredits(ROOT, monthStart())).toBe(before + 1);

        const { db } = await import("../src/db/client.js");
        const { aiCreditEvents } = await import("../src/db/schema.js");
        const { and, desc, eq } = await import("drizzle-orm");
        const rows = await db.select().from(aiCreditEvents)
            .where(and(eq(aiCreditEvents.rootId, ROOT), eq(aiCreditEvents.purpose, "churn_explanation")))
            .orderBy(desc(aiCreditEvents.id)).limit(1);
        expect(rows[0]).toMatchObject({ partnerId: BRANCH, credits: 1 });
        expect(Number(rows[0]!.costUsd)).toBeGreaterThan(0);
    });

    it("returns 402 before generation when entitlement is disabled", async () => {
        be.profilePatch.aiMonthlyCredits = 0;
        const response = await post();
        expect(response.status).toBe(402);
        expect(await response.json()).toMatchObject({ error: "insufficient_credits", limit: 0, unit: "credits" });
    });
});
