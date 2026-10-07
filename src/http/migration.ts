import type { FastifyInstance } from "fastify";
import { Value } from "@sinclair/typebox/value";
import { requireServiceKey } from "./auth.js";
import { MapRequest, mapColumns, type MapRequestT } from "../migration/map-columns.js";
import { runCharged } from "../billing/charged.js";
import { creditsForMigrationMapping } from "../llm/credits.js";
import { config } from "../config.js";

/**
 * POST /api/migration/map-columns (BE gọi, gate service-key — MIGRATION_CENTER_PLAN B10).
 * Body = MapRequest; trả {sheets:[{name, entity, columns:[{index,target,confidence}], warnings}], model}.
 * BE timeout 45s; lỗi ở đây → BE giữ mapping heuristic, user vẫn làm việc được.
 */
export function registerMigrationRoutes(app: FastifyInstance) {
    app.post<{ Body: unknown }>("/api/migration/map-columns", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        const body = req.body;
        if (!Value.Check(MapRequest, body)) {
            const errs = [...Value.Errors(MapRequest, body)].slice(0, 3).map((e) => `${e.path}: ${e.message}`);
            return reply.code(400).send({ error: "invalid body", details: errs });
        }
        const input = body as MapRequestT;
        return runCharged(reply, {
            rootId: input.partnerId, partnerId: input.partnerId, purpose: "migration_mapping",
            credits: creditsForMigrationMapping(), deadlineMs: config.chat.reportDraftDeadlineMs,
            shape: { sheets: input.sheets.length },
            // Mock mode returns an empty mapping (BE keeps its heuristic) — nothing billable ran.
            shouldCharge: (result) => result.model !== "mock",
        }, (signal) => mapColumns(input, signal));
    });
}
