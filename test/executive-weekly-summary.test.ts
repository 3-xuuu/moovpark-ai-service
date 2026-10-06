import { describe, expect, it } from "vitest";
import { generateExecutiveWeeklySummary, validateExecutiveWeeklySummary, type ExecutiveWeeklySummaryRequestT } from "../src/evaluation/executive-weekly-summary.js";

const input: ExecutiveWeeklySummaryRequestT = {
  root_id: 1, partner_id: 1, output_lang: "en", week_start: "2026-09-28", week_end: "2026-10-04",
  metrics: [
    { code: "REVENUE", direction: "UP", status: "NEUTRAL" },
    { code: "RECEIVABLE_OVERDUE", direction: "DOWN", status: "NEUTRAL" },
    { code: "ENROLLMENT_NET", direction: "UP", status: "GOOD" },
    { code: "CAPACITY", direction: "STEADY", status: "NEUTRAL" },
    { code: "SATISFACTION", direction: "DOWN", status: "WATCH" },
  ],
};

describe("executive weekly summary", () => {
  it("returns exactly five evidence-bound bullets", async () => {
    const result = await generateExecutiveWeeklySummary(input);
    expect(result.bullets).toHaveLength(5);
    expect(validateExecutiveWeeklySummary(input, result)).toBeNull();
  });

  it("rejects invented metric codes and contact PII", () => {
    const bullets = Array.from({ length: 5 }, () => ({ text: "Review this area during the coming week.", metric_codes: ["REVENUE"] }));
    expect(validateExecutiveWeeklySummary(input, { bullets: [{ ...bullets[0]!, metric_codes: ["INVENTED"] }, ...bullets.slice(1)] })).toContain("input");
    expect(validateExecutiveWeeklySummary(input, { bullets: [{ ...bullets[0]!, text: "Call 0912 345 678 this week." }, ...bullets.slice(1)] })).toContain("PII");
  });
});
