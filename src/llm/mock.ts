import type { StreamParams, StreamResult } from "./gateway.js";
import { META_SENTINEL } from "../chat/meta.js";

/**
 * Mock LLM (LLM_MODE=mock) — kịch bản cố định, không tốn tiền.
 * Dùng cho contract test + FE dev không có API key. Stream từng "token" có delay nhỏ
 * để test chat.stop giữa chừng hoạt động thật.
 */
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Mô phỏng ĐÚNG SDK openai (thứ gọi DashScope/Qwen), đã kiểm bằng server SSE giả 2026-09-25:
 *  - abort TRƯỚC khi có header phản hồi → throw `APIUserAbortError` ("Request was aborted.");
 *  - abort GIỮA stream → KHÔNG throw: stream dừng sớm, trả phần text đã nhận, KHÔNG có chunk usage.
 * Mock cũ trả usage giả (cached 1000) cả khi bị abort → che mất việc lượt Stop giữa chừng bị tính
 * trần 4 credit, và không bao giờ throw → che mất lỗi TDZ ở nhánh abort sớm (review P0-1).
 */
function abortError(): Error {
    return Object.assign(new Error("Request was aborted."), { name: "AbortError" });
}

function lastUserText(p: StreamParams): string {
    for (let i = p.messages.length - 1; i >= 0; i--) {
        const m = p.messages[i];
        if (m && m.role === "user") {
            const c = m.content;
            if (typeof c === "string") return c;
            if (Array.isArray(c)) return c.map((x) => ("text" in x ? x.text : "")).join("");
        }
    }
    return "";
}

/** Kịch bản tool: từ khoá trong message → tool. Chỉ ở vòng 1 (chưa có tool result) và khi được phép. */
function pickMockTool(q: string, p: StreamParams): { name: string; args: Record<string, unknown> } | null {
    if (!p.tools?.length || p.toolChoice === "none") return null;
    if (p.messages.some((m) => m.role === "tool")) return null;
    // "[notool]" → giả lập model lười không gọi tool (test lưới an toàn auto create_lead).
    if (q.includes("[notool]")) return null;
    const l = q.toLowerCase();
    const ref = /<PHONE_\d+>/i.exec(q)?.[0];
    if (ref) return { name: "create_lead", args: { phone_ref: ref, summary: "Mock lead from chat", intent: "HOT", child_age: 5 } };
    const emailRef = /<EMAIL_\d+>/i.exec(q)?.[0];
    if (emailRef) return { name: "create_lead", args: { email_ref: emailRef, summary: "Mock lead from chat", intent: "WARM", child_age: 5 } };
    if (/gặp nhân viên|talk to (a )?human|nhân viên tư vấn/.test(l)) return { name: "request_handoff", args: { reason: "visitor asked for a human" } };
    if (/lịch|schedule|timetable/.test(l)) return { name: "get_schedule", args: {} };
    if (/còn chỗ|seats|lớp nào/.test(l)) return { name: "get_classes", args: {} };
    return null;
}

