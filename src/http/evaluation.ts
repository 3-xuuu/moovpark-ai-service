import type { FastifyInstance } from "fastify";
import { Value } from "@sinclair/typebox/value";
import { requireServiceKey } from "./auth.js";
import { DraftRequest, generateReportDraft, type DraftRequestT } from "../evaluation/report-draft.js";
import { SkillMappingRequest, suggestSkillMappings, type SkillMappingRequestT } from "../evaluation/skill-mapping.js";
import { GrowthProfileRequest, generateGrowthProfile, type GrowthProfileRequestT } from "../evaluation/growth-profile.js";
import { ChurnExplanationRequest, generateChurnExplanation, validateChurnExplanationInput, type ChurnExplanationRequestT } from "../evaluation/churn-explanation.js";
import { SatisfactionClassificationRequest, classifySatisfaction, validateSatisfactionInput, type SatisfactionClassificationRequestT } from "../evaluation/satisfaction-classification.js";
import { SatisfactionSummaryRequest, generateSatisfactionSummary, type SatisfactionSummaryRequestT } from "../evaluation/satisfaction-summary.js";
import { TeacherCoachingRequest, generateTeacherCoaching, validateTeacherCoachingInput, type TeacherCoachingRequestT } from "../evaluation/teacher-coaching.js";
import { VoiceNotesRequest, generateVoiceNotes, type VoiceNotesRequestT } from "../evaluation/voice-notes.js";
import { ExecutiveWeeklySummaryRequest, generateExecutiveWeeklySummary, type ExecutiveWeeklySummaryRequestT } from "../evaluation/executive-weekly-summary.js";
import { SalesMessageDraftRequest, generateSalesMessageDraft, type SalesMessageDraftRequestT } from "../evaluation/sales-message-draft.js";
import { abandonSpend, reserveSpend, settleSpend, type SpendHandle } from "../billing/gate.js";
import { creditsForChurnExplanation, creditsForGrowthProfile, creditsForReportDraft, creditsForSatisfactionClassification, creditsForSatisfactionSummary, creditsForTeacherCoaching, creditsForVoiceNotes, creditsForSkillMapping, creditsForExecutiveSummary, creditsForSalesMessageDraft } from "../llm/credits.js";
import { runCharged } from "../billing/charged.js";
import { costUsd } from "../llm/cost.js";
import { beClient } from "../context/be-client.js";
import { logger } from "../logger.js";
import { config } from "../config.js";
import { listSatisfactionFeedback } from "../repo/feedback.js";

/**
 * POST /api/evaluation/report-draft (BE gọi, gate service-key — plan §7.1).
 * Body = DraftRequest; trả {comment, strengths, improvements, next_steps}.
 * Timeout phía BE 30s; ở đây LLM timeout theo config (20s) + retry 1.
 *
 * Tính credit (AI_ADDON_PRICING_PLAN §2): đây là hành động ĐẮT NHẤT trong rate card,
 * nên trước đó nó chạy hoàn toàn miễn phí là lỗ hổng doanh thu lớn nhất còn lại.
 */
