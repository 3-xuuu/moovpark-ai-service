import { describe, expect, it } from "vitest";
import { Value } from "@sinclair/typebox/value";
import { DraftRequest } from "../src/evaluation/report-draft.js";
import { GrowthProfileRequest } from "../src/evaluation/growth-profile.js";
import { ChurnExplanationRequest } from "../src/evaluation/churn-explanation.js";
import { SatisfactionClassificationRequest } from "../src/evaluation/satisfaction-classification.js";

const draft = {
    root_id: 12,
    partner_id: 14,
    lang: "vi",
    student: { placeholder: "{{child}}" },
    course: { title: "STEM" },
    criteria: [],
    section_scores: [],
};

const growth = {
    root_id: 12,
    partner_id: 14,
    lang: "vi",
    student: { placeholder: "{{child}}" },
    skill_series: [],
    candidate_courses: [],
};

describe("evaluation input limits", () => {
    it("requires positive tenant identity for every charged evaluation", () => {
        expect(Value.Check(DraftRequest, { ...draft, root_id: undefined })).toBe(false);
        expect(Value.Check(GrowthProfileRequest, { ...growth, partner_id: undefined })).toBe(false);
        expect(Value.Check(ChurnExplanationRequest, {
            lang: "vi", student: { placeholder: "{{child}}" }, score: 30, level: "MEDIUM",
            signals: [{ code: "CONSECUTIVE_UNEXCUSED_ABSENCE", points: 30, current_value: 3, occurrences: 3 }],
        })).toBe(false);
        expect(Value.Check(DraftRequest, { ...draft, root_id: 0 })).toBe(false);
        expect(Value.Check(SatisfactionClassificationRequest, {
            output_lang: "en", items: [{ id: "1", source: "REVIEW", text: "Good" }],
        })).toBe(false);
    });

    it("rejects oversized report text and arrays", () => {
        expect(Value.Check(DraftRequest, { ...draft, teacher_notes: "x".repeat(5001) })).toBe(false);
        expect(Value.Check(DraftRequest, { ...draft, session_notes: Array.from({ length: 31 }, () => "note") })).toBe(false);
        expect(Value.Check(DraftRequest, { ...draft, lessons_covered: Array.from({ length: 101 }, () => "lesson") })).toBe(false);
        expect(Value.Check(DraftRequest, { ...draft, criteria: Array.from({ length: 201 }, () => ({ section: null, label: "x", type: "TEXT", value: null })) })).toBe(false);
    });

    it("rejects oversized growth-profile text", () => {
        expect(Value.Check(GrowthProfileRequest, {
            ...growth,
            student: { placeholder: "{{child}}", gender: "x".repeat(1001) },
        })).toBe(false);
        expect(Value.Check(GrowthProfileRequest, {
            ...growth,
            candidate_courses: [{ id: 1, title: "Course", why_candidate: "x".repeat(1001) }],
        })).toBe(false);
    });
});
