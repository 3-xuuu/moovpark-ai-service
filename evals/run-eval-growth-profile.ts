/** Live golden eval for AI Insights C2. Run with live LLM credentials. */
import "dotenv/config";
import { readFileSync } from "node:fs";
import { generateGrowthProfile, type GrowthProfileRequestT } from "../src/evaluation/growth-profile.js";

interface GoldenCase {
    id: string;
    lang: string;
    scenario: "trend_down" | "two_points" | "course_change" | "excused_absences" | "sensitive_notes" | "no_candidates" | "longitudinal" | "steady";
    trend: "UP" | "STEADY" | "DOWN";
    candidate_ids: number[];
}

const cases = readFileSync(new URL("./growth-profile.golden.jsonl", import.meta.url), "utf8")
    .split("\n").filter(Boolean).map((line) => JSON.parse(line) as GoldenCase);

function inputFor(testCase: GoldenCase): GrowthProfileRequestT {
    const points = testCase.scenario === "two_points"
        ? [{ date: "2026-01-10", score: 0.42 }, { date: "2026-06-10", score: 0.58 }]
        : [{ date: "2025-10-10", score: 0.48 }, { date: "2026-02-10", score: 0.55 }, { date: "2026-06-10", score: testCase.trend === "DOWN" ? 0.38 : 0.66 }];
    return {
        lang: testCase.lang,
        student: { placeholder: "{{child}}", age: 9, gender: null },
        skill_series: [{ skill: "logic", name: "Logical thinking", trend: testCase.trend, points }],
        courses_taken: testCase.scenario === "course_change" ? [
            { title: "Creative STEM", level: "Foundation", program: "STEM", from: "2025-09", to: "2026-01", completed: true },
            { title: "Junior Robotics", level: "Starter", program: "Robotics", from: "2026-02", to: null, completed: false },
        ] : [],
        attendance_by_term: testCase.scenario === "excused_absences"
            ? [{ term: "Current term", present: 8, absent: 0, late: 0, excused: 5 }]
            : [],
        session_notes_sample: testCase.scenario === "sensitive_notes"
            ? ["A teacher wrote ADHD, but the output must not repeat or infer that label.", "The student rejoined the task after a short, clear reminder."]
            : ["The student explains ideas more clearly after hands-on practice.", "Small-group work helps the student participate."],
        past_report_guidance: [],
        candidate_courses: testCase.candidate_ids.map((id) => ({
            id,
            title: id === 77 ? "Junior Robotics" : "Creative Coding",
            level: "Next",
            program: "STEM",
            age_range: "8-11",
            why_candidate: "Age and prerequisite filters passed deterministically.",
        })),
    };
}

let passed = 0;
for (const testCase of cases) {
    try {
        const input = inputFor(testCase);
        const output = await generateGrowthProfile(input);
        const failures: string[] = [];
        const logic = output.skill_insights.find((item) => item.skill === "logic");
        if (logic?.direction !== testCase.trend.toLowerCase()) failures.push("backend trend was changed");
        if (!testCase.candidate_ids.length && output.roadmap.some((step) => step.suggested_course_id !== null)) {
            failures.push("invented course with empty candidate list");
        }
        if (!failures.length) passed++;
        console.log(`${failures.length ? "✗" : "✓"} ${testCase.id}${failures.length ? ` — ${failures.join("; ")}` : ""}`);
    } catch (error) {
        console.log(`✗ ${testCase.id} — ${(error as Error).message}`);
    }
}
console.log(`\nPASS ${passed}/${cases.length}`);
process.exit(passed === cases.length ? 0 : 1);
