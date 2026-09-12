import { config } from "../config.js";
import { logger } from "../logger.js";
import { streamChat } from "../llm/gateway.js";
import { BeNotFound } from "../context/be-client.js";
import { buildTenantBlock } from "../context/tenant-block.js";
import { buildConsultantMessages, CONSULTANT_PROMPT_VERSION } from "../prompt/builder.js";
import { MetaStreamFilter, type MetaBlock } from "./meta.js";
import { demaskPii, maskPii } from "./pii.js";
import * as repo from "../repo/chats.js";

/**
 * consultant — 1 lượt chat (plan §5.1), độc lập transport (WS gọi vào đây).
 *
 * gate → mask PII → load chat/history → build messages → LLM stream → filter (de-mask + META)
 * → done{final_content} + resource{suggested_questions} → lưu DB (masked) + usage.
 *
 * Phase 0: chưa tools (Phase 1). Lỗi LLM/BE → câu fallback + resource handoff, không treo widget.
 */

export interface TurnRequest {
    partnerId: number;
    customerId: number;
    chatId: string;
    language: string;
    message: string;
    mode: "live" | "sandbox";
}

export type Frame =
    | { type: "chunk"; data: { token: string } }
    | { type: "resource"; data: { type: "suggested_questions"; questions: string[] } | { type: "handoff"; reason: string } | { type: "lead_captured"; lead_id: number } }
    | { type: "done"; data: { final_content: string } }
    | { type: "stop"; data: { stopped: true; stop_reason: string } };

export type Emit = (f: Frame) => void;

const FALLBACK: Record<string, string> = {
    vi: "Dạ em xin phép ghi nhận câu hỏi của anh/chị, nhân viên trung tâm sẽ liên hệ lại sớm nhất ạ.",
    en: "Thank you — I've noted your question and a staff member will get back to you shortly.",
    th: "ขอบคุณค่ะ ทางศูนย์ได้รับคำถามของคุณแล้ว เจ้าหน้าที่จะติดต่อกลับโดยเร็วที่สุดค่ะ",
    id: "Terima kasih — pertanyaan Anda sudah kami catat, staf kami akan segera menghubungi Anda.",
    ms: "Terima kasih — soalan anda telah dicatat, kakitangan kami akan menghubungi anda tidak lama lagi.",
    zh: "感谢您的提问，我们已记录，工作人员会尽快与您联系。",
};
const NOT_CONFIGURED: Record<string, string> = {
    vi: "Trợ lý AI của trung tâm này chưa được kích hoạt. Anh/chị vui lòng liên hệ trực tiếp trung tâm ạ.",
    en: "This center's AI assistant is not available yet. Please contact the center directly.",
};

function pickLang(requested: string, tenantLang: string | undefined): string {
    const l = (requested || "").toLowerCase().slice(0, 2);
    if (l && l !== "au") return l;
    return (tenantLang || "vi").toLowerCase().slice(0, 2);
}

function todayIn(tz: string | undefined): string {
    try {
        return new Intl.DateTimeFormat("en-CA", { timeZone: tz || "Asia/Ho_Chi_Minh" }).format(new Date());
    } catch {
        return new Date().toISOString().slice(0, 10);
    }
}

function emitFixed(emit: Emit, text: string, extra?: Frame) {
    emit({ type: "chunk", data: { token: text } });
    if (extra) emit(extra);
    emit({ type: "done", data: { final_content: text } });
}

