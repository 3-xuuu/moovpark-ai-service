import { describe, expect, it } from "vitest";
import {
    generateTeacherCoaching,
    scrubTeacherCoachingInput,
    validateTeacherCoaching,
    validateTeacherCoachingInput,
    type TeacherCoachingRequestT,
} from "../src/evaluation/teacher-coaching.js";

const input: TeacherCoachingRequestT = {
    root_id: 72,
    partner_id: 73,
    teacher_id: 88,
    output_lang: "en",
    month: "2026-10",
    metrics: {
        review_count: 5,
        completed_class_count: 1,
        average_rating: 4.3,
        on_time_attendance_rate: 92,
        session_note_coverage_rate: 80,
        report_submission_lag_days: 1,
        ai_draft_edit_rate: 12,
        student_retention_rate: 83,
        assignment_feedback_rate: 55,
    },
    metric_signals: [
        { code: "REVIEW_STRENGTH", direction: "GOOD", label: "Families mention warm class support.", evidence_id: "REVIEW:1" },
        { code: "ON_TIME_ATTENDANCE", direction: "GOOD", label: "Attendance records are usually timely.", evidence_id: "METRIC:on_time" },
        { code: "ASSIGNMENT_FEEDBACK", direction: "WATCH", label: "Assignment feedback can be more consistent.", evidence_id: "METRIC:assignment_feedback" },
    ],
    evidence: [
        { id: "REVIEW:1", kind: "REVIEW_TOPIC", sentiment: "POSITIVE", summary: "Families appreciate teacher support." },
        { id: "REVIEW:2", kind: "REVIEW_TOPIC", sentiment: "POSITIVE", summary: "Families mention calm classroom guidance." },
        { id: "METRIC:on_time", kind: "METRIC", sentiment: "POSITIVE", summary: "Teacher attendance records are usually timely." },
        { id: "METRIC:assignment_feedback", kind: "METRIC", sentiment: "NEGATIVE", summary: "Assignment feedback has room to be more consistent." },
    ],
};

