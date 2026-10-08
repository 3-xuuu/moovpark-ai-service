import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { maskPii } from "../chat/pii.js";
import { streamChat } from "../llm/gateway.js";
import { SALES_MESSAGE_DRAFT_PROMPT } from "../prompt/builder.js";

const Language = Type.Union([Type.Literal("vi"), Type.Literal("en"), Type.Literal("th"), Type.Literal("id"), Type.Literal("ms"), Type.Literal("zh"), Type.Literal("fr"), Type.Literal("es")]);
export const SalesMessageDraftRequest = Type.Object({
  root_id: Type.Integer({ minimum: 1 }), partner_id: Type.Integer({ minimum: 1 }), lead_id: Type.Integer({ minimum: 1 }),
  output_lang: Language,
  intent: Type.Union([Type.Literal("HOT"), Type.Literal("WARM")]),
  channel: Type.Union([Type.Literal("ZALO"), Type.Literal("SMS"), Type.Literal("EMAIL")]),
  evidence: Type.Array(Type.Object({ code: Type.String({ minLength: 2, maxLength: 40 }), text: Type.String({ minLength: 1, maxLength: 500 }) }, { additionalProperties: false }), { minItems: 1, maxItems: 8 }),
}, { additionalProperties: false });
export type SalesMessageDraftRequestT = Static<typeof SalesMessageDraftRequest>;
export const SalesMessageDraftResponse = Type.Object({
  message: Type.String({ minLength: 20, maxLength: 1000 }),
  evidence_codes: Type.Array(Type.String(), { minItems: 1, maxItems: 8, uniqueItems: true }),
}, { additionalProperties: false });

export function validateSalesMessageDraft(input: SalesMessageDraftRequestT, output: Static<typeof SalesMessageDraftResponse>): string | null {
  const allowed = new Set(input.evidence.map((item) => item.code));
  if (output.evidence_codes.some((code) => !allowed.has(code))) return "evidence codes must come from input";
  const expected = input.evidence.map((item) => item.code);
  if (output.evidence_codes.length !== expected.length || output.evidence_codes.some((code, index) => code !== expected[index])) {
    return "evidence codes must exactly copy input evidence in order";
  }
  if (!output.message.includes("{{parent}}")) return "message must keep {{parent}} placeholder";
  if (/\b(?:HOT|WARM|lead score|internal score)\b/iu.test(output.message)) return "message must not expose internal lead scoring";
  if (/\b[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}\b|(?:\+?\d[\s().-]*){8,}/u.test(output.message)) return "message must not expose contact PII";
  const channelLimit = input.channel === "SMS" ? 320 : input.channel === "ZALO" ? 700 : 1000;
  if (output.message.length > channelLimit) return `${input.channel} message exceeds ${channelLimit} characters`;
  if (/\b(?:act now|last chance|guaranteed|only today|urgent)\b|(?:chỉ\s+hôm\s+nay|cơ\s+hội\s+cuối|cam\s+kết\s+chắc\s+chắn)/iu.test(output.message)) {
    return "message must not use manipulative urgency or guarantees";
  }
  return null;
}

export async function generateSalesMessageDraft(input: SalesMessageDraftRequestT, signal?: AbortSignal) {
  const clean = { ...input, evidence: input.evidence.map((item) => ({ ...item, text: maskPii(item.text).masked })) };
  const { root_id: _root, partner_id: _partner, lead_id: _lead, ...modelInput } = clean;
  const messages = [
    { role: "system" as const, content: SALES_MESSAGE_DRAFT_PROMPT },
    { role: "user" as const, content: `<data type="sales_message_draft_input">${JSON.stringify(modelInput).replace(/</g, "\\u003c")}</data>\nWrite in language "${input.output_lang}". Return only JSON.` },
  ];
  let lastError = "";
  const usage = { promptTokens: 0, completionTokens: 0 };
  for (let attempt = 1; attempt <= 2; attempt++) {
    const result = await streamChat({ purpose: "sales-message-draft", messages: attempt === 1 ? messages : [...messages, { role: "user" as const, content: `Previous output invalid: ${lastError}. Return corrected JSON only.` }], thinking: true, thinkingBudget: 1000, temperature: 0.2, maxTokens: 500, jsonMode: true, signal });
    usage.promptTokens += result.usage.promptTokens; usage.completionTokens += result.usage.completionTokens;
    try {
      const text = result.content.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
      const parsed = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
      if (!Value.Check(SalesMessageDraftResponse, parsed)) throw new Error([...Value.Errors(SalesMessageDraftResponse, parsed)][0]?.message ?? "invalid response");
      const issue = validateSalesMessageDraft(input, parsed); if (issue) throw new Error(issue);
      return { ...parsed, model: result.model, usage };
    } catch (error) { lastError = (error as Error).message; }
  }
  throw new Error(`sales message draft failed: ${lastError}`);
}
