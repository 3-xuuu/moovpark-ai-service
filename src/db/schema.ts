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
    uuid,
    vector,
    boolean,
} from "drizzle-orm/pg-core";

/**
 * Schema DB ai-service (plan §10). Phase 0 = chats/messages/pii_vault/tenant_settings/usage_daily.
 * kb_* (pgvector) thêm ở Phase 2 bằng migration MỚI — không sửa 0001 đã chạy.
 * Migration SQL thuần ở drizzle/*.sql; file này chỉ để type query.
 */
export const chats = pgTable("chats", {
    id: text("id").primaryKey(),
    partnerId: integer("partner_id").notNull(),
    /** Root tenant của partner_id (0004) — admin/usage/CSAT gộp theo root; partner_id = node widget. */
    rootId: integer("root_id").notNull(),
    customerId: bigint("customer_id", { mode: "number" }).notNull(),
    lang: text("lang"),
    /** TC-G-08: admin-visible label for the conversation list. */
    title: text("title"),
    /** Soft delete; PDPA erase still removes the row and its messages. */
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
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
        // FK cascade (0009): xoá chat theo quyền xoá dữ liệu phải xoá luôn PII trong vault.
        chatId: text("chat_id")
            .notNull()
            .references(() => chats.id, { onDelete: "cascade" }),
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
    scarcityEnabled: boolean("scarcity_enabled").notNull().default(true),
    /** false = trung tâm không học thử (0008). true = theo data tenant. */
    trialEnabled: boolean("trial_enabled").notNull().default(true),
    handoffKeywords: text("handoff_keywords").array().notNull().default([]),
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
        /** Lượt có số liệu không nguồn (0007, grounding.ts). */
        ungrounded: integer("ungrounded").notNull().default(0),
    },
    (t) => [primaryKey({ columns: [t.rootId, t.day] })],
);

/**
 * Sổ tiêu credit theo từng hành động (migration 0005, AI_ADDON_PRICING_PLAN §3.2).
 * usage_daily vẫn giữ nguyên cho dashboard; bảng này phục vụ tính tiền + điều tra.
 * `partnerId` ghi node widget thật dù ví credit gộp ở `rootId` — cấp/chặn ở root,
 * nhưng đo phải chi tiết, nếu không không ai trả lời được "chi nhánh nào tiêu hết".
 */
export const aiCreditEvents = pgTable(
    "ai_credit_events",
    {
        id: bigserial("id", { mode: "number" }).primaryKey(),
        rootId: integer("root_id").notNull(),
        partnerId: integer("partner_id").notNull(),
        chatId: text("chat_id").references(() => chats.id, { onDelete: "set null" }),
        /** Khớp `CreditPurpose` ở src/llm/credits.ts. */
        purpose: text("purpose").notNull(),
        credits: integer("credits").notNull(),
        topupCredits: integer("topup_credits").notNull().default(0),
        /** Giá vốn thật — đối chiếu bảng tra credit với thực tế (`creditDrift`). */
        costUsd: numeric("cost_usd", { precision: 12, scale: 6 }).notNull().default("0"),
        /** Ngày theo TIMEZONE TENANT, khớp `usage_daily.day`. Lệch là tổng tháng lệch. */
        day: date("day").notNull(),
        shape: jsonb("shape").$type<Record<string, unknown>>(),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    },
);

/**
 * Credit đang GIỮ cho các hành động đang chạy dở (migration 0006).
 *
 * Số dư thật = SUM(ai_credit_events) + SUM(reservation còn hạn). Không có bảng này
 * thì hai lượt song song cùng đọc thấy "còn đủ" rồi cùng chạy — phục vụ vượt phần
 * khách đã mua.
 *
 * `expiresAt` để lượt chết giữa chừng tự nhả chỗ: mọi phép cộng đều lọc
 * `expiresAt > now()`, nên hết hạn là ngừng chiếm chỗ NGAY, không chờ job dọn.
 */
export const aiCreditReservations = pgTable("ai_credit_reservations", {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    rootId: integer("root_id").notNull(),
    partnerId: integer("partner_id").notNull(),
    purpose: text("purpose").notNull(),
    /** Giữ theo TRẦN của hành động; phần thừa hoàn lại lúc commit. */
    credits: integer("credits").notNull(),
    topupCredits: integer("topup_credits").notNull().default(0),
    day: date("day").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// ── Phase 2: KB (pgvector) + feedback ────────────────────────────────────────
// kb_* chỉ tồn tại khi server có pgvector (migration 0003 gated) — kiểm `kbAvailable()` trước khi query.

export const kbDocuments = pgTable("kb_documents", {
    id: uuid("id").primaryKey().defaultRandom(),
    partnerId: integer("partner_id").notNull(),
    title: text("title").notNull(),
    fileName: text("file_name"),
    mime: text("mime"),
    size: integer("size"),
    status: text("status").notNull().default("PENDING"),
    error: text("error"),
    chunkCount: integer("chunk_count").notNull().default(0),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const kbChunks = pgTable("kb_chunks", {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    docId: uuid("doc_id")
        .notNull()
        .references(() => kbDocuments.id, { onDelete: "cascade" }),
    partnerId: integer("partner_id").notNull(),
    seq: integer("seq").notNull(),
    heading: text("heading"),
    content: text("content").notNull(),
    embedding: vector("embedding", { dimensions: 1024 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const embCache = pgTable("emb_cache", {
    sha256: text("sha256").primaryKey(),
    model: text("model").notNull(),
    embedding: vector("embedding", { dimensions: 1024 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const chatFeedback = pgTable("chat_feedback", {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    chatId: text("chat_id")
        .notNull()
        .references(() => chats.id, { onDelete: "cascade" }),
    messageId: bigint("message_id", { mode: "number" }),
    thumbs: text("thumbs").notNull(),
    comment: text("comment"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