export async function mockStream(p: StreamParams): Promise<StreamResult> {
    if (p.signal?.aborted) throw abortError();
    const t0 = Date.now();
    const user = lastUserText(p);
    // Bỏ tag <state .../> đầu và <reminder>…</reminder> cuối → còn message thật.
    // lead_state trong <state> có thể chứa "<PHONE_1>" (dấu > bên trong) → không dùng [^>]*.
    const q = user
        .replace(/<state\b[\s\S]*?\/>/g, "")
        .replace(/<data type="parent">[\s\S]*?<\/data>/g, "")
        .replace(/<server_hint\b[\s\S]*?<\/server_hint>/g, "")
        .replace(/<reminder>[\s\S]*?<\/reminder>/g, "")
        .trim();

    const tool = p.purpose === "consultant" ? pickMockTool(q, p) : null;
    if (tool) {
        await sleep(5);
        return {
            content: "",
            toolCalls: [{ id: `call_mock_${tool.name}`, name: tool.name, arguments: JSON.stringify(tool.args) }],
            usage: { promptTokens: 1100, cachedTokens: 1000, completionTokens: 20 },
            costUsd: 0,
            latencyMs: Date.now() - t0,
            ttftMs: null,
            model: "mock",
            finishReason: "tool_calls",
        };
    }
    // Có tool result → nhắc lại trong câu trả lời để test thấy dữ liệu đi qua.
    const lastTool = [...p.messages].reverse().find((m) => m.role === "tool");
    const toolNote = lastTool ? ` (theo dữ liệu tool: ${String(lastTool.content).slice(0, 80)}…)` : "";

    let visible: string;
    let meta: Record<string, unknown>;
    if (p.purpose === "growth-profile") {
        const raw = /<data type="growth_profile_input">([\s\S]*?)<\/data>/.exec(user)?.[1] ?? "{}";
        const input = JSON.parse(raw) as {
            lang?: string;
            skill_series?: { skill: string; trend: "UP" | "STEADY" | "DOWN" }[];
            candidate_courses?: { id: number }[];
        };
        const courseId = input.candidate_courses?.[0]?.id ?? null;
        const phrases: Record<string, [string, number]> = {
            vi: ["học tốt hơn qua hoạt động thực hành rõ ràng cùng giáo viên và bạn bè.", 12],
            en: ["learns well through clear classroom practice with teachers and peers while building confidence.", 14],
            th: ["เรียนรู้ได้ดีขึ้นผ่านการฝึกปฏิบัติที่ชัดเจนในชั้นเรียนร่วมกับครูและเพื่อนอย่างมั่นใจ", 5],
            id: ["belajar dengan baik dalam kelas melalui latihan yang jelas bersama guru dan teman.", 14],
            ms: ["belajar dengan baik dalam kelas melalui latihan yang jelas bersama guru dan rakan.", 14],
            zh: ["通过清晰的课堂练习与老师和同伴一起学习并逐步建立主动性。", 12],
            fr: ["apprend avec confiance dans la classe grâce à des activités claires avec les enseignants et les autres enfants.", 11],
            es: ["aprende con confianza en la clase mediante actividades claras con docentes y otros niños.", 14],
            ja: ["教室で先生や仲間と明確な実践活動に取り組みながら自信を持って学びます。", 10],
            ko: ["교실에서 교사와 친구들과 함께 명확한 실습 활동을 하며 자신 있게 배웁니다.", 10],
        };
        const [phrase, repeats] = phrases[input.lang ?? "vi"] ?? phrases.en!;
        const overview = `{{child}} ${Array.from({ length: repeats }, () => phrase).join(" ")}`;
        visible = JSON.stringify({
            overview,
            skill_insights: (input.skill_series ?? []).map((s) => ({
                skill: s.skill,
                direction: s.trend.toLowerCase(),
                narrative: phrase,
            })),
            learning_style: [phrase],
            roadmap: [
                { horizon: "1-3m", goal: phrase, in_class: [phrase], at_home: [phrase], suggested_course_id: courseId },
                { horizon: "3-6m", goal: phrase, in_class: [phrase], at_home: [phrase], suggested_course_id: courseId },
                { horizon: "6-12m", goal: phrase, in_class: [phrase], at_home: [phrase], suggested_course_id: courseId },
            ],
            parent_tips: [phrase, phrase, phrase],
        });
        meta = {};
    } else if (p.purpose === "skill-mapping") {
        const raw = /<data type="skill_mapping_input">([\s\S]*?)<\/data>/.exec(user)?.[1] ?? "{}";
        const input = JSON.parse(raw) as { skills?: { key: string }[]; sections?: { section_id: number }[] };
        const key = input.skills?.[0]?.key ?? null;
        visible = JSON.stringify({ suggestions: (input.sections ?? []).map((s) => ({
            section_id: s.section_id, skill_key: key, confidence: 0.5, reason: "Mock taxonomy suggestion",
        })) });
        meta = {};
    } else if (p.purpose === "evaluation") {
        visible = JSON.stringify({
            // Đủ dài (≥ 80 từ) + có {{child}} + tiếng Việt để qua validateDraft (report-draft.ts).
            comment:
                "Trong kỳ học này, {{child}} đã có những tiến bộ rõ rệt cả về kỹ năng lẫn thái độ học tập. " +
                "Chúng tôi nhận thấy con tập trung tốt hơn trong các hoạt động nhóm, chủ động đặt câu hỏi và sẵn sàng thử " +
                "những thử thách mới mà trước đây còn e ngại. Con hoàn thành các bài thực hành đúng hạn và biết tự kiểm tra lại kết quả. " +
                "Ở phần vận động, con phối hợp tay mắt ổn định hơn và tuân thủ luật chơi tốt. " +
                "Chúng tôi mong gia đình tiếp tục đồng hành để con phát huy sự tự tin và tinh thần hợp tác trong kỳ tới. (mock)",
            strengths: ["Tập trung tốt"],
            improvements: ["Làm việc nhóm"],
            next_steps: ["Đăng ký khoá tiếp theo"],
        });
        meta = {};
    } else {
        visible = `Dạ, em đã nhận câu hỏi: "${q}". Đây là câu trả lời **mock** (LLM_MODE=mock).${toolNote} Anh/chị muốn em tư vấn thêm về lớp nào ạ?`;
        // Khách xưng tên ("tên mình là X" / "my name is X") → lead_state.parent_name (test cập nhật tên vào lead).
        const nm = /(?:tên (?:tôi|mình|em|anh|chị) là|my name is)\s+([^\s.,!?]+)/i.exec(q)?.[1];
        meta = {
            lead_state: nm ? { parent_name: nm } : {},
            suggest: ["Học phí bao nhiêu?", "Lịch học thế nào?", "Có học thử không?"],
            answered: true,
            source: "none",
        };
    }

    const full = p.purpose === "evaluation" || p.purpose === "skill-mapping" || p.purpose === "growth-profile"
        ? visible
        : `${visible}\n${META_SENTINEL}\n${JSON.stringify(meta)}`;
    // Token ~4 ký tự để mô phỏng stream thật.
    const tokens = full.match(/.{1,4}/gs) ?? [];
    let content = "";
    let ttft: number | null = null;
    let aborted = false;
    for (const tk of tokens) {
        if (p.signal?.aborted) {
            aborted = true;
            break;
        }
        if (p.purpose !== "growth-profile") await sleep(8);
        if (ttft === null) ttft = Date.now() - t0;
        content += tk;
        p.onToken?.(tk);
    }
    // Abort giữa stream: SDK openai không bao giờ nhận được chunk usage → usage rỗng.
    const usage = aborted
        ? { promptTokens: 0, cachedTokens: 0, completionTokens: 0 }
        : { promptTokens: 1200, cachedTokens: 1000, completionTokens: tokens.length };
    return {
        content,
        toolCalls: [],
        usage,
        costUsd: 0,
        latencyMs: Date.now() - t0,
        ttftMs: ttft,
        model: "mock",
        finishReason: aborted ? null : "stop",
    };
}
