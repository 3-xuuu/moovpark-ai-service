import type { FastifyReply } from "fastify";
import { abandonSpend, reserveSpend, settleSpend, type SpendHandle } from "./gate.js";
import type { CreditPurpose } from "../llm/credits.js";
import { costUsd } from "../llm/cost.js";
import { beClient } from "../context/be-client.js";
import { logger } from "../logger.js";

/**
 * Lỗi mang sẵn mã HTTP + body cho client (vd 422 ACTIVITY_GENERATION_INVALID theo hợp đồng Moov App).
 * Dùng class riêng thay vì đọc `error.status`: lỗi SDK openai cũng có `status` (429/500 của nhà cung cấp),
 * chuyển thẳng mã đó cho BE sẽ khiến BE tưởng request của mình sai.
 */
export class AiActionError extends Error {
    readonly status: number;
    readonly body: unknown;
    constructor(status: number, body: unknown, message: string) {
        super(message);
        this.status = status;
        this.body = body;
    }
}

interface ChargedResult {
    model?: string;
    usage?: { promptTokens: number; completionTokens: number };
}

/**
 * Reserve → run → settle for a fixed-price, single-shot AI action.
 *
 * Same lifecycle as the hand-written routes (teacher-coaching, voice-notes):
 * 402 when the wallet cannot cover it, 503 when billing cannot be checked (fail closed),
 * release on failure or client abort so the tenant never pays for a result it did not get.
 * `shouldCharge` lets a route skip the charge when nothing billable ran (e.g. mock fallback).
 *
 * Returns undefined when a reply was already sent.
 */
export async function runCharged<T extends ChargedResult>(
    reply: FastifyReply,
    opts: {
        rootId: number;
        partnerId: number;
        purpose: CreditPurpose;
        credits: number;
        deadlineMs: number;
        shape?: Record<string, unknown>;
        shouldCharge?: (result: T) => boolean;
    },
    run: (signal: AbortSignal) => Promise<T>,
): Promise<T | undefined> {
    let today = new Date().toISOString().slice(0, 10);
    let spend: SpendHandle;
    try {
        const profile = await beClient.profile(opts.rootId);
        if (profile.timezone) today = new Intl.DateTimeFormat("en-CA", { timeZone: profile.timezone }).format(new Date());
        const gate = await reserveSpend({
            rootId: opts.rootId,
            partnerId: opts.partnerId,
            purpose: opts.purpose,
            today,
            profile,
            ceiling: opts.credits,
        });
        spend = gate.handle;
        if (!gate.allowed) {
            reply.code(402).send({ error: "insufficient_credits", limit: gate.limit, used: gate.used, unit: gate.unit });
            return undefined;
        }
    } catch (error) {
        logger.error({ err: (error as Error).message, rootId: opts.rootId, purpose: opts.purpose }, "credit gate failed");
        reply.code(503).send({ error: "billing_unavailable" });
        return undefined;
    }

    const clientGone = new AbortController();
    reply.raw.on("close", () => {
        if (!reply.raw.writableFinished) clientGone.abort();
    });
    const signal = AbortSignal.any([clientGone.signal, AbortSignal.timeout(opts.deadlineMs)]);
    try {
        const result = await run(signal);
        if (opts.shouldCharge && !opts.shouldCharge(result)) {
            await abandonSpend(spend);
            return result;
        }
        const usage = result.usage ?? { promptTokens: 0, completionTokens: 0 };
        await settleSpend(spend, {
            rootId: opts.rootId,
            partnerId: opts.partnerId,
            purpose: opts.purpose,
            credits: opts.credits,
            costUsd: costUsd({ promptTokens: usage.promptTokens, cachedTokens: 0, completionTokens: usage.completionTokens }),
            day: today,
            shape: { model: result.model, ...opts.shape },
        });
        return result;
    } catch (error) {
        await abandonSpend(spend);
        logger.error({ err: (error as Error).message, purpose: opts.purpose }, "charged AI action failed");
        if (error instanceof AiActionError) reply.code(error.status).send(error.body);
        else reply.code(502).send({ error: (error as Error).message });
        return undefined;
    }
}