describe("teacher coaching", () => {
    it("generates supportive coaching from supplied evidence ids only", async () => {
        const result = await generateTeacherCoaching(input);
        expect(result.strengths).toHaveLength(2);
        expect(result.improvements.length).toBeGreaterThanOrEqual(1);
        const allowed = new Set(input.evidence.map((item) => item.id));
        for (const item of [...result.strengths, ...result.improvements]) {
            expect(item.evidence_ids.every((id) => allowed.has(id))).toBe(true);
        }
    });

    it("rejects insufficient readiness before LLM", async () => {
        await expect(generateTeacherCoaching({ ...input, metrics: { ...input.metrics, review_count: 4 } }))
            .rejects.toThrow("at least 5 reviews");
        expect(validateTeacherCoachingInput({ ...input, metrics: { ...input.metrics, completed_class_count: 0 } }))
            .toContain("completed class");
    });

    it("validates evidence ids, numeric prose, PII, and KPI/ranking language", () => {
        expect(validateTeacherCoaching(input, {
            strengths: [
                { title: "Warm support", evidence_ids: ["REVIEW:1"], note: "Families see supportive classroom guidance." },
                { title: "Calm class", evidence_ids: ["REVIEW:999"], note: "Families see calm routines." },
            ],
            improvements: [{ title: "Feedback habit", evidence_ids: ["METRIC:assignment_feedback"], action: "Add a short feedback routine after each assignment." }],
            tone_note: "Use this as private coaching only.",
        })).toContain("input");
        expect(validateTeacherCoaching(input, {
            strengths: [
                { title: "Warm support", evidence_ids: ["REVIEW:1"], note: "Families gave 5 stars." },
                { title: "Calm class", evidence_ids: ["REVIEW:2"], note: "Families see calm routines." },
            ],
            improvements: [{ title: "Feedback habit", evidence_ids: ["METRIC:assignment_feedback"], action: "Add a short feedback routine after each assignment." }],
            tone_note: "Use this as private coaching only.",
        })).toContain("numeric");
        expect(validateTeacherCoaching(input, {
            strengths: [
                { title: "Warm support", evidence_ids: ["REVIEW:1"], note: "Email parent@example.com." },
                { title: "Calm class", evidence_ids: ["REVIEW:2"], note: "Families see calm routines." },
            ],
            improvements: [{ title: "Feedback habit", evidence_ids: ["METRIC:assignment_feedback"], action: "Add a short feedback routine after each assignment." }],
            tone_note: "Use this as private coaching only.",
        })).toContain("PII");
        expect(validateTeacherCoaching(input, {
            strengths: [
                { title: "Top rank", evidence_ids: ["REVIEW:1"], note: "This teacher leads the ranking." },
                { title: "Calm class", evidence_ids: ["REVIEW:2"], note: "Families see calm routines." },
            ],
            improvements: [{ title: "Feedback habit", evidence_ids: ["METRIC:assignment_feedback"], action: "Add a short feedback routine after each assignment." }],
            tone_note: "Not linked to salary.",
        })).toContain("KPI");
    });

    it("allows Vietnamese classroom practice phrases but still blocks teacher scoring", () => {
        const withAction = (action: string) => validateTeacherCoaching(input, {
            strengths: [
                { title: "Hỗ trợ ấm áp", evidence_ids: ["REVIEW:1"], note: "Phụ huynh thấy lớp học nhẹ nhàng." },
                { title: "Lớp ổn định", evidence_ids: ["REVIEW:2"], note: "Nề nếp lớp học rõ ràng." },
            ],
            improvements: [{ title: "Phản hồi bài tập", evidence_ids: ["METRIC:assignment_feedback"], action }],
            tone_note: "Dùng như ghi chú coaching riêng tư.",
        });
        // Live eval 2026-10-07: grading homework and classroom discipline are teaching practice, not teacher scoring.
        expect(withAction("Chấm điểm bài tập kèm một câu nhận xét ngắn.")).toBeNull();
        expect(withAction("Giữ kỷ luật lớp học bằng quy tắc đầu giờ.")).toBeNull();
        expect(withAction("Trung tâm sẽ chấm điểm giáo viên theo tháng.")).toContain("chấm điểm");
        expect(withAction("Giáo viên có thể bị kỷ luật nếu chậm nộp báo cáo.")).toContain("kỷ luật");
    });

    it("scrubs contact PII before model input", () => {
        const scrubbed = scrubTeacherCoachingInput({
            ...input,
            evidence: [{ ...input.evidence[0]!, summary: "Call 0912 345 678 or parent@example.com." }, ...input.evidence.slice(1)],
        });
        expect(JSON.stringify(scrubbed)).not.toMatch(/0912|parent@example/);
    });

    it("keeps evidence direction aligned and prevents reuse", () => {
        const base = {
            strengths: [
                { title: "Warm support", evidence_ids: ["REVIEW:1"], note: "Families see supportive classroom guidance." },
                { title: "Calm class", evidence_ids: ["REVIEW:2"], note: "Families see calm routines." },
            ],
            improvements: [{ title: "Feedback habit", evidence_ids: ["METRIC:assignment_feedback"], action: "Add a short feedback routine after each assignment." }],
            tone_note: "Use this as private coaching only.",
        };
        expect(validateTeacherCoaching(input, { ...base, strengths: [
            { ...base.strengths[0]!, evidence_ids: ["METRIC:assignment_feedback"] }, base.strengths[1]!,
        ] })).toContain("WATCH");
        expect(validateTeacherCoaching(input, { ...base, improvements: [
            { ...base.improvements[0]!, evidence_ids: ["METRIC:on_time"] },
        ] })).toContain("NEGATIVE");
        expect(validateTeacherCoaching(input, { ...base, improvements: [
            { ...base.improvements[0]!, evidence_ids: ["REVIEW:1", "METRIC:assignment_feedback"] },
        ] })).toContain("reused");
    });
});
