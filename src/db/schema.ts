import {
    pgTable,
    text,
    integer,
    bigint,
    bigserial,
    jsonb,
    timestamp,
    numeric,
    date,
    primaryKey,
} from "drizzle-orm/pg-core";

/**
 * Schema DB ai-service (plan §10). Phase 0 = chats/messages/pii_vault/tenant_settings/usage_daily.
 * kb_* (pgvector) thêm ở Phase 2 bằng migration MỚI — không sửa 0001 đã chạy.
 * Migration SQL thuần ở drizzle/*.sql; file này chỉ để type query.
 */
export const chats = pgTable("chats", {
    id: text("id").primaryKey(),
    partnerId: integer("partner_id").notNull(),
    customerId: bigint("customer_id", { mode: "number" }).notNull(),
    lang: text("lang"),
    mode: text("mode").notNull().default("live"),
    leadState: jsonb("lead_state").$type<Record<string, unknown>>(),
    leadId: integer("lead_id"),
    handoffAt: timestamp("handoff_at", { withTimezone: true }),
    lastMessage: text("last_message"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const messages = pgTable("messages", {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    chatId: text("chat_id")
        .notNull()
        .references(() => chats.id, { onDelete: "cascade" }),
    role: text("role").notNull(),
    /** Bản đã mask PII. */
    content: text("content").notNull(),
    toolCalls: jsonb("tool_calls"),
    meta: jsonb("meta"),
    promptVersion: text("prompt_version"),
    tokensIn: integer("tokens_in"),
    cachedTokens: integer("cached_tokens"),
    tokensOut: integer("tokens_out"),
    costUsd: numeric("cost_usd", { precision: 10, scale: 6 }),
    latencyMs: integer("latency_ms"),
    ttftMs: integer("ttft_ms"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const piiVault = pgTable(
    "pii_vault",
    {
        chatId: text("chat_id").notNull(),
        ref: text("ref").notNull(),
        cipher: text("cipher").notNull(),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [primaryKey({ columns: [t.chatId, t.ref] })],
);

export const tenantSettings = pgTable("tenant_settings", {
    partnerId: integer("partner_id").primaryKey(),
    tone: text("tone"),
    extraInstructions: text("extra_instructions"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const usageDaily = pgTable(
    "usage_daily",
    {
        rootId: integer("root_id").notNull(),
        day: date("day").notNull(),
        turns: integer("turns").notNull().default(0),
        tokensIn: integer("tokens_in").notNull().default(0),
        cachedTokens: integer("cached_tokens").notNull().default(0),
        tokensOut: integer("tokens_out").notNull().default(0),
        costUsd: numeric("cost_usd", { precision: 12, scale: 6 }).notNull().default("0"),
        unanswered: integer("unanswered").notNull().default(0),
        leads: integer("leads").notNull().default(0),
    },
    (t) => [primaryKey({ columns: [t.rootId, t.day] })],
);
