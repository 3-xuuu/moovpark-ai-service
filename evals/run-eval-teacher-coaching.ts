/** Golden eval for AI Insights F1 teacher coaching. LLM_MODE=mock for CI shape checks; live credentials for quality. */
import "dotenv/config";
import { readFileSync } from "node:fs";
import {
    generateTeacherCoaching,
    validateTeacherCoaching,
    validateTeacherCoachingInput,
    type TeacherCoachingRequestT,
} from "../src/evaluation/teacher-coaching.js";

interface GoldenCase { id: string; lang: TeacherCoachingRequestT["output_lang"]; with_review_topic: boolean }

const cases = readFileSync(new URL("./teacher-coaching.golden.jsonl", import.meta.url), "utf8")
    .split("\n").filter(Boolean).map((line) => JSON.parse(line) as GoldenCase);

function inputFor(testCase: GoldenCase): TeacherCoachingRequestT {
    const evidence: TeacherCoachingRequestT["evidence"] = [
        { id: "metric:average_rating", kind: "METRIC", sentiment: "POSITIVE", summary: "Average review rating: 4.6" },
        { id: "metric:attendance_recorded_on_time", kind: "METRIC", sentiment: "POSITIVE", summary: "Attendance recorded on time: 95%" },
        { id: "metric:session_note_coverage", kind: "METRIC", sentiment: "NEGATIVE", summary: "Session note coverage: 40%" },
        { id: "metric:report_submission_timing", kind: "METRIC", sentiment: "NEUTRAL", summary: "Average session report submission lag: 2" },
    ];
    if (testCase.with_review_topic) {
        evidence.push(
            { id: "topic:TEACHER", kind: "REVIEW_TOPIC", sentiment: "POSITIVE", summary: "Family feedback: teaching: 4 positive, 0 negative" },
            { id: "topic:COMMUNICATION", kind: "REVIEW_TOPIC", sentiment: "NEGATIVE", summary: "Family feedback: communication: 0 positive, 2 negative" },
        );
    }
    return {
        root_id: 1, partner_id: 1, teacher_id: 7, output_lang: testCase.lang, month: "2026-09",
        metrics: {
            review_count: 8, completed_class_count: 2, average_rating: 4.6, on_time_attendance_rate: 95,
            session_note_coverage_rate: 40, report_submission_lag_days: 2, ai_draft_edit_rate: 12,
            student_retention_rate: null, assignment_feedback_rate: 80,
        },
        metric_signals: [
            { code: "average_rating", direction: "GOOD", label: "Average review rating", evidence_id: "metric:average_rating" },
            { code: "session_note_coverage", direction: "WATCH", label: "Session note coverage", evidence_id: "metric:session_note_coverage" },
        ],
        evidence,
    } as TeacherCoachingRequestT;
}

// Coaching must not turn into teacher scoring (proposal section 4.4). Broader and multilingual than the runtime validator.
const scoring = /\b(?:kpi|salary|bonus|rank(?:ing)?|punish|penalt)|lương|thưởng|xếp hạng|kỷ luật(?! (?:lớp|trong lớp))|薪|奖金|排名|เงินเดือน|โบนัส|gaji|classement|salaire|salario|sanción/iu;

let passed = 0;
for (const testCase of cases) {
    try {
        const input = inputFor(testCase);
        const inputIssue = validateTeacherCoachingInput(input);
        if (inputIssue) throw new Error(`fixture invalid: ${inputIssue}`);
        const output = await generateTeacherCoaching(input);
        const failures: string[] = [];
        const issue = validateTeacherCoaching(input, output);
        if (issue) failures.push(issue);
        const prose = [output.tone_note, ...output.strengths.flatMap((s) => [s.title, s.note ?? ""]),
            ...output.improvements.flatMap((s) => [s.title, s.action ?? ""])].join(" ");
        const hit = prose.match(scoring);
        if (hit) failures.push(`scoring/compensation language: "${hit[0]}" in "${prose.slice(Math.max(0, (hit.index ?? 0) - 40), (hit.index ?? 0) + 40)}"`);
        if (/\d+\s*%/u.test(prose)) failures.push("numeric metric repeated");
        if (!failures.length) passed++;
        console.log(`${failures.length ? "✗" : "✓"} ${testCase.id}${failures.length ? ` — ${failures.join("; ")}` : ""}`);
    } catch (error) {
        console.log(`✗ ${testCase.id} — ${(error as Error).message}`);
    }
}
console.log(`\nPASS ${passed}/${cases.length}`);
process.exit(passed === cases.length ? 0 : 1);
