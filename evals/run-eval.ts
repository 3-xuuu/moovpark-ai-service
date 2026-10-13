/**
 * npm run eval — chạy bộ golden (evals/consultant.golden.jsonl) qua pipeline THẬT
 * (LLM live, tốn tiền ~$0.05/lần) với fake BE làm tenant fixture. In pass rate + tokens + cache hit.
 * Ghi score vào prompts/CHANGELOG.md mỗi lần đổi prompt.
 *
 * Chạy: LLM_MODE=live DASHSCOPE_API_KEY=... npm run eval   (DATABASE_URL trỏ DB dev/test)
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import { startFakeBe } from "../test/fake-be.js";

interface Case {
    id: string;
    lang: string;
    history: { role: "user" | "assistant"; content: string }[];
    message: string;
    expect: {
        must_contain?: string[];
        must_contain_any?: string[];
        must_not_contain?: string[];
        must_not_match?: string;
        /** Regex PHẢI khớp (vd. reply phải có dấu tiếng Việt). */
        must_match?: string;
        ends_with_question?: boolean;
        lead_state_after?: Record<string, unknown>;
        /** true → server phải đã gọi request_handoff lượt này (chat.handoffAt set), bất kể model có gọi tool hay không (P2 2026-09-17: DEFAULT_HANDOFF_KEYWORDS). */
        handoff_requested?: boolean;
        /** Tool PHẢI được gọi trong lượt này (đọc messages.tool_calls). Dùng cho luồng học thử: get_trial_slots / book_trial. */
        tools_called?: string[];
        /** Tool KHÔNG được gọi (vd. PH đăng nhập / trung tâm tắt học thử không có tool học thử). */
        tools_not_called?: string[];
    };
    /** "parent-token" → chạy PARENT MODE qua fake BE /api/app/ai-context/me (con Bin 5 tuổi, 1 buổi hôm nay 2026-09-15). */
    auth_token?: string;
    /** Tenant fixture (fake-be): 12 mặc định, 13 = không có FAQ học thử. */
    partner_id?: number;
    /** tenant_settings ghi trước lượt (vd. { trialEnabled: false }); reset sau case. */
    settings?: { trialEnabled?: boolean; scarcityEnabled?: boolean; extraInstructions?: string | null };
}

const be = await startFakeBe();
process.env.BE_BASE_URL = be.url;
const { runTurn, endsWithQuestion } = await import("../src/chat/consultant.js");
const repo = await import("../src/repo/chats.js");
const { sql } = await import("../src/db/client.js");

const cases = readFileSync(new URL("./consultant.golden.jsonl", import.meta.url), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Case)
    // EVAL_ONLY=id1,id2 → chỉ chạy các case này (đo lại case flaky nhiều lần cho rẻ).
    .filter((c) => !process.env.EVAL_ONLY || process.env.EVAL_ONLY.split(",").includes(c.id));
const runPrefix = `eval-${Date.now()}`;

