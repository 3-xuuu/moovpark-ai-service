import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { streamChat } from "../llm/gateway.js";
import { logger } from "../logger.js";
import { EXECUTIVE_WEEKLY_SUMMARY_PROMPT } from "../prompt/builder.js";

const Language = Type.Union([Type.Literal("vi"), Type.Literal("en"), Type.Literal("th"), Type.Literal("id"), Type.Literal("ms"), Type.Literal("zh"), Type.Literal("fr"), Type.Literal("es")]);
export const ExecutiveWeeklySummaryRequest = Type.Object({
  root_id: Type.Integer({ minimum: 1 }),
  partner_id: Type.Integer({ minimum: 1 }),
  output_lang: Language,
  week_start: Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" }),
  week_end: Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" }),
  metrics: Type.Array(Type.Object({
    code: Type.String({ minLength: 2, maxLength: 60 }),
    direction: Type.Union([Type.Literal("UP"), Type.Literal("DOWN"), Type.Literal("STEADY"), Type.Literal("UNKNOWN")]),
    status: Type.Union([Type.Literal("GOOD"), Type.Literal("WATCH"), Type.Literal("NEUTRAL")]),
  }, { additionalProperties: false }), { minItems: 5, maxItems: 12 }),
}, { additionalProperties: false });
export type ExecutiveWeeklySummaryRequestT = Static<typeof ExecutiveWeeklySummaryRequest>;

const Bullet = Type.Object({ text: Type.String({ minLength: 8, maxLength: 280 }), metric_codes: Type.Array(Type.String(), { minItems: 1, maxItems: 3, uniqueItems: true }) }, { additionalProperties: false });
export const ExecutiveWeeklySummaryResponse = Type.Object({ bullets: Type.Array(Bullet, { minItems: 5, maxItems: 5 }) }, { additionalProperties: false });

export function validateExecutiveWeeklySummary(input: ExecutiveWeeklySummaryRequestT, output: Static<typeof ExecutiveWeeklySummaryResponse>): string | null {
  const allowed = new Set(input.metrics.map((item) => item.code));
  for (const bullet of output.bullets) {
    if (bullet.metric_codes.some((code) => !allowed.has(code))) return "metric codes must come from input";
    if (/\b[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}\b|(?:\+?\d[\s().-]*){8,}/u.test(bullet.text)) return "summary must not expose contact PII";
  }
  // Golden eval 2026-10-07: a summary could skip every WATCH metric and read as all good news.
  // 5 bullets x up to 3 codes = 15 slots; require the first 10 WATCH codes so the shape always fits.
  const cited = new Set(output.bullets.flatMap((bullet) => bullet.metric_codes));
  const missing = input.metrics.filter((item) => item.status === "WATCH").slice(0, 10)
    .map((item) => item.code).filter((code) => !cited.has(code));
  if (missing.length) return `WATCH metrics must be cited: ${missing.join(", ")}`;
  const good = input.metrics.filter((item) => item.status === "GOOD").map((item) => item.code);
  if (good.length && input.metrics.filter((item) => item.status === "WATCH").length < 5
    && !good.some((code) => cited.has(code))) return "at least one GOOD metric must be cited";
  if (new Set(output.bullets.map((bullet) => bullet.text.trim().toLowerCase())).size !== output.bullets.length) {
    return "summary bullets must not repeat the same text";
  }
  return null;
}

export async function generateExecutiveWeeklySummary(input: ExecutiveWeeklySummaryRequestT, signal?: AbortSignal) {
  const modelInput = { output_lang: input.output_lang, week_start: input.week_start, week_end: input.week_end, metrics: input.metrics };
  const messages = [
    { role: "system" as const, content: EXECUTIVE_WEEKLY_SUMMARY_PROMPT },
    { role: "user" as const, content: `<data type="executive_weekly_summary_input">${JSON.stringify(modelInput)}</data>\nWrite in language "${input.output_lang}". Return only JSON.` },
  ];
  let lastError = "";
  const usage = { promptTokens: 0, completionTokens: 0 };
  for (let attempt = 1; attempt <= 2; attempt++) {
    const result = await streamChat({ purpose: "executive-weekly-summary", messages: attempt === 1 ? messages : [...messages, { role: "user" as const, content: `Previous output invalid: ${lastError}. Return corrected JSON only.` }], thinking: true, thinkingBudget: 1200, temperature: 0.2, maxTokens: 700, jsonMode: true, signal });
    usage.promptTokens += result.usage.promptTokens;
    usage.completionTokens += result.usage.completionTokens;
    try {
      const text = result.content.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
      const parsed = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
      if (!Value.Check(ExecutiveWeeklySummaryResponse, parsed)) { const first = [...Value.Errors(ExecutiveWeeklySummaryResponse, parsed)][0]; throw new Error(first ? `${first.path || "/"}: ${first.message}` : "invalid response"); }
      const issue = validateExecutiveWeeklySummary(input, parsed);
      if (issue) throw new Error(issue);
      return { ...parsed, model: result.model, usage };
    } catch (error) { lastError = (error as Error).message; logger.warn({ attempt, err: lastError }, "executive-weekly-summary invalid output"); }
  }
  throw new Error(`executive weekly summary failed: ${lastError}`);
}