export function registerEvaluationRoutes(app: FastifyInstance) {
    app.post<{ Body: unknown }>("/api/evaluation/sales-message-draft", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        if (!Value.Check(SalesMessageDraftRequest, req.body)) return reply.code(400).send({ error: "invalid body" });
        const input = req.body as SalesMessageDraftRequestT;
        return runCharged(reply, {
            rootId: input.root_id, partnerId: input.partner_id, purpose: "sales_message_draft",
            credits: creditsForSalesMessageDraft(), deadlineMs: config.chat.reportDraftDeadlineMs,
            shape: { leadId: input.lead_id },
        }, (signal) => generateSalesMessageDraft(input, signal));
    });
    app.post<{ Body: unknown }>("/api/evaluation/executive-weekly-summary", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        if (!Value.Check(ExecutiveWeeklySummaryRequest, req.body)) return reply.code(400).send({ error: "invalid body" });
        const input = req.body as ExecutiveWeeklySummaryRequestT;
        return runCharged(reply, {
            rootId: input.root_id, partnerId: input.partner_id, purpose: "executive_summary",
            credits: creditsForExecutiveSummary(), deadlineMs: config.chat.reportDraftDeadlineMs,
            shape: { weekStart: input.week_start },
        }, (signal) => generateExecutiveWeeklySummary(input, signal));
    });
    app.post<{ Body: unknown }>("/api/evaluation/voice-notes", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        if (!Value.Check(VoiceNotesRequest, req.body)) return reply.code(400).send({ error: "invalid body" });
        const input = req.body as VoiceNotesRequestT;
        let spend: SpendHandle;
        const today = new Date().toISOString().slice(0, 10);
        try {
            const profile = await beClient.profile(input.root_id);
            const gate = await reserveSpend({ rootId: input.root_id, partnerId: input.partner_id, purpose: "voice_notes", today, profile, ceiling: creditsForVoiceNotes() });
            spend = gate.handle;
            if (!gate.allowed) return reply.code(402).send({ error: "insufficient_credits", limit: gate.limit, used: gate.used, unit: gate.unit });
        } catch { return reply.code(503).send({ error: "billing_unavailable" }); }
        try {
            const result = await generateVoiceNotes(input, AbortSignal.timeout(config.chat.reportDraftDeadlineMs));
            await settleSpend(spend, { rootId: input.root_id, partnerId: input.partner_id, purpose: "voice_notes", credits: creditsForVoiceNotes(), costUsd: costUsd({ promptTokens: result.usage.promptTokens, cachedTokens: 0, completionTokens: result.usage.completionTokens }), day: today, shape: { sessionId: input.session_id } });
            return result;
        } catch (error) { await abandonSpend(spend); return reply.code(502).send({ error: (error as Error).message }); }
    });
    app.post<{ Body: unknown }>("/api/evaluation/teacher-coaching", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        if (!Value.Check(TeacherCoachingRequest, req.body)) {
            const errors = [...Value.Errors(TeacherCoachingRequest, req.body)].slice(0, 5)
                .map((error) => `${error.path}: ${error.message}`);
            return reply.code(400).send({ error: "invalid body", details: errors });
        }
        const input = req.body as TeacherCoachingRequestT;
        const inputIssue = validateTeacherCoachingInput(input);
        if (inputIssue) return reply.code(400).send({ error: "invalid body", details: [inputIssue] });

        let today = new Date().toISOString().slice(0, 10);
        let spend: SpendHandle;
        try {
            const profile = await beClient.profile(input.root_id);
            if (profile.timezone) today = new Intl.DateTimeFormat("en-CA", { timeZone: profile.timezone }).format(new Date());
            const gate = await reserveSpend({
                rootId: input.root_id,
                partnerId: input.partner_id,
                purpose: "teacher_coaching",
                today,
                profile,
                ceiling: creditsForTeacherCoaching(),
            });
            spend = gate.handle;
            if (!gate.allowed) return reply.code(402).send({ error: "insufficient_credits", limit: gate.limit, used: gate.used, unit: gate.unit });
        } catch (error) {
            logger.error({ err: (error as Error).message, rootId: input.root_id }, "teacher-coaching credit gate failed");
            return reply.code(503).send({ error: "billing_unavailable" });
        }

        const clientGone = new AbortController();
        reply.raw.on("close", () => {
            if (!reply.raw.writableFinished) clientGone.abort();
        });
        const signal = AbortSignal.any([
            clientGone.signal,
            AbortSignal.timeout(config.chat.teacherCoachingDeadlineMs),
        ]);
        try {
            const result = await generateTeacherCoaching(input, signal);
            await settleSpend(spend, {
                rootId: input.root_id,
                partnerId: input.partner_id,
                purpose: "teacher_coaching",
                credits: creditsForTeacherCoaching(),
                costUsd: costUsd({ promptTokens: result.usage.promptTokens, cachedTokens: 0, completionTokens: result.usage.completionTokens }),
                day: today,
                shape: { model: result.model, teacherId: input.teacher_id, month: input.month },
            });
            const { usage, model, ...coaching } = result;
            return { ...coaching, model, usage };
        } catch (error) {
            await abandonSpend(spend);
            logger.error({ err: (error as Error).message }, "teacher-coaching failed");
            return reply.code(502).send({ error: (error as Error).message });
        }
    });

    app.post<{ Body: unknown }>("/api/evaluation/satisfaction-summary", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        if (!Value.Check(SatisfactionSummaryRequest, req.body)) return reply.code(400).send({ error: "invalid body" });
        const input = req.body as SatisfactionSummaryRequestT;
        let today = new Date().toISOString().slice(0, 10);
        let spend: SpendHandle;
        try {
            const profile = await beClient.profile(input.root_id);
            if (profile.timezone) today = new Intl.DateTimeFormat("en-CA", { timeZone: profile.timezone }).format(new Date());
            const gate = await reserveSpend({ rootId: input.root_id, partnerId: input.partner_id, purpose: "satisfaction_summary", today, profile, ceiling: creditsForSatisfactionSummary() });
            spend = gate.handle;
            if (!gate.allowed) return reply.code(402).send({ error: "insufficient_credits", limit: gate.limit, used: gate.used, unit: gate.unit });
        } catch (error) {
            logger.error({ err: (error as Error).message, rootId: input.root_id }, "satisfaction-summary credit gate failed");
            return reply.code(503).send({ error: "billing_unavailable" });
        }
        try {
            const result = await generateSatisfactionSummary(input, AbortSignal.timeout(config.chat.satisfactionSummaryDeadlineMs));
            await settleSpend(spend, { rootId: input.root_id, partnerId: input.partner_id, purpose: "satisfaction_summary", credits: creditsForSatisfactionSummary(), costUsd: costUsd({ promptTokens: result.usage.promptTokens, cachedTokens: 0, completionTokens: result.usage.completionTokens }), day: today, shape: { model: result.model, month: input.month, exampleCount: input.examples.length } });
            return result;
        } catch (error) {
            await abandonSpend(spend);
            return reply.code(502).send({ error: (error as Error).message });
        }
    });

    app.get<{ Querystring: { root_id?: string; partner_ids?: string; from?: string; limit?: string; after_id?: string } }>(
        "/api/evaluation/satisfaction-feedback",
        async (req, reply) => {
            if (!requireServiceKey(req, reply)) return;
            const rootId = Number(req.query.root_id);
            const from = req.query.from ? new Date(req.query.from) : new Date(Date.now() - 30 * 86_400_000);
            const limit = req.query.limit == null ? 200 : Number(req.query.limit);
            const afterId = req.query.after_id == null ? undefined : Number(req.query.after_id);
            const partnerIds = req.query.partner_ids?.split(",").filter(Boolean).map(Number);
            if (!Number.isInteger(rootId) || rootId <= 0 || Number.isNaN(from.getTime())
                || !Number.isInteger(limit) || limit < 1 || limit > 200
                || (afterId !== undefined && (!Number.isInteger(afterId) || afterId < 0))
                || partnerIds?.some((id) => !Number.isInteger(id) || id <= 0)) {
                return reply.code(400).send({ error: "invalid query" });
            }
            const items = await listSatisfactionFeedback({ rootId, partnerIds, from, limit, afterId });
            return { items };
        },
    );

    app.post<{ Body: unknown }>("/api/evaluation/satisfaction-classification", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        if (!Value.Check(SatisfactionClassificationRequest, req.body)) {
            const errors = [...Value.Errors(SatisfactionClassificationRequest, req.body)].slice(0, 5)
                .map((error) => `${error.path}: ${error.message}`);
            return reply.code(400).send({ error: "invalid body", details: errors });
        }
        const input = req.body as SatisfactionClassificationRequestT;
        const inputIssue = validateSatisfactionInput(input);
        if (inputIssue) return reply.code(400).send({ error: "invalid body", details: [inputIssue] });

        const rootId = input.root_id;
        const partnerId = input.partner_id;
        if (rootId === undefined || partnerId === undefined) {
            return reply.code(400).send({ error: "root_id and partner_id are required for billing" });
        }
        let today = new Date().toISOString().slice(0, 10);
        let spend: SpendHandle;
        try {
            const profile = await beClient.profile(rootId);
            if (profile.timezone) {
                today = new Intl.DateTimeFormat("en-CA", { timeZone: profile.timezone }).format(new Date());
            }
            const gate = await reserveSpend({
                rootId,
                partnerId,
                purpose: "satisfaction_classification",
                today,
                profile,
                ceiling: creditsForSatisfactionClassification(),
            });
            spend = gate.handle;
            if (!gate.allowed) {
                return reply.code(402).send({
                    error: "insufficient_credits", limit: gate.limit, used: gate.used, unit: gate.unit,
                });
            }
        } catch (error) {
            logger.error({ err: (error as Error).message, rootId }, "satisfaction-classification credit gate failed");
            return reply.code(503).send({ error: "billing_unavailable" });
        }

        const clientGone = new AbortController();
        reply.raw.on("close", () => {
            if (!reply.raw.writableFinished) clientGone.abort();
        });
        const signal = AbortSignal.any([
            clientGone.signal,
            AbortSignal.timeout(config.chat.satisfactionClassificationDeadlineMs),
        ]);
        try {
            const result = await classifySatisfaction(input, signal);
            await settleSpend(spend, {
                rootId,
                partnerId,
                purpose: "satisfaction_classification",
                credits: creditsForSatisfactionClassification(),
                costUsd: costUsd({
                    promptTokens: result.usage.promptTokens,
                    cachedTokens: 0,
                    completionTokens: result.usage.completionTokens,
                }),
                day: today,
                shape: {
                    model: result.model,
                    promptTokens: result.usage.promptTokens,
                    completionTokens: result.usage.completionTokens,
                    itemCount: input.items.length,
                },
            });
            const { usage, model, ...classification } = result;
            return { ...classification, model, usage };
        } catch (error) {
            await abandonSpend(spend);
            logger.error({ err: (error as Error).message }, "satisfaction-classification failed");
            return reply.code(502).send({ error: (error as Error).message });
        }
    });

    app.post<{ Body: unknown }>("/api/evaluation/churn-explanation", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        if (!Value.Check(ChurnExplanationRequest, req.body)) {
            const errors = [...Value.Errors(ChurnExplanationRequest, req.body)].slice(0, 5)
                .map((error) => `${error.path}: ${error.message}`);
            return reply.code(400).send({ error: "invalid body", details: errors });
        }

        const input = req.body as ChurnExplanationRequestT;
        const inputIssue = validateChurnExplanationInput(input);
        if (inputIssue) return reply.code(400).send({ error: "invalid body", details: [inputIssue] });

        const rootId = input.root_id;
        const partnerId = input.partner_id ?? rootId;
        let today = new Date().toISOString().slice(0, 10);
        let spend: SpendHandle = null;
        if (rootId !== undefined) {
            try {
                const profile = await beClient.profile(rootId);
                if (profile.timezone) {
                    today = new Intl.DateTimeFormat("en-CA", { timeZone: profile.timezone }).format(new Date());
                }
                const gate = await reserveSpend({
                    rootId,
                    partnerId: partnerId ?? rootId,
                    purpose: "churn_explanation",
                    today,
                    profile,
                    ceiling: creditsForChurnExplanation(),
                });
                spend = gate.handle;
                if (!gate.allowed) {
                    return reply.code(402).send({
                        error: "insufficient_credits",
                        limit: gate.limit,
                        used: gate.used,
                        unit: gate.unit,
                    });
                }
            } catch (error) {
                logger.error({ err: (error as Error).message, rootId }, "churn-explanation credit gate failed");
                return reply.code(503).send({ error: "billing_unavailable" });
            }
        } else {
            logger.warn("churn explanation không có root_id — chạy nhưng KHÔNG tính credit");
        }

        const clientGone = new AbortController();
        reply.raw.on("close", () => {
            if (!reply.raw.writableFinished) clientGone.abort();
        });
        const signal = AbortSignal.any([
            clientGone.signal,
            AbortSignal.timeout(config.chat.churnExplanationDeadlineMs),
        ]);
        try {
            const result = await generateChurnExplanation(input, signal);
            if (rootId !== undefined) {
                await settleSpend(spend, {
                    rootId,
                    partnerId: partnerId ?? rootId,
                    purpose: "churn_explanation",
                    credits: creditsForChurnExplanation(),
                    costUsd: costUsd({
                        promptTokens: result.usage.promptTokens,
                        cachedTokens: 0,
                        completionTokens: result.usage.completionTokens,
                    }),
                    day: today,
                    shape: {
                        model: result.model,
                        promptTokens: result.usage.promptTokens,
                        completionTokens: result.usage.completionTokens,
                        signalCount: input.signals.length,
                    },
                });
            }
            const { usage, model, ...explanation } = result;
            return { ...explanation, model, usage };
        } catch (error) {
            await abandonSpend(spend);
            logger.error({ err: (error as Error).message }, "churn-explanation failed");
            return reply.code(502).send({ error: (error as Error).message });
        }
    });

    app.post<{ Body: unknown }>("/api/evaluation/growth-profile", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        if (!Value.Check(GrowthProfileRequest, req.body)) {
            const errors = [...Value.Errors(GrowthProfileRequest, req.body)].slice(0, 5)
                .map((e) => `${e.path}: ${e.message}`);
            return reply.code(400).send({ error: "invalid body", details: errors });
        }

        const input = req.body as GrowthProfileRequestT;
        const rootId = input.root_id;
        const partnerId = input.partner_id ?? rootId;
        if (rootId === undefined) {
            logger.warn("growth profile không có root_id — chạy nhưng KHÔNG tính credit");
        }

        let today = new Date().toISOString().slice(0, 10);
        let spend: SpendHandle = null;
        if (rootId !== undefined) {
            try {
                const profile = await beClient.profile(rootId);
                if (profile.timezone) {
                    today = new Intl.DateTimeFormat("en-CA", { timeZone: profile.timezone }).format(new Date());
                }
                const gate = await reserveSpend({
                    rootId,
                    partnerId: partnerId ?? rootId,
                    purpose: "growth_profile",
                    today,
                    profile,
                    ceiling: creditsForGrowthProfile(),
                });
                spend = gate.handle;
                if (!gate.allowed) {
                    return reply.code(402).send({
                        error: "insufficient_credits",
                        limit: gate.limit,
                        used: gate.used,
                        unit: gate.unit,
                    });
                }
            } catch (error) {
                logger.warn({ err: (error as Error).message, rootId }, "không kiểm được credit — vẫn cho chạy growth profile");
            }
        }

        const clientGone = new AbortController();
        reply.raw.on("close", () => {
            if (!reply.raw.writableFinished) clientGone.abort();
        });
        const signal = AbortSignal.any([
            clientGone.signal,
            AbortSignal.timeout(config.chat.growthProfileDeadlineMs),
        ]);
        try {
            const result = await generateGrowthProfile(input, signal);
            if (rootId !== undefined) {
                await settleSpend(spend, {
                    rootId,
                    partnerId: partnerId ?? rootId,
                    purpose: "growth_profile",
                    credits: creditsForGrowthProfile(),
                    costUsd: costUsd({
                        promptTokens: result.usage.promptTokens,
                        cachedTokens: 0,
                        completionTokens: result.usage.completionTokens,
                    }),
                    day: today,
                    shape: {
                        model: result.model,
                        promptTokens: result.usage.promptTokens,
                        completionTokens: result.usage.completionTokens,
                    },
                });
            }
            const { usage, model, ...profile } = result;
            return { ...profile, model, usage };
        } catch (error) {
            await abandonSpend(spend);
            logger.error({ err: (error as Error).message }, "growth-profile failed");
            return reply.code(502).send({ error: (error as Error).message });
        }
    });

    app.post<{ Body: unknown }>("/api/evaluation/skill-mapping", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        if (!Value.Check(SkillMappingRequest, req.body)) {
            const errs = [...Value.Errors(SkillMappingRequest, req.body)].slice(0, 3)
                .map((e) => `${e.path}: ${e.message}`);
            return reply.code(400).send({ error: "invalid body", details: errs });
        }
        const input = req.body as SkillMappingRequestT;
        const result = await runCharged(reply, {
            rootId: input.root_id, partnerId: input.partner_id, purpose: "skill_mapping",
            credits: creditsForSkillMapping(), deadlineMs: config.chat.reportDraftDeadlineMs,
            shape: { sections: input.sections.length },
        }, (signal) => suggestSkillMappings(input, signal));
        if (!result) return;
        return { suggestions: result.suggestions, model: result.model, usage: result.usage };
    });

    app.post<{ Body: unknown }>("/api/evaluation/report-draft", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        const body = req.body;
        if (!Value.Check(DraftRequest, body)) {
            const errs = [...Value.Errors(DraftRequest, body)].slice(0, 3).map((e) => `${e.path}: ${e.message}`);
            return reply.code(400).send({ error: "invalid body", details: errs });
        }
        const input = body as DraftRequestT;
        const rootId = input.root_id;
        const partnerId = input.partner_id ?? rootId;

        // BE cũ chưa gửi danh tính → vẫn chạy (không chặn giáo viên vì lệch deploy),
        // nhưng KHÔNG tính tiền được. Log warn để cửa sổ đó không âm thầm kéo dài.
        if (rootId === undefined) {
            logger.warn("report draft không có root_id — chạy nhưng KHÔNG tính credit (BE chưa gửi danh tính)");
        }

        // Ngày theo timezone tenant, khớp `day` của sổ. Lỗi lấy profile không được
        // chặn bản nháp: mất tiền 1 lượt còn hơn chặn việc giáo viên đang làm.
        let today = new Date().toISOString().slice(0, 10);
        let spend: SpendHandle = null;
        if (rootId !== undefined) {
            try {
                const p = await beClient.profile(rootId);
                if (p.timezone) {
                    today = new Intl.DateTimeFormat("en-CA", { timeZone: p.timezone }).format(new Date());
                }
                // Giữ ĐÚNG giá nháp báo cáo (cố định, không phụ thuộc cache/RAG như
                // chat) → commit luôn bằng phần đã giữ, không có phần thừa để hoàn.
                const gate = await reserveSpend({
                    rootId,
                    partnerId: partnerId ?? rootId,
                    purpose: "report_draft",
                    today,
                    profile: p,
                    ceiling: creditsForReportDraft(),
                });
                spend = gate.handle;
                if (!gate.allowed) {
                    // 402 chứ không phải 502: BE phân biệt được "hết credit" với "AI hỏng"
                    // để hiện đúng thông báo cho giáo viên thay vì báo lỗi hệ thống.
                    return reply.code(402).send({
                        error: "insufficient_credits",
                        limit: gate.limit,
                        used: gate.used,
                        unit: gate.unit,
                    });
                }
            } catch (e) {
                logger.warn({ err: (e as Error).message, rootId }, "không kiểm được credit — vẫn cho chạy nháp");
            }
        }

        // Hủy khi BE đã bỏ đi (đóng kết nối trước khi có phản hồi) hoặc quá hạn tổng: chạy tiếp là
        // giáo viên thấy lỗi mà ví vẫn bị trừ 4 credit (review 2026-09-25 P1-9). Hủy → nhánh catch
        // bên dưới nhả chỗ, không tính tiền.
        const clientGone = new AbortController();
        reply.raw.on("close", () => {
            if (!reply.raw.writableFinished) clientGone.abort();
        });
        const signal = AbortSignal.any([clientGone.signal, AbortSignal.timeout(config.chat.reportDraftDeadlineMs)]);

        try {
            const r = await generateReportDraft(input, signal);
            if (rootId !== undefined) {
                const credits = creditsForReportDraft();
                await settleSpend(spend, {
                    rootId,
                    partnerId: partnerId ?? rootId,
                    purpose: "report_draft",
                    credits,
                    // generateReportDraft không trả cachedTokens (không cache prompt
                    // evaluation) → 0, và đó là giá vốn ĐÚNG chứ không phải thiếu số.
                    costUsd: costUsd({ promptTokens: r.usage.promptTokens, cachedTokens: 0, completionTokens: r.usage.completionTokens }),
                    day: today,
                    shape: { model: r.model, promptTokens: r.usage.promptTokens, completionTokens: r.usage.completionTokens },
                });
            }
            return { comment: r.comment, strengths: r.strengths, improvements: r.improvements, next_steps: r.next_steps, model: r.model, usage: r.usage };
        } catch (e) {
            // Nháp hỏng → nhả chỗ: khách không bị tính tiền cho thứ không chạy được.
            await abandonSpend(spend);
            logger.error({ err: (e as Error).message }, "report draft failed");
            return reply.code(502).send({ error: (e as Error).message });
        }
    });
}