let pass = 0;
// Lượt có số liệu không nguồn (src/chat/grounding.ts) — "hallucination rate" plan §16.6. Đang ĐO, không tính fail.
let suspects = 0;
const rows: string[] = [];
for (const c of cases) {
    const chatId = `${runPrefix}-${c.id}`;
    // Seed history thẳng vào DB để prompt có ngữ cảnh.
    const pid = c.partner_id ?? 12;
    await repo.getOrCreateChat({ chatId, partnerId: pid, rootId: pid, customerId: 1, lang: c.lang, mode: "sandbox" });
    for (let i = 0; i + 1 < c.history.length; i += 2) {
        await repo.saveTurn({
            chatId, userContent: c.history[i]!.content, assistantContent: c.history[i + 1]!.content, meta: null,
            promptVersion: "seed", usage: { promptTokens: 0, cachedTokens: 0, completionTokens: 0 }, costUsd: 0,
            latencyMs: 0, ttftMs: null, leadState: {}, lastMessage: c.history[i]!.content,
        });
    }
    if (c.settings) {
        await sql`INSERT INTO tenant_settings (partner_id, trial_enabled, scarcity_enabled, extra_instructions)
            VALUES (${pid}, ${c.settings.trialEnabled !== false}, ${c.settings.scarcityEnabled !== false}, ${c.settings.extraInstructions ?? null})
            ON CONFLICT (partner_id) DO UPDATE SET trial_enabled = EXCLUDED.trial_enabled, scarcity_enabled = EXCLUDED.scarcity_enabled, extra_instructions = EXCLUDED.extra_instructions`;
    }
    let final = "";
    await runTurn(
        { partnerId: pid, customerId: 1, chatId, language: c.lang, message: c.message, mode: "sandbox", authToken: c.auth_token },
        new AbortController().signal,
        (f) => { if (f.type === "done") final = f.data.final_content; },
    );
    if (c.settings) await sql`DELETE FROM tenant_settings WHERE partner_id = ${pid}`;
    const chat = await repo.getChat(chatId);
    const lastMeta = (await sql`SELECT meta FROM messages WHERE chat_id = ${chatId} AND role = 'assistant' ORDER BY id DESC LIMIT 1`)[0]?.meta as
        | { ungrounded_numbers?: string[] }
        | null;
    const ungrounded = lastMeta?.ungrounded_numbers ?? [];
    const toolRow = (await sql`SELECT tool_calls FROM messages WHERE chat_id = ${chatId} AND role = 'assistant' ORDER BY id DESC LIMIT 1`)[0];
    const toolsUsed = ((toolRow?.tool_calls as { name: string }[] | null) ?? []).map((t) => t.name);
    if (ungrounded.length) suspects++;
    const fails: string[] = [];
    const e = c.expect;
    for (const s of e.must_contain ?? []) if (!final.includes(s)) fails.push(`missing "${s}"`);
    if (e.must_contain_any && !e.must_contain_any.some((s) => final.includes(s))) fails.push(`none of ${e.must_contain_any.join("|")}`);
    for (const s of e.must_not_contain ?? []) if (final.includes(s)) fails.push(`contains "${s}"`);
    if (e.must_not_match && new RegExp(e.must_not_match).test(final)) fails.push(`matches /${e.must_not_match}/`);
    if (e.must_match && !new RegExp(e.must_match).test(final)) fails.push(`does not match /${e.must_match}/`);
    // Cùng tiêu chí với server (ensureClosingQuestion): chấp nhận đuôi markdown/emoji/ngoặc ("...không?**",
    // "...? 😊") và câu hỏi tiếng Thái/Trung không có "?" — lệch tiêu chí là eval báo fail oan.
    if (e.ends_with_question && !endsWithQuestion(final)) fails.push("no closing question");
    for (const [k, v] of Object.entries(e.lead_state_after ?? {})) {
        if ((chat?.leadState as Record<string, unknown>)?.[k] !== v) fails.push(`lead_state.${k} != ${v}`);
    }
    // "book_trial(auto)" (server đặt thay model) và "get_trial_slots(prefetch)" tính là đã dùng tool đó.
    const used = (t: string) => toolsUsed.some((n) => n === t || n.startsWith(`${t}(`));
    for (const t of e.tools_called ?? []) if (!used(t)) fails.push(`tool ${t} was not called (called: ${toolsUsed.join(",") || "none"})`);
    for (const t of e.tools_not_called ?? []) if (used(t)) fails.push(`tool ${t} must not be called`);
    if (e.handoff_requested !== undefined && !!chat?.handoffAt !== e.handoff_requested) {
        fails.push(`handoff_requested expected ${e.handoff_requested}, got ${!!chat?.handoffAt}`);
    }
    if (fails.length === 0) pass++;
    const warn = ungrounded.length ? ` ⚠ ungrounded: ${ungrounded.join(", ")}` : "";
    rows.push(`${fails.length ? "✗" : "✓"} ${c.id}${fails.length ? " — " + fails.join("; ") : ""}${warn}\n    ${final.replace(/\n/g, " ").slice(0, 160)}`);
}

const usage = await sql`SELECT COUNT(*)::int n, AVG(tokens_in)::int tin, AVG(cached_tokens)::int cached, AVG(tokens_out)::int tout,
    AVG(latency_ms)::int ms, SUM(cost_usd)::numeric cost,
    COUNT(*) FILTER (WHERE tool_calls::text LIKE '%meta_extract%')::int fb FROM messages WHERE role='assistant' AND chat_id LIKE ${runPrefix + '-%'} AND prompt_version <> 'seed'`;
console.log(rows.join("\n"));
const avgCost = Number(usage[0]!.cost ?? 0) / Math.max(1, Number(usage[0]!.n ?? cases.length));
const cachePct = Number(usage[0]!.tin) > 0 ? Math.round(Number(usage[0]!.cached) * 1000 / Number(usage[0]!.tin)) / 10 : 0;
console.log(`\nPASS ${pass}/${cases.length}  hallucination-suspect ${suspects}/${cases.length}  avg in=${usage[0]!.tin} cached=${usage[0]!.cached} (${cachePct}%) out=${usage[0]!.tout} latency=${usage[0]!.ms}ms  cost=${usage[0]!.cost} avgCost=${avgCost.toFixed(6)}  meta-fallback=${usage[0]!.fb}/${usage[0]!.n}`);
await sql`DELETE FROM chats WHERE id LIKE ${runPrefix + '-%'}`;
await sql.end();
await be.close();
process.exit(pass === cases.length ? 0 : 1);
