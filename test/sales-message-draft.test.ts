import { describe, expect, it } from "vitest";
import { generateSalesMessageDraft, validateSalesMessageDraft, type SalesMessageDraftRequestT } from "../src/evaluation/sales-message-draft.js";

const input: SalesMessageDraftRequestT = { root_id: 1, partner_id: 2, lead_id: 3, output_lang: "en", intent: "HOT", channel: "ZALO", evidence: [{ code: "INTEREST", text: "Weekend robotics class" }] };

describe("sales message draft", () => {
  it("generates editable evidence-bound copy", async () => {
    const result = await generateSalesMessageDraft(input);
    expect(result.message).toContain("{{parent}}");
    expect(validateSalesMessageDraft(input, result)).toBeNull();
  });
  it("rejects invented evidence and internal scoring", () => {
    expect(validateSalesMessageDraft(input, { message: "Hello {{parent}}, this is a helpful follow-up message for your request.", evidence_codes: ["FAKE"] })).toContain("input");
    expect(validateSalesMessageDraft(input, { message: "Hello {{parent}}, you are a HOT lead so please reply to this follow-up.", evidence_codes: ["INTEREST"] })).toContain("scoring");
  });
  it("requires complete evidence and channel-safe copy", () => {
    const two = { ...input, channel: "SMS" as const, evidence: [...input.evidence, { code: "SCHEDULE", text: "Saturday morning" }] };
    expect(validateSalesMessageDraft(two, { message: "Hello {{parent}}, may we discuss the class?", evidence_codes: ["INTEREST"] })).toContain("exactly copy");
    expect(validateSalesMessageDraft(two, { message: `Hello {{parent}}, ${"x".repeat(321)}`, evidence_codes: ["INTEREST", "SCHEDULE"] })).toContain("320");
    expect(validateSalesMessageDraft(input, { message: "Hello {{parent}}, act now because this is your last chance.", evidence_codes: ["INTEREST"] })).toContain("urgency");
  });
});