export async function runTurn(req: TurnRequest, signal: AbortSignal, emit: Emit): Promise<void> {
    const t0 = Date.now();
    const lang = pickLang(req.language, undefined);

    // 1. Tenant block (gate partner tồn tại). BeNotFound → reply cố định.
    let tenant;
    try {
        tenant = await buildTenantBlock(req.partnerId, lang);
    } catch (e) {
        if (e instanceof BeNotFound) {
            emitFixed(emit, NOT_CONFIGURED[lang] ?? NOT_CONFIGURED.en!);
            return;
        }
        logger.error({ err: e, pid: req.partnerId }, "tenant block failed");
        emitFixed(emit, FALLBACK[lang] ?? FALLBACK.en!, { type: "resource", data: { type: "handoff", reason: "be_unavailable" } });
        return;
    }
    const tenantLang = pickLang(req.language, tenant.profile.lang);
    if (tenant.profile.aiEnabled === false) {
        emitFixed(emit, NOT_CONFIGURED[tenantLang] ?? NOT_CONFIGURED.en!);
        return;
    }
    const rootId = tenant.profile.rootTenantId ?? req.partnerId;

    // 2. Chat + history + PII.
    const chat = await repo.getOrCreateChat({ chatId: req.chatId, partnerId: req.partnerId, customerId: req.customerId, lang: tenantLang, mode: req.mode });
    const [history, piiMap, settings] = await Promise.all([
        repo.loadHistory(req.chatId, config.chat.historyWindow),
        repo.loadPiiMap(req.chatId),
        repo.getTenantSettings(rootId),
    ]);
    const { masked: userMasked, added } = maskPii(req.message, piiMap);
    for (const [k, v] of added) piiMap.set(k, v);
    await repo.savePiiRefs(req.chatId, added);

    const leadState = (chat.leadState ?? {}) as Record<string, unknown>;
    const messages = buildConsultantMessages({
        tenantLang,
        tone: settings?.tone,
        extraInstructions: settings?.extraInstructions,
        tenantBlock: tenant.text,
        history,
        leadState,
        today: todayIn(tenant.profile.timezone),
        turn: Math.floor(history.length / 2) + 1,
        userMessage: userMasked,
    });

    // 3. LLM stream → filter.
    const filter = new MetaStreamFilter((s) => demaskPii(s, piiMap));
    // Usage rỗng làm mặc định → lượt bị abort giữa chừng vẫn persist được phần đã có.
    let result = { usage: { promptTokens: 0, cachedTokens: 0, completionTokens: 0 }, costUsd: 0, ttftMs: null as number | null };
    try {
        result = await streamChat({
            purpose: "consultant",
            messages,
            signal,
            onToken: (tk) => {
                const out = filter.feed(tk);
                if (out) emit({ type: "chunk", data: { token: out } });
            },
        });
    } catch (e) {
        if (signal.aborted) {
            // WS layer đã gửi frame stop; lưu phần đã stream để history nhất quán.
            const f = filter.finish();
            await persist(f.visible, f.meta, f.metaRaw);
            return;
        }
        logger.error({ err: e, chatId: req.chatId }, "llm failed");
        emitFixed(emit, FALLBACK[tenantLang] ?? FALLBACK.en!, { type: "resource", data: { type: "handoff", reason: "llm_error" } });
        return;
    }
    const { visible, tail, meta, metaRaw } = filter.finish();
    if (signal.aborted) {
        await persist(visible, meta, metaRaw);
        return;
    }
    if (tail) emit({ type: "chunk", data: { token: tail } });

    // Persist TRƯỚC done: FE reload ngay sau done phải thấy history đủ (persist chỉ vài ms).
    await persist(visible, meta, metaRaw);
    const suggest = meta?.suggest?.length ? meta.suggest : tenant.suggested.slice(0, 3);
    emit({ type: "resource", data: { type: "suggested_questions", questions: suggest } });
    emit({ type: "done", data: { final_content: visible } });

    async function persist(visibleText: string, meta: MetaBlock | null, metaRaw: string) {
        const newLead = { ...leadState, ...(meta?.lead_state ?? {}) };
        // Lưu bản MASK (visibleAcc đã de-mask → mask lại bằng map để nhất quán).
        const assistantMasked = maskPii(visibleText, piiMap).masked;
        try {
            await repo.saveTurn({
                chatId: req.chatId,
                userContent: userMasked,
                assistantContent: assistantMasked,
                meta: meta ?? { raw: metaRaw },
                promptVersion: CONSULTANT_PROMPT_VERSION,
                usage: result.usage,
                costUsd: result.costUsd,
                latencyMs: Date.now() - t0,
                ttftMs: result.ttftMs,
                leadState: newLead,
                lastMessage: userMasked,
            });
            if (req.mode === "live") {
                await repo.bumpUsage({
                    rootId,
                    day: todayIn(tenant!.profile.timezone),
                    usage: result.usage,
                    costUsd: result.costUsd,
                    unanswered: meta?.answered === false,
                });
            }
        } catch (e) {
            logger.error({ err: e, chatId: req.chatId }, "persist turn failed");
        }
    }
}
