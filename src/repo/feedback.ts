import { and, asc, eq, gte, inArray } from "drizzle-orm";
import { maskPii } from "../chat/pii.js";
import { db } from "../db/client.js";
import { chatFeedback, chats } from "../db/schema.js";

const scrub = (value: string | null): string | null => value == null ? null : maskPii(value).masked
    .replace(/<(PHONE|EMAIL)_\d+>/g, (_match, kind: string) => kind === "PHONE" ? "[phone]" : "[email]");

/** Server-to-server export. Scope is always rooted by chats.root_id and optionally narrowed by partner ids. */
export async function listSatisfactionFeedback(input: {
    rootId: number;
    partnerIds?: number[];
    from: Date;
    limit: number;
}) {
    const scope = [eq(chats.rootId, input.rootId), gte(chatFeedback.createdAt, input.from)];
    if (input.partnerIds?.length) scope.push(inArray(chats.partnerId, input.partnerIds));
    const rows = await db.select({
        id: chatFeedback.id,
        partnerId: chats.partnerId,
        lang: chats.lang,
        thumbs: chatFeedback.thumbs,
        comment: chatFeedback.comment,
        createdAt: chatFeedback.createdAt,
    }).from(chatFeedback).innerJoin(chats, eq(chatFeedback.chatId, chats.id))
        .where(and(...scope)).orderBy(asc(chatFeedback.id)).limit(input.limit);
    return rows.map((row) => ({ ...row, comment: scrub(row.comment) }));
}
