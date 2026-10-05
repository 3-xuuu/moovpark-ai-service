import { afterAll, beforeAll, describe, expect, it } from "vitest";

let app: Awaited<ReturnType<typeof import("../src/app.js").buildApp>>;

beforeAll(async () => {
    const { db } = await import("../src/db/client.js");
    const { chats, chatFeedback } = await import("../src/db/schema.js");
    await db.insert(chats).values([
        { id: "sat-fb-a", partnerId: 21, rootId: 12, customerId: 1, mode: "live" },
        { id: "sat-fb-b", partnerId: 22, rootId: 12, customerId: 2, mode: "live" },
        { id: "sat-fb-foreign", partnerId: 31, rootId: 13, customerId: 3, mode: "live" },
    ]);
    await db.insert(chatFeedback).values([
        { chatId: "sat-fb-a", thumbs: "down", comment: "Call 0912 345 678" },
        { chatId: "sat-fb-b", thumbs: "up", comment: "Helpful answer" },
        { chatId: "sat-fb-foreign", thumbs: "down", comment: "Foreign tenant" },
    ]);
    const { buildApp } = await import("../src/app.js");
    app = await buildApp();
});

afterAll(async () => app.close());

describe("GET /api/evaluation/satisfaction-feedback", () => {
    it("exports only requested root and partner scope with contact PII scrubbed", async () => {
        const response = await app.inject({
            method: "GET",
            url: "/api/evaluation/satisfaction-feedback?root_id=12&partner_ids=21&from=2026-01-01&limit=20",
            headers: { "x-ai-service-key": process.env.AI_SERVICE_KEY ?? "" },
        });
        expect(response.statusCode).toBe(200);
        expect(response.json().items).toHaveLength(1);
        expect(response.json().items[0]).toMatchObject({ partnerId: 21, thumbs: "down", comment: "Call [phone]" });
        expect(JSON.stringify(response.json())).not.toContain("0912");
        expect(JSON.stringify(response.json())).not.toContain("Foreign tenant");
    });

    it("rejects invalid query values", async () => {
        const response = await app.inject({
            method: "GET",
            url: "/api/evaluation/satisfaction-feedback?root_id=nope&limit=500",
            headers: { "x-ai-service-key": process.env.AI_SERVICE_KEY ?? "" },
        });
        expect(response.statusCode).toBe(400);
    });

    it("continues after the supplied feedback cursor", async () => {
        const first = await app.inject({
            method: "GET",
            url: "/api/evaluation/satisfaction-feedback?root_id=12&from=2026-01-01&limit=1",
            headers: { "x-ai-service-key": process.env.AI_SERVICE_KEY ?? "" },
        });
        const firstId = first.json().items[0].id as number;

        const second = await app.inject({
            method: "GET",
            url: `/api/evaluation/satisfaction-feedback?root_id=12&from=2026-01-01&limit=20&after_id=${firstId}`,
            headers: { "x-ai-service-key": process.env.AI_SERVICE_KEY ?? "" },
        });

        expect(second.statusCode).toBe(200);
        expect(second.json().items).toHaveLength(1);
        expect(second.json().items[0].id).toBeGreaterThan(firstId);
        expect(second.json().items[0]).toMatchObject({ partnerId: 22, thumbs: "up" });
    });
});
