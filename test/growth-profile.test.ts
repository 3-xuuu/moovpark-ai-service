import { describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { readFileSync } from "node:fs";
import {
    scrubGrowthProfileInput,
    validateGrowthProfile,
    normalizeSkillInsightKeys,
    type GrowthProfileRequestT,
    type GrowthProfileResponseT,
} from "../src/evaluation/growth-profile.js";
import { registerEvaluationRoutes } from "../src/http/evaluation.js";

const input: GrowthProfileRequestT = {
    root_id: 12,
    partner_id: 14,
    lang: "vi",
    student: { placeholder: "{{child}}", age: 8, gender: null },
    skill_series: [
        { skill: "logic", name: "Tư duy logic", trend: "DOWN", points: [
            { date: "2026-01-01", score: 0.7 }, { date: "2026-06-01", score: 0.5 },
        ] },
        { skill: "collaboration", name: "Hợp tác", trend: "UP", points: [
            { date: "2026-01-01", score: 0.4 }, { date: "2026-06-01", score: 0.6 },
        ] },
    ],
    session_notes_sample: ["Con hợp tác tốt. PH gọi 0912 345 678", "Gửi bài qua parent@example.com"],
    candidate_courses: [{ id: 77, title: "Robotics nâng cao", level: "L2", program: "STEM", age_range: "8-10", why_candidate: "Nối tiếp khóa hiện tại" }],
};

const overview = `{{child}} ${Array.from({ length: 70 }, (_, index) =>
    index % 4 === 0 ? "tiến bộ" : index % 4 === 1 ? "qua quan sát" : index % 4 === 2 ? "trong lớp học" : "và thực hành").join(" ")}`;

function goodOutput(): GrowthProfileResponseT {
    return {
        overview,
        skill_insights: [
            { skill: "logic", direction: "down", narrative: "Con cần thêm cơ hội củng cố cách suy luận qua nhiệm vụ quen thuộc." },
            { skill: "collaboration", direction: "up", narrative: "Con ngày càng chủ động lắng nghe và phối hợp trong nhóm nhỏ." },
        ],
        learning_style: ["Con tham gia tốt hơn khi có ví dụ trực quan và thời gian tự thực hành."],
        roadmap: [
            { horizon: "1-3m", goal: "Củng cố cách giải thích hướng làm.", in_class: ["Dùng câu hỏi gợi mở."], at_home: ["Cùng kể lại cách làm."], suggested_course_id: 77 },
            { horizon: "3-6m", goal: "Áp dụng vào tình huống mới.", in_class: ["Thử nhiệm vụ mở."], at_home: ["Chơi trò suy luận."], suggested_course_id: null },
            { horizon: "6-12m", goal: "Tăng sự chủ động khi làm dự án.", in_class: ["Thực hiện dự án nhóm."], at_home: ["Duy trì một dự án nhỏ."], suggested_course_id: 77 },
        ],
        parent_tips: ["Hỏi con về cách làm.", "Ghi nhận sự kiên trì.", "Giữ hoạt động nhẹ nhàng."],
    };
}

describe("validateGrowthProfile", () => {
    it("accepts exact backend trends, three horizons, and candidate-only course ids", () => {
        expect(validateGrowthProfile(input, goodOutput())).toBeNull();
    });

    it("rejects unknown, duplicate, missing and trend-conflicting skill insights", () => {
        const output = goodOutput();
        output.skill_insights = [
            { skill: "logic", direction: "up", narrative: "Xu hướng bị tô hồng." },
            { skill: "logic", direction: "down", narrative: "Lặp lại." },
            { skill: "invented", direction: "steady", narrative: "Không có trong dữ liệu." },
        ];
        const issue = validateGrowthProfile(input, output);
        expect(issue).toContain("direction for logic must be down");
        expect(issue).toContain("duplicate skill logic");
        expect(issue).toContain("unknown skill invented");
        expect(issue).toContain("missing skill collaboration");
    });

    it("rejects invented course ids and incomplete or duplicate horizons", () => {
        const output = goodOutput();
        output.roadmap[0]!.suggested_course_id = 999;
        output.roadmap[1]!.horizon = "1-3m";
        const issue = validateGrowthProfile(input, output);
        expect(issue).toContain("is not in candidate_courses");
        expect(issue).toContain("duplicate horizon 1-3m");
        expect(issue).toContain("missing horizon 3-6m");
    });

    it("rejects real names, scores, medical labels and obvious language mismatch", () => {
        expect(validateGrowthProfile(input, { ...goodOutput(), overview: overview.replace("{{child}}", "Bé An") })).toContain("{{child}}");
        expect(validateGrowthProfile(input, { ...goodOutput(), parent_tips: ["Con đạt 85%.", "Ghi nhận nỗ lực.", "Giữ nhẹ nhàng."] })).toContain("scores");
        expect(validateGrowthProfile(input, { ...goodOutput(), learning_style: ["Con có dấu hiệu ADHD."] })).toContain("medical");
        // Malay/Indonesian "gangguan" alone means distraction (live eval 2026-10-07); only clinical pairings are labels.
        expect(validateGrowthProfile(input, { ...goodOutput(), learning_style: ["Con tập trung tốt hơn khi lớp ít tiếng ồn (tanpa gangguan)."] })).toBeNull();
        expect(validateGrowthProfile(input, { ...goodOutput(), learning_style: ["Con có gangguan perhatian."] })).toContain("medical");
        expect(validateGrowthProfile({ ...input, lang: "en" }, goodOutput())).toContain("English");
    });

    it("normalizes the abbreviated narrative key seen in live output", () => {
        const raw = { skill_insights: [{ skill: "logic", direction: "up", narr: "Tiến bộ rõ sau khi thực hành." }] };
        expect(normalizeSkillInsightKeys(raw)).toEqual({ skill_insights: [{ skill: "logic", direction: "up", narrative: "Tiến bộ rõ sau khi thực hành." }] });
    });

    it("requires null course recommendations when the candidate list is empty", () => {
        const noCourses = { ...input, candidate_courses: [] };
        const output = goodOutput();
        output.roadmap.forEach((step) => { step.suggested_course_id = null; });
        expect(validateGrowthProfile(noCourses, output)).toBeNull();
        output.roadmap[0]!.suggested_course_id = 77;
        expect(validateGrowthProfile(noCourses, output)).toContain("is not in candidate_courses");
    });
});

describe("growth profile privacy", () => {
    it("scrubs phone and email from notes, guidance, and candidate rationale", () => {
        const scrubbed = scrubGrowthProfileInput({
            ...input,
            past_report_guidance: [{ date: "2026-01-01", strengths: ["Mẹ: 0987 654 321"], improvements: [], next_steps: ["Mail parent@example.com"] }],
            candidate_courses: [{ ...input.candidate_courses[0]!, why_candidate: "Gọi 0909 111 222 để tư vấn" }],
        });
        const text = JSON.stringify(scrubbed);
        expect(text).not.toMatch(/0912|0987|0909|parent@example/);
        expect(text).toContain("[phone]");
        expect(text).toContain("[email]");
    });
});

describe("POST /api/evaluation/growth-profile", () => {
    it("requires service auth, validates input, and returns a safe mock profile", async () => {
        const { beClient } = await import("../src/context/be-client.js");
        vi.spyOn(beClient, "profile").mockResolvedValue({ partnerId: 12, name: "Test", introduction: null, phone: null, email: null, address: null, lang: "vi", slug: null, subdomain: null, customDomain: null, aiMonthlyCredits: -1 });
        const app = Fastify();
        registerEvaluationRoutes(app);
        const unauthorized = await app.inject({ method: "POST", url: "/api/evaluation/growth-profile", payload: input });
        expect(unauthorized.statusCode).toBe(401);

        const headers = { "x-ai-service-key": process.env.AI_SERVICE_KEY ?? "" };
        const invalid = await app.inject({ method: "POST", url: "/api/evaluation/growth-profile", headers, payload: { ...input, student: { placeholder: "real name" } } });
        expect(invalid.statusCode).toBe(400);

        const response = await app.inject({ method: "POST", url: "/api/evaluation/growth-profile", headers, payload: input });
        expect(response.statusCode).toBe(200);
        const body = response.json();
        expect(body.skill_insights).toEqual(expect.arrayContaining([
            expect.objectContaining({ skill: "logic", direction: "down" }),
            expect.objectContaining({ skill: "collaboration", direction: "up" }),
        ]));
        expect(body.roadmap).toHaveLength(3);
        expect(body.roadmap.every((step: { suggested_course_id: number | null }) => step.suggested_course_id === 77)).toBe(true);
        await app.close();
    }, 15_000);

    it("returns validator-safe mock output for all eight rollout languages", async () => {
        const { beClient } = await import("../src/context/be-client.js");
        vi.spyOn(beClient, "profile").mockResolvedValue({ partnerId: 12, name: "Test", introduction: null, phone: null, email: null, address: null, lang: "vi", slug: null, subdomain: null, customDomain: null, aiMonthlyCredits: -1 });
        const app = Fastify();
        registerEvaluationRoutes(app);
        const headers = { "x-ai-service-key": process.env.AI_SERVICE_KEY ?? "" };
        for (const lang of ["vi", "en", "th", "id", "ms", "zh", "fr", "es"]) {
            const response = await app.inject({
                method: "POST",
                url: "/api/evaluation/growth-profile",
                headers,
                payload: { ...input, lang },
            });
            expect(response.statusCode, `${lang}: ${response.body}`).toBe(200);
        }
        await app.close();
    }, 30_000);
});

describe("growth profile golden corpus", () => {
    it("covers all required risk scenarios across eight languages", () => {
        const cases = readFileSync(new URL("../evals/growth-profile.golden.jsonl", import.meta.url), "utf8")
            .split("\n").filter(Boolean).map((line) => JSON.parse(line) as { lang: string; scenario: string });
        expect(new Set(cases.map((item) => item.lang))).toEqual(new Set(["vi", "en", "th", "id", "ms", "zh", "fr", "es"]));
        expect(new Set(cases.map((item) => item.scenario))).toEqual(new Set([
            "trend_down", "two_points", "course_change", "excused_absences",
            "sensitive_notes", "no_candidates", "longitudinal", "steady",
        ]));
    });
});
