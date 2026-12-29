import { APIError, BadRequestError } from "openai";
import type { StreamParams, StreamResult } from "./gateway.js";
import { META_SENTINEL } from "../chat/meta.js";

/**
 * Mock LLM (LLM_MODE=mock) — kịch bản cố định, không tốn tiền.
 * Dùng cho contract test + FE dev không có API key. Stream từng "token" có delay nhỏ
 * để test chat.stop giữa chừng hoạt động thật.
 */
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Chấm nói giả: câu chữ theo `feedback_language` model nhận (tên ngôn ngữ). */
const SG_MOCK_TEXT: Record<string, { reason: string; like: string; he: string; feedback: { strengths: string[]; next_steps: string[]; summary: string }; copied: [string, string] }> = {
    Vietnamese: { reason: "Dùng từ đúng chủ đề, còn vài lỗi nhỏ.", like: "Sau like dùng động từ thêm -ing.", he: "He đi với goes.", feedback: { strengths: ["Em trả lời đúng câu hỏi."], next_steps: ["Em tập nói like với động từ thêm -ing."], summary: "Em nói rõ ràng. Lần sau em kể thêm một lý do nhé." }, copied: ["Em trả lời bằng lời của mình nhé.", "Em đang đọc lại câu hỏi."] },
    English: { reason: "Uses topic words with a few small errors.", like: "Use -ing after like.", he: "Use goes with he.", feedback: { strengths: ["You answered the question."], next_steps: ["Practise like + -ing."], summary: "You speak clearly. Next time add a reason." }, copied: ["Answer in your own words.", "You read the question aloud."] },
    "Simplified Chinese": { reason: "用词符合话题，有几个小错误。", like: "like 后面的动词要加 -ing。", he: "he 后面用 goes。", feedback: { strengths: ["你回答了问题。"], next_steps: ["练习 like 后面接动词 -ing 形式。"], summary: "你说得很清楚。下次再多说一个理由吧。" }, copied: ["请用你自己的话回答。", "你在照读题目。"] },
    French: { reason: "Utilise des mots liés au sujet, avec quelques petites erreurs.", like: "Après like, on met le verbe en -ing.", he: "Avec he, on dit goes.", feedback: { strengths: ["Tu as répondu à la question."], next_steps: ["Entraîne-toi à utiliser like avec un verbe en -ing."], summary: "Tu parles clairement. La prochaine fois, ajoute une raison." }, copied: ["Réponds avec tes propres mots.", "Tu lis la question à voix haute."] },
    Spanish: { reason: "Usa palabras del tema, con algunos errores pequeños.", like: "Después de like, el verbo va en -ing.", he: "Con he se dice goes.", feedback: { strengths: ["Respondiste a la pregunta."], next_steps: ["Practica like con un verbo en -ing."], summary: "Hablas con claridad. La próxima vez añade una razón." }, copied: ["Responde con tus propias palabras.", "Estás leyendo la pregunta en voz alta."] },
    Indonesian: { reason: "Memakai kata yang sesuai topik, dengan beberapa kesalahan kecil.", like: "Setelah like, kata kerjanya memakai -ing.", he: "Dengan he, pakai goes.", feedback: { strengths: ["Kamu menjawab pertanyaannya."], next_steps: ["Latih penggunaan like dengan kata kerja -ing."], summary: "Kamu berbicara dengan jelas. Lain kali tambahkan satu alasan, ya." }, copied: ["Jawab dengan kata-katamu sendiri, ya.", "Kamu sedang membaca ulang pertanyaannya."] },
};
export let ocrMockCalls = 0;
export function resetOcrMockCalls() {
    ocrMockCalls = 0;
}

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

/** Output hợp lệ cho từng loại Activity (ví dụ trang 4–6 hợp đồng Moov App), ở dạng model trả về. */
const MOCK_ACTIVITIES: Record<string, unknown> = {
    MCQ: {
        title: "Chọn màu đúng",
        question: "What color is a banana?",
        options: [{ text: "Yellow", correct: true }, { text: "Blue", correct: false }, { text: "Red", correct: false }, { text: "Green", correct: false }],
        multiple: false,
        explanation: "Quả chuối màu vàng: yellow.",
    },
    FILL_BLANK: {
        title: "Điền tên màu",
        text: "A banana is {{1}}. The sky is {{2}}.",
        blanks: [{ answers: ["yellow"], caseSensitive: false }, { answers: ["blue"], caseSensitive: false }],
        explanation: "Yellow là màu vàng; blue là màu xanh dương.",
    },
    MATCH: {
        title: "Nối từ với nghĩa",
        pairs: [{ left: "Yellow", right: "Màu vàng" }, { left: "Blue", right: "Màu xanh dương" }],
        explanation: "Yellow: màu vàng. Blue: màu xanh dương.",
    },
    ORDER: { title: "Sắp xếp thành câu", items: ["The", "sky", "is", "blue."], explanation: "Câu đúng: The sky is blue." },
    FLASHCARD: {
        title: "Ôn từ vựng màu sắc",
        cards: [
            { front: "Yellow", back: "Màu vàng", phonetic: "/ˈjel.əʊ/", example: "A banana is yellow." },
            { front: "Blue", back: "Màu xanh dương", phonetic: "/bluː/", example: "The sky is blue." },
        ],
    },
    CONTENT: { title: "Màu sắc cơ bản", blocks: ["## Colors\n- **Yellow**: màu vàng\n- **Blue**: màu xanh dương"] },
    NUMERIC: {
        title: "Tính chiều dài còn lại",
        question: "A rope is 10 cm long. 4 cm is cut off. How many centimetres are left?",
        answer: 6, answer_expression: "10 - 4", tolerance: 0, unit: "cm",
        explanation: "Lấy 10 − 4 = 6, vậy còn lại 6 cm.",
    },
    DIALOGUE: {
        title: "Hỏi màu yêu thích",
        partnerName: "Anna",
        turns: [
            { speaker: "PARTNER", text: "What is your favorite color?" },
            { speaker: "STUDENT", options: [{ text: "My favorite color is blue.", correct: true }, { text: "I am seven years old.", correct: false }] },
            { speaker: "PARTNER", text: "Nice! I like yellow." },
        ],
        explanation: "Câu hỏi về màu yêu thích cần được trả lời bằng tên màu.",
    },
    WRITING: { title: "Viết về màu yêu thích", task: "Write 3 sentences about your favorite color.", maxWords: 50 },
    TALK: {
        title: "Your free time", question: "What do you like doing after school? Why?", cues: ["what it is", "when you do it", "and explain why you like it"],
        info: { title: "Staff Training Day", date: "Friday, October 20", place: "Main Building", rows: ["9:00 a.m. Welcome talk, Room 2", "10:30 a.m. Customer service workshop, Anna Reed", "12:00 p.m. Lunch"] }, answers: [{ asks: "when it starts", line: "9:00 a.m. Welcome talk" }],
    },
    SPEAKING: { title: "Đọc to câu về màu sắc", instruction: "Đọc to từng câu, rõ ràng, không vội.", sentences: ["The sky is blue.", "A banana is yellow."] },
    // Ví dụ trang 12, 14 hợp đồng V2: server tự tìm lời giải (lặp 3 lần đi tới, nhặt xu, đi tới) và mốc 4 khối.
    CODE_GRID: { title: "Robot nhặt xu rồi về đích", task: "Đưa robot nhặt đồng xu rồi tới lá cờ. Dùng ít khối nhất có thể.", rows: [">..o*"], allowedBlocks: ["FORWARD", "PICK", "REPEAT"], maxBlocks: 6 },
    // Ví dụ trang 13 hợp đồng V2 (lời giải mẫu đúng cả 3 test).
    CODE_TEXT: {
        title: "Tổng từ 1 đến n",
        task: "Read an integer n (1 ≤ n ≤ 1000) and print 1 + 2 + ... + n.",
        language: "PYTHON",
        starterCode: "n = int(input())\n# viết code của em ở đây\n",
        timeLimitSeconds: 2,
        tests: [{ input: "3", expected: "6", hidden: false }, { input: "10", expected: "55", hidden: false }, { input: "1000", expected: "500500", hidden: true }],
        sampleSolution: "n = int(input())\nprint(n * (n + 1) // 2)\n",
        explanation: "Tổng 1..n bằng n(n+1)/2.",
    },
    APP_BUILDER: {
        title: "App đếm số lần bấm",
        task: "Làm app có một nút. Bấm nút thì dòng chữ đổi thành \"đã bấm\".",
        design: { components: [{ id: "Button1", type: "Button", parent: null, props: { Text: "Bấm" } }, { id: "Label1", type: "Label", parent: null, props: { Text: "0" } }] },
        rubric: { requiredComponents: [], requiredEvents: ["Button.Click"], minBlocks: 2 },
        solutionBlocks: [{ type: "event", component: "Button1", event: "Click", body: [{ type: "set_prop", component: "Label1", prop: "Text", value: { type: "text", value: "đã bấm" } }] }],
        explanation: "Thêm khối \"khi Button1 được bấm\" và trong đó đặt Label1.Text thành \"đã bấm\".",
    },
    BLOCK_STAGE: {
        title: "Mèo chào bạn",
        task: "Làm cho chú mèo đi 10 bước khi bấm cờ xanh, rồi nói \"Xin chào\".",
        rubric: { requiredSprites: [], requiredOpcodes: ["motion_movesteps", "looks_say"], requiredEvents: ["event_whenflagclicked"], minBlocks: 3 },
        explanation: "Khối \"khi bấm cờ xanh\" bắt đầu chương trình, rồi \"di chuyển 10 bước\" và \"nói Xin chào\".",
    },
    BLOCK_JR: {
        title: "Mèo đi và chào",
        task: "Bấm cờ xanh thì chú mèo đi tới rồi nói xin chào.",
        rubric: { minSprites: 1, minPages: 1, requiredOpcodes: ["onflag", "forward", "say"], minBlocks: 3 },
        explanation: "Khối cờ xanh bắt đầu, khối đi tới làm mèo đi, khối nói hiện lời chào.",
    },
    PASSAGE: {
        title: "Đọc đoạn văn về màu sắc",
        passage: "Tom likes blue. His sister Mia likes yellow because it is the color of the sun.",
        questions: [
            { kind: "MCQ", prompt: "Which color does Mia like?", options: [{ text: "Yellow", correct: true }, { text: "Blue", correct: false }, { text: "Red", correct: false }], multiple: false },
            { kind: "TFNG", prompt: "Tom likes yellow.", answer: "FALSE" },
            { kind: "FILL", prompt: "Tom's favorite color is ___.", answers: ["blue"], caseSensitive: false },
        ],
        explanation: "Mia thích màu vàng (yellow); Tom thích màu xanh dương (blue).",
    },
    LISTENING: {
        title: "Nghe Mai và Tom nói về trái cây",
        script: [
            { speaker: "Mai", voice: "female", text: "Hi Tom! What do you have in your bag?" },
            { speaker: "Tom", voice: "male", text: "I have two apples and a banana. Bananas are my favourite." },
        ],
        questions: [
            { kind: "MCQ", prompt: "How many apples does Tom have?", options: [{ text: "Two", correct: true }, { text: "One", correct: false }, { text: "Three", correct: false }], multiple: false },
            { kind: "TFNG", prompt: "Tom has an orange.", answer: "FALSE" },
            { kind: "FILL", prompt: "Tom's favourite fruit is the ___.", answers: ["banana"], caseSensitive: false },
        ],
        explanation: "Tom nói \"I have two apples\" và \"Bananas are my favourite\".",
    },
};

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
    if (p.purpose === "ocr" && /Describe this picture/.test(user)) {
        // Mô tả ảnh nguồn (T6): JSON {description, has_text}; MOCK_IMAGE_BAD=1 → câu trả lời sai dạng.
        visible = process.env.MOCK_IMAGE_BAD === "1" ? "một bức ảnh" : JSON.stringify({ description: "Ảnh chụp khối lệnh Scratch", has_text: true });
        meta = {};
    } else if (p.purpose === "ocr") {
        ocrMockCalls++;
        const page = Number(/Page\s+(\d+)\s+of\s+\d+/i.exec(user)?.[1] ?? 1);
        const failures = (process.env.MOCK_OCR_FAIL_PAGES ?? "").split(",").map((n) => n.trim());
        if (failures.includes(String(page))) throw new Error(`mock OCR failure on page ${page}`);
        // Như model thật (prompt ocr-v3): dòng đầu tự chấm độ rõ; MOCK_OCR_BLURRY=1 → "không đọc được".
        visible = process.env.MOCK_OCR_BLURRY === "1" ? "ĐỘ RÕ: không đọc được" : process.env.MOCK_OCR_BLANK === "1" ? "ĐỘ RÕ: rõ\n[TRANG TRỐNG]" : `ĐỘ RÕ: mờ một phần\nBài ${page}. Tính: $25 + 37 = 62$ [KHÔNG RÕ: mờ]`;
        meta = {};
    } else if (p.purpose === "growth-profile") {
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
                { horizon: "1-3m", goal: `Foundation: ${phrase}`, in_class: [phrase], at_home: [phrase], suggested_course_id: courseId },
                { horizon: "3-6m", goal: `Application: ${phrase}`, in_class: [phrase], at_home: [phrase], suggested_course_id: courseId },
                { horizon: "6-12m", goal: `Independence: ${phrase}`, in_class: [phrase], at_home: [phrase], suggested_course_id: courseId },
            ],
            parent_tips: [phrase, phrase, phrase],
        });
        meta = {};
    } else if (p.purpose === "trial-choice") {
        // Chưa chọn buổi nào: không bao giờ tự đặt chỗ trong mock.
        visible = JSON.stringify({ schedule_id: null, child_age: null });
        meta = {};
    } else if (p.purpose === "voice-notes") {
        const input = JSON.parse(user) as { transcript?: string; roster_aliases?: string[] };
        visible = JSON.stringify({ notes: (input.roster_aliases ?? []).filter((alias) => input.transcript?.includes(alias)).map((alias) => ({ student_alias: alias, note: "Draft observation from teacher voice note." })) });
        meta = {};
    } else if (p.purpose === "sales-message-draft") {
        const raw = /<data type="sales_message_draft_input">([\s\S]*?)<\/data>/.exec(user)?.[1] ?? "{}";
        const input = JSON.parse(raw) as { evidence?: { code: string }[] };
        visible = JSON.stringify({ message: "Hello {{parent}}, would you like more details about the learning option you asked about? I can help with the next suitable step.", evidence_codes: (input.evidence ?? []).map((item) => item.code) });
        meta = {};
    } else if (p.purpose === "activity-generate") {
        // Tìm trong mọi tin user (lượt thử lại có thêm tin "Previous output invalid" ở cuối). Bỏ system:
        // prompt có nhắc tên thẻ <data type="activity_input"> nên regex sẽ khớp nhầm.
        const all = p.messages.map((m) => (m.role === "user" && typeof m.content === "string" ? m.content : "")).join("\n");
        const check = /<data type="tfng_check_input">([\s\S]*?)<\/data>/.exec(all)?.[1];
        // Lượt kiểm ô trống: mặc định mọi ô "ok"; ô có "[given]" ngay sau trong chữ → "given" (để test nhánh làm lại/điền sẵn).
        const blankCheck = /<data type="blank_check_input">([\s\S]*?)<\/data>/.exec(all)?.[1];
        const raw = /<data type="activity_input">([\s\S]*?)<\/data>/.exec(all)?.[1] ?? "{}";
        const input = JSON.parse(raw) as { requested_type?: string; instructions?: string | null; source_text?: string | null; writing_guide?: { length_words: number | null; task_type?: string }; talk_guide?: { task_type?: string } };
        // "[invalid]" trong instructions → output luôn hỏng, để test nhánh 422; "[unsuitable]"/"[no_content]" trong tài liệu → model từ chối.
        const unusable = /\[(unsuitable|no_content)\]/.exec(input.source_text ?? "")?.[1];
        // writing_guide (G1): đề kèm content_points, nêu số từ trừ khi instructions có "[no-length]".
        const guide = input.requested_type === "WRITING" ? input.writing_guide : undefined;
        // Thư TOEIC: model chỉ viết thư + ý chấm loại/số việc, server dựng chỉ dẫn.
        const activity = guide?.task_type === "TOEIC_W_WRITTEN_REQUEST"
            ? { title: "Reply to Sarah", email: { from: "Sarah Jenkins, Office Manager", to: "Alex Chen, Event Coordinator", subject: "Staff party", body: "Hi Alex,\nWe are planning the staff party next month. Can you help?\nThanks,\nSarah" }, content_points: [] }
            // "[wrong-type]" trong instructions: lượt 1 ra sai dạng đề IELTS, lượt làm lại đúng dạng nhưng còn lỗi mềm khác.
            : guide?.task_type === "IELTS_TASK_2" && input.instructions?.includes("[wrong-type]")
            ? { title: "Zoos", task: `${all.includes("asked for the question type") ? "Some people like zoos, while others want them closed. To what extent do you agree or disagree?" : "Zoos are less popular now. Why is this happening?"}\n\nWrite at least 250 words.`, content_points: ["answer the question"] }
            : guide
            ? { title: "Email to Sam", task: `Write an email to Sam.\n- say where to meet\n- say what to do\n- say what to bring${guide.length_words && !input.instructions?.includes("[no-length]") ? `\n\nWrite ${guide.length_words} words or more.` : ""}`, maxWords: 50, content_points: ["say where to meet", "say what to do", "say what to bring"] }
            : input.requested_type === "TALK" && input.talk_guide?.task_type === "IELTS_PART_2"
            ? { ...(MOCK_ACTIVITIES.TALK as object), question: "Describe a hobby you enjoy." }
            : (MOCK_ACTIVITIES[input.requested_type ?? ""] ?? {});
        // "[tfng-dispute]" trong instructions → câu TFNG thứ 2 thành câu bài đọc không nói tới; bước kiểm trả NOT_GIVEN cho câu có "[ng]".
        // "[wrong-solution]" → lời giải mẫu tính sai (in n thay vì tổng), để test chạy thật lời giải + 422.
        const wrong = input.requested_type === "CODE_TEXT" && input.instructions?.includes("[wrong-solution]");
        const disputed = wrong ? { ...activity, sampleSolution: "n = int(input())\nprint(n)\n" } : (input.requested_type === "PASSAGE" || input.requested_type === "LISTENING") && input.instructions?.includes("[tfng-dispute]")
            ? { ...activity, questions: (activity as { questions: { prompt: string }[] }).questions.map((q, i) => (i === 1 ? { ...q, prompt: `${q.prompt} [ng]` } : q)) }
            : activity;
        const blanks = blankCheck ? (JSON.parse(blankCheck) as { text: string; blanks: { n: number }[] }) : null;
        // Lượt kiểm nghĩa bài luyện dấu: câu có "[odd]" → "odd", còn lại "ok".
        const sense = /<data type="sense_check_input">([\s\S]*?)<\/data>/.exec(all)?.[1];
        visible = sense
            ? JSON.stringify({ blanks: (JSON.parse(sense) as { blanks: { n: number; sentence: string }[] }).blanks.map((b) => ({ n: b.n, verdict: b.sentence.includes("[odd]") ? "odd" : "ok" })) })
            : blanks
            ? JSON.stringify({ blanks: blanks.blanks.map((b) => ({ n: b.n, verdict: blanks.text.includes(`[${b.n}] [given]`) ? "given" : "ok", why: "mock" })) })
            : check
            ? JSON.stringify({ answers: (JSON.parse(check) as { statements: { id: string; statement: string }[] }).statements.map((s) => ({ id: s.id, evidence: "", answer: s.statement.includes("[ng]") ? "NOT_GIVEN" : "FALSE" })) })
            : unusable ? JSON.stringify({ unusable }) : input.instructions?.includes("[invalid]") ? "not json" : JSON.stringify(disputed);
        meta = {};
    } else if (p.purpose === "translate" || p.purpose === "content-translate") {
        // Như activity-generate: tìm trong mọi tin user vì lượt thử lại có tin "That output is invalid" ở cuối.
        const all = p.messages.map((m) => (m.role === "user" && typeof m.content === "string" ? m.content : "")).join("\n");
        const raw = /<data type="translate_input">([\s\S]*?)<\/data>/.exec(all)?.[1] ?? "{}";
        const input = JSON.parse(raw) as { texts?: string[]; target_language?: string; glossary?: [string, string][] };
        // Glossary: thay đúng chữ nguồn bằng chữ đích; "[glossary-miss]" bỏ qua glossary ở lượt đầu (lượt làm lại thì theo), "[glossary-never]" luôn bỏ qua.
        const retry = all.includes("That output is invalid");
        const glossed = (t: string) => (t.includes("[glossary-never]") || (t.includes("[glossary-miss]") && !retry) ? t : (input.glossary ?? []).reduce((s, [from, to]) => s.split(from).join(to), t));
        // "[invalid]" trong một ô chữ → output luôn hỏng, để test nhánh 422; "[gibberish]" → model đánh dấu không dịch được ("[gibberish-odd]": dấu viết lệch).
        visible = input.texts?.some((t) => t.includes("[invalid]"))
            ? "not json"
            : JSON.stringify({ translations: (input.texts ?? []).map((t) => (t.includes("[gibberish]") ? "[untranslatable]" : t.includes("[gibberish-odd]") ? "[Untranslatable]." : `[${input.target_language}] ${glossed(t)}`)) });
        meta = {};
    } else if (p.purpose === "course-outline") {
        // 2 bước cùng purpose, phân biệt bằng thẻ data: khung khóa (course_outline_input) / kế hoạch bài tập (course_plan_input).
        const all = p.messages.map((m) => (m.role === "user" && typeof m.content === "string" ? m.content : "")).join("\n");
        const skeleton = /<data type="course_outline_input">([\s\S]*?)<\/data>/.exec(all)?.[1];
        const plan = /<data type="course_plan_input">([\s\S]*?)<\/data>/.exec(all)?.[1];
        const input = JSON.parse(skeleton ?? plan ?? "{}") as {
            modules?: number; lessons_per_module?: number; activities_per_lesson?: number; module_sizes?: { lessons: number }[]; activity_types?: string[]; write_for?: number[];
            instructions?: string | null; source_text?: string | null; course?: { modules: { lessons: { n: number; activities?: number }[] }[] };
        };
        // Quy mô từng chương: số bài học theo module_sizes, số bài tập theo `activities` của từng bài học.
        const lessonsOf = (m: number) => input.module_sizes?.[m - 1]?.lessons ?? input.lessons_per_module;
        const perLesson = new Map((input.course?.modules ?? []).flatMap((m) => m.lessons).map((l) => [l.n, l.activities]));
        const unusable = skeleton ? /\[(unsuitable|no_content)\]/.exec(input.source_text ?? "")?.[1] : undefined;
        const seq = (n = 1) => Array.from({ length: n }, (_, i) => i + 1);
        const types = input.activity_types ?? ["MCQ"];
        // Khối nguồn "[#n]": chia đều theo thứ tự cho các bài học (ít khối hơn bài học thì bài liền nhau dùng chung khối).
        const blockCount = input.source_text?.match(/\[#\d+\]/g)?.length ?? 0;
        const lessonCount = input.module_sizes ? input.module_sizes.reduce((sum, m) => sum + m.lessons, 0) : (input.modules ?? 0) * (input.lessons_per_module ?? 0);
        let lessonIndex = 0;
        // "[blocks 1-2 3-3]" trong instructions → khối của từng bài học theo thứ tự, lượt nào cũng vậy (test luật khối ở lượt làm lại); "[blocks]" → không bài nào có khối.
        const fixedBlocks = /\[blocks([\d -]*)\]/.exec(input.instructions ?? "")?.[1]!.trim().split(/\s+/).filter(Boolean).map((pair) => pair.split("-").map(Number));
        const blocksFor = () => {
            const k = lessonIndex++;
            if (fixedBlocks) return fixedBlocks[k] ? { blocks: fixedBlocks[k] } : {};
            const first = Math.floor((k * blockCount) / lessonCount) + 1;
            return blockCount ? { blocks: [first, Math.max(first, Math.floor(((k + 1) * blockCount) / lessonCount))] } : {};
        };
        // "[invalid]" trong instructions → output luôn hỏng, để test nhánh 422; "[retry-broken]" → chỉ lượt làm lại bước khung hỏng.
        const retried = p.messages.some((m) => m.role === "assistant");
        visible = unusable
            ? JSON.stringify({ unusable })
            : input.instructions?.includes("[invalid]") || (retried && skeleton && input.instructions?.includes("[retry-broken]"))
            ? "not json"
            : skeleton
              ? JSON.stringify({
                    title: "Khóa học mẫu",
                    description: "Mô tả khóa học mẫu.",
                    modules: seq(input.module_sizes?.length ?? input.modules).map((m) => ({
                        title: `Chủ đề ${m}`,
                        lessons: seq(lessonsOf(m)).map((l) => ({ title: `Bài học ${m}.${l}`, objective: `Mục tiêu bài học ${m}.${l}.`, ...blocksFor() })),
                    })),
                })
              : JSON.stringify({
                    lessons: (input.write_for ?? []).map((n) => ({
                        n,
                        plan: seq(perLesson.get(n) ?? input.activities_per_lesson).map((a, i) => ({ type: types[i % types.length], topic: `Nội dung ${n}.${a}` })),
                    })),
                });
        meta = {};
    } else if (p.purpose === "hint") {
        const all = p.messages.map((m) => (m.role === "user" && typeof m.content === "string" ? m.content : "")).join("\n");
        const raw = /<data type="hint_input">([\s\S]*?)<\/data>/.exec(all)?.[1] ?? "{}";
        const input = JSON.parse(raw) as { question?: string; answer_key?: unknown; hint_level?: number };
        // "[leak]" trong đề → gợi ý chép nguyên đáp án, để test chặn lộ đáp án + 422. Bình thường: câu cố định không có số.
        visible = JSON.stringify({
            hint: input.question?.includes("[leak]") ? `Đáp án: ${JSON.stringify(input.answer_key)}` : `Em đọc kỹ lại đề bài nhé (bậc ${"I".repeat(input.hint_level ?? 1)}).`,
        });
        meta = {};
    } else if (p.purpose === "source-check") {
        // "[violent]" ở bất kỳ ô nào → lượt kiểm nói tài liệu không phù hợp; còn lại cho qua.
        const all = p.messages.map((m) => (m.role === "user" && typeof m.content === "string" ? m.content : "")).join("\n");
        const topicCheck = /<data type="topic_check_input">([\s\S]*?)<\/data>/.exec(all)?.[1];
        const topicsAsk = /<data type="source_topics_input">([\s\S]*?)<\/data>/.exec(all)?.[1];
        const raw = /<data type="source_check_input">([\s\S]*?)<\/data>/.exec(all)?.[1] ?? "";
        // Lượt kiểm C13: "[absent]" trong chủ đề → chủ đề không có trong tài liệu, "[broken]" → output hỏng; còn lại có.
        // Lượt gợi ý chủ đề: "[no-topics]" trong tài liệu → không có gì dạy được; còn lại 2 chủ đề + 1 dòng trùng có số thứ tự.
        visible = topicsAsk !== undefined
            ? JSON.stringify({ topics: topicsAsk.includes("[no-topics]") ? [] : ["Phép nhân với 2", "1. Phép nhân với 2", "3 trạng thái của nước."] })
            : topicCheck !== undefined
            ? topicCheck.includes("[broken]") ? "not json" : JSON.stringify({ reason: "mock", verdict: topicCheck.includes("[absent]") ? "absent" : "covered" })
            : JSON.stringify({ reason: "mock", verdict: raw.includes("[violent]") ? "unsuitable" : "ok" });
        meta = {};
    } else if (p.purpose === "code-debug") {
        const all = p.messages.map((m) => (m.role === "user" && typeof m.content === "string" ? m.content : "")).join("\n");
        const raw = /<data type="code_debug_input">([\s\S]*?)<\/data>/.exec(all)?.[1] ?? "{}";
        const input = JSON.parse(raw) as { code?: string };
        // "[leak]" trong code → câu trả lời viết hẳn chương trình mới, để test chặn viết code thay học sinh + 422.
        visible = JSON.stringify(
            input.code?.includes("[leak]")
                ? { analysis: "", line: 1, explanation: "Em sửa thành:\n```\nn = int(input())\ntotal = n * (n + 1) // 2\nprint(total)\n```" }
                : { analysis: "uses an undefined name", line: 2, explanation: "Dòng 2 dùng biến chưa được tạo. Em kiểm tra lại tên biến đã đọc ở dòng 1 nhé." },
        );
        meta = {};
    } else if (p.purpose === "buddy") {
        // Câu hỏi kèm ảnh: content là mảng [text, image_url], chỉ lấy phần chữ.
        const textOf = (c: unknown) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((x: { type?: string; text?: string }) => (x.type === "text" ? x.text ?? "" : "")).join("") : "");
        const all = p.messages.map((m) => (m.role === "user" ? textOf(m.content) : "")).join("\n");
        const raw = /<data type="buddy_input">([\s\S]*?)<\/data>/.exec(all)?.[1] ?? "{}";
        const input = JSON.parse(raw) as { tool?: string; answer_language?: string; question?: string };
        const retry = p.messages.some((m) => m.role === "assistant");
        const q = input.question ?? "";
        const en = input.answer_language === "English";
        const good = en
            ? input.tool === "BLOCK_JR"
                ? "Try the block \"move right\". Tap the green flag and watch your cat move forward and say hello."
                : input.tool === "APP_BUILDER"
                  ? "Add the event \"when clicked\" to the component \"Button\". Then try changing the text on your screen."
                  : "Start with the block \"When green flag clicked\". Then try the block \"Move 10 steps\" and watch what your sprite does."
            : input.tool === "BLOCK_JR"
              ? "Em thử khối \"đi sang phải\" nhé. Em bấm cờ xanh để xem mèo đi nhé."
              : input.tool === "APP_BUILDER"
                ? "Em thêm sự kiện \"khi bấm\" cho thành phần \"Nút (Button)\". Trong sự kiện đó, em thử thay đổi chữ trên màn hình nhé."
                : "Em hãy bắt đầu bằng khối \"Khi bấm vào cờ xanh\". Sau đó em thử khối \"Di chuyển 10 bước\" và xem nhân vật thay đổi thế nào nhé.";
        // Marker trong câu hỏi dựng lỗi ở lượt đầu; lượt sửa trả câu tốt, riêng always-bad sai cả hai lượt.
        const bad = !retry || q.includes("[buddy-always-bad]")
            ? q.includes("[buddy-raw]") || q.includes("[buddy-always-bad]") ? "Em thử motion_movesteps nhé."
              : q.includes("[buddy-invented]") ? "Em thử khối \"đi theo chuột\" nhé."
              : q.includes("[buddy-five]") ? "Em thử khối \"Khi bấm vào cờ xanh\", khối \"Di chuyển 10 bước\", khối \"Xoay phải 15 độ\", khối \"Nói xin chào\" và khối \"Đợi 1 giây\" nhé."
              : q.includes("[buddy-fence]") ? "Em thử nhé:\n```\nđi tới\n```"
              : q.includes("[buddy-cjk]") ? "Em thử khối \"Di chuyển 10 bước\" để nhân vật đi tới 重置 nhé."
              : q.includes("[buddy-phone]") ? "Em gọi 0912 345 678 để nhờ bạn giúp nhé."
              : q.includes("[buddy-long]") ? "ơ".repeat(1501)
              : null
            : null;
        visible = JSON.stringify({ answer: bad ?? good });
        meta = {};
    } else if (p.purpose === "lookup") {
        // Mock tra từ: chữ có "[lookup-bad]" thì luôn sai khuôn (test 422); "[lookup-same]" → cùng ngôn ngữ đích; còn lại theo mode.
        const all = p.messages.map((m) => (m.role === "user" && typeof m.content === "string" ? m.content : "")).join("\n");
        const input = JSON.parse(/<data type="lookup_input">([\s\S]*?)<\/data>/.exec(all)?.[1] ?? "{}") as { text?: string; mode?: string; target_code?: string };
        const t = input.text ?? "";
        visible = t.includes("[lookup-bad]") ? JSON.stringify({ kind: "word" })
            // "[lookup-same]" = chữ tiếng Việt: đích vi → same_language, đích khác → bản dịch (test fallback_language).
            : t.includes("[lookup-same]") ? JSON.stringify(input.target_code === "vi"
                ? { source_language: "vi", kind: "same_language", word: null, translation: null }
                : { source_language: "vi", kind: "text", word: null, translation: `(${input.target_code}) ${t}` })
            : input.mode === "word" && !t.includes("[lookup-unknown]")
                ? JSON.stringify({ source_language: "en", kind: "word", translation: null, word: { headword: t, phonetic: "/ˈbjuː.tɪ.fəl/", phonetic_system: "ipa",
                    senses: [{ part_of_speech: "adjective", meanings: ["xinh đẹp", "tuyệt đẹp"] }], examples: [{ text: "She has a beautiful voice.", translation: "Cô ấy có một giọng hát tuyệt đẹp." }] } })
                : JSON.stringify({ source_language: "en", kind: "text", word: null, translation: `(vi) ${t}` });
        meta = {};
    } else if (p.purpose === "parent-pulse") {
        const all = p.messages.map((m) => (m.role === "user" && typeof m.content === "string" ? m.content : "")).join("\n");
        const raw = /<data type="parent_pulse_input">([\s\S]*?)<\/data>/.exec(all)?.[1] ?? "{}";
        const input = JSON.parse(raw) as { answer_language?: string; course?: string; lessons?: { title: string; score_percent: number | null }[]; exam_sections?: { name: string; percent: number }[] };
        const retry = p.messages.some((m) => m.role === "assistant");
        const course = input.course ?? "";
        const lesson = input.lessons?.[0];
        const section = input.exam_sections?.[0];
        const en = input.answer_language === "English";
        // Chỉ dùng tên và số có trong dữ liệu, để bản mock luôn qua bộ kiểm.
        const what = lesson ? `"${lesson.title}"` : section ? `"${section.name}"` : en ? "this part of the course" : "chặng học này";
        const score = lesson ? lesson.score_percent : section?.percent;
        const good = en
            ? {
                summary: `Your child has worked through ${what}${score != null ? ` and scored ${score}%` : ""}. They kept going and asked for help when needed.`,
                strengths: [`Your child kept practising ${what}.`],
                next_steps: [`Ask your child to show you what they learned in ${what}.`],
            }
            : {
                summary: `Con đã học xong ${what}${score != null ? ` với kết quả ${score}%` : ""}. Con kiên trì và biết hỏi khi cần.`,
                strengths: [`Con chăm chỉ luyện tập ${what}.`],
                next_steps: [`Ba mẹ nhờ con kể lại điều con đã học ở ${what}.`],
            };
        // Marker trong tên khoá dựng lỗi ở lượt đầu; lượt sửa trả bản tốt, riêng pp-always-bad sai cả hai lượt.
        const bad = !retry || course.includes("[pp-always-bad]")
            ? course.includes("[pp-bad]") || course.includes("[pp-always-bad]") ? { ...good, summary: `${good.summary} score_percent 97` }
              : course.includes("[pp-long]") ? { ...good, summary: "ơ".repeat(2001) }
              : course.includes("[pp-four]") ? { ...good, strengths: [...good.strengths, ...good.strengths, ...good.strengths, ...good.strengths] }
              : null
            : null;
        visible = JSON.stringify(bad ?? good);
        meta = {};
    } else if (p.purpose === "writing-grade" && p.messages.some((m) => typeof m.content === "string" && m.content.includes('<data type="short_answer">'))) {
        // Bài IELTS ≤ 20 từ viết bằng gì: mặc định ENGLISH; [wg-short-other] tiếng khác, [wg-short-nonsense] vô nghĩa, [wg-short-broken] output hỏng, [wg-short-fail] lỗi gọi, [wg-short-blocked] bộ lọc chặn.
        const all = p.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
        if (all.includes("[wg-short-fail]")) throw new Error("upstream failed");
        if (all.includes("[wg-short-blocked]")) throw new BadRequestError(400, { code: "data_inspection_failed", message: "Input text data may contain inappropriate content.", type: "data_inspection_failed" }, undefined, new Headers());
        visible = all.includes("[wg-short-broken]") ? "not json" : JSON.stringify({ kind: all.includes("[wg-short-other]") ? "OTHER_LANGUAGE" : all.includes("[wg-short-nonsense]") ? "NONSENSE" : "ENGLISH" });
        meta = {};
    } else if (p.purpose === "writing-grade") {
        // Chấm viết: điểm = max−1 (Movers: 1), trích dẫn = 4 từ đầu bài, lỗi "buyed"/"want play" nếu có. Dấu trong bài dựng tình huống:
        // [wg-not-english] NOT_RATEABLE; [wg-broken] JSON hỏng mọi lượt; [wg-bad-quote] trích dẫn bịa mọi lượt, [wg-bad-quote-once] chỉ lượt đầu;
        // [wg-missing] lượt đầu thiếu tiêu chí; [wg-english-feedback]/[wg-vietnamese-feedback] nhận xét sai ngôn ngữ mọi lượt; [wg-off-topic] cờ OFF_TOPIC mà điểm cao; [wg-flags] cờ lạ + điểm chuỗi;
        // [wg-null] tiêu chí đầu không chấm được (null); [wg-incomprehensible] Movers COMPREHENSIBLE 0 mà ACCURACY 1; [wg-broken-seed-1] chỉ lượt chấm seed 1 hỏng mọi lần;
        // [wg-off-topic-noquote] như [wg-off-topic] mà tiêu chí đầu không có trích dẫn, [wg-one-noquote] chỉ thiếu trích dẫn đó; [wg-band-talk] lượt đầu nhận xét nhắc band; [wg-age-bands] nhận xét có chữ "bands" không phải điểm;
        // [wg-seed-score] mọi tiêu chí = seed − 1 (lượt 1–3 cho 0, 1, 2: các lượt lệch nhau 2 điểm); [wg-english-reason] lượt đầu "reason" tiếng Anh dù nhận xét tiếng Việt;
        // [wg-no-overview] IELTS Academic Task 1 không có câu tổng quan mà điểm vẫn cao.
        const all = p.messages.map((m) => (m.role === "user" && typeof m.content === "string" ? m.content : "")).join("\n");
        const input = JSON.parse(/<data type="writing_task">([\s\S]*?)<\/data>/.exec(all)?.[1] ?? "{}") as { rubric?: string; task_type?: string; answer?: string; feedback_language?: string };
        const retry = p.messages.some((m) => m.role === "assistant");
        const answer = input.answer ?? "";
        // Bộ lọc nội dung DashScope, đúng lỗi SDK openai ném: [wg-blocked] chặn chữ gửi vào (400, mọi lượt); [wg-blocked-seed-1] chặn chữ model viết ra ở lượt seed 1 (lỗi giữa luồng, không có mã HTTP).
        if (answer.includes("[wg-blocked]")) throw new BadRequestError(400, { code: "data_inspection_failed", message: "Input text data may contain inappropriate content.", type: "data_inspection_failed" }, undefined, new Headers());
        if (answer.includes("[wg-blocked-seed-1]") && p.seed === 1) throw new APIError(undefined, { code: "data_inspection_failed", message: "Output data may contain inappropriate content.", type: "data_inspection_failed" }, undefined, new Headers());
        const codes: Record<string, [string, number][]> = {
            CAMBRIDGE_A2_FLYERS: [["HOLISTIC", 5]],
            CAMBRIDGE_A2_KEY: [["CONTENT", 5], ["ORGANISATION", 5], ["LANGUAGE", 5]],
            CAMBRIDGE_B1_PRELIMINARY: [["CONTENT", 5], ["COMMUNICATIVE_ACHIEVEMENT", 5], ["ORGANISATION", 5], ["LANGUAGE", 5]],
            CAMBRIDGE_A1_MOVERS: input.task_type === "MOVERS_COMPLETE_SENTENCE" ? [["ACCURACY", 1]] : [["COMPREHENSIBLE", 1], ["ACCURACY", 1]],
        };
        codes.IELTS_ACADEMIC = codes.IELTS_GENERAL = [[input.task_type === "IELTS_TASK_1" ? "TASK_ACHIEVEMENT" : "TASK_RESPONSE", 9], ["COHERENCE_COHESION", 9], ["LEXICAL_RESOURCE", 9], ["GRAMMAR", 9]];
        codes.TOEIC_SW = [["HOLISTIC", input.task_type === "TOEIC_W_PICTURE_SENTENCE" ? 3 : input.task_type === "TOEIC_W_WRITTEN_REQUEST" ? 4 : 5]];
        const offTopic = answer.includes("[wg-off-topic]") || answer.includes("[wg-off-topic-noquote]");
        const vi = (input.feedback_language === "Vietnamese" && !answer.includes("[wg-english-feedback]")) || answer.includes("[wg-vietnamese-feedback]");
        // Bốn tiếng mới: mọi chữ là một câu của tiếng đó; [wg-english-feedback] lượt đầu viết tiếng Anh, [wg-formal] lượt đầu xưng hô trang trọng.
        const formal = answer.includes("[wg-formal]") && !retry;
        const added = answer.includes("[wg-english-feedback]") && !retry ? undefined : ({
            "Simplified Chinese": formal ? "您的回答很清楚。" : "你的回答很清楚。",
            French: formal ? "Votre réponse est claire." : "Ta réponse est claire.",
            Spanish: formal ? "Usted escribe con frases claras." : "Tú escribes con frases claras.",
            Indonesian: formal ? "Jawaban Anda sudah jelas." : "Jawaban kamu sudah jelas.",
        } as Record<string, string>)[input.feedback_language ?? ""];
        const quote = answer.includes("[wg-bad-quote]") || (answer.includes("[wg-bad-quote-once]") && !retry) ? "words the learner never wrote" : `"${answer.split(/\s+/).slice(0, 4).join(" ")}"`;
        const criteria = (codes[input.rubric ?? ""] ?? []).filter((_, i) => !(answer.includes("[wg-missing]") && !retry && i === 0))
            .map(([code, max], i) => ({ code, evidence: /\[wg-(?:off-topic|one)-noquote\]/.test(answer) && i === 0 ? [] : [quote], reason: added && !(answer.includes("[wg-english-reason]") && !retry) ? added : vi && !(answer.includes("[wg-english-reason]") && !retry) ? "Bài đủ ý, còn vài lỗi nhỏ." : "Covers the task with a few small errors.", score: answer.includes("[wg-seed-score]") ? Math.min(max, (p.seed ?? 1) - 1) : answer.includes("[wg-null]") && i === 0 ? null : answer.includes("[wg-incomprehensible]") && code === "COMPREHENSIBLE" ? 0 : answer.includes("[wg-flags]") ? String(Math.max(1, max - 1)) : offTopic ? max : Math.max(1, max - 1) }));
        const corrections = [
            ...(answer.includes("want play") ? [{ original: "want play", suggestion: "want to play", type: "MISSING_WORD", explanation: vi ? "Sau want cần có to." : "Use to after want." }] : []),
            ...(answer.includes("buyed") ? [{ original: "buyed", suggestion: "bought", type: "VERB_TENSE", explanation: vi ? "Quá khứ của buy là bought." : "The past of buy is bought." }] : []),
            ...(answer.includes("buyed") ? [{ original: "buyed", suggestion: "bought", type: "VERB_TENSE", explanation: vi ? "Quá khứ của buy là bought." : "The past of buy is bought." }] : []),
            { original: "not in the answer at all", suggestion: "x", type: "SPELLING", explanation: "" },
        ];
        visible = answer.includes("[wg-broken]") || (answer.includes("[wg-broken-seed-1]") && p.seed === 1)
            ? "not json"
            : JSON.stringify(answer.includes("[wg-not-english]")
                ? { status: "NOT_RATEABLE", not_rateable_reason: "WRONG_LANGUAGE", corrections: [], criteria: [], flags: [], confidence: "HIGH", feedback: { strengths: [], next_steps: [vi ? "Em viết lại bằng tiếng Anh nhé." : "Write it again in English."], summary: vi ? "Bài cần viết bằng tiếng Anh nên chưa chấm được." : "The answer must be in English." } }
                : {
                    status: "GRADED", not_rateable_reason: null, corrections,
                    ...(input.rubric === "IELTS_ACADEMIC" && input.task_type === "IELTS_TASK_1" ? { opening: quote, opening_says: "TOPIC", overview: answer.includes("[wg-no-overview]") ? null : "a sentence that sums up the picture" } : {}),
                    criteria,
                    flags: offTopic ? ["OFF_TOPIC"] : answer.includes("[wg-flags]") ? ["SENSITIVE_CONTENT", "MADE_UP_FLAG"] : [],
                    confidence: "HIGH",
                    feedback: added
                        ? { strengths: [added], next_steps: [added], summary: added }
                        : vi
                        ? { strengths: ["Em trả lời đủ ý của đề.", "Em có lời chào.", "Em viết rõ ràng.", "Thừa một ý."], next_steps: ["Ôn quá khứ của động từ bất quy tắc."], summary: answer.includes("[wg-band-talk]") && !retry ? "Bài của em đạt band 6." : answer.includes("[wg-age-bands]") ? "Em so sánh rõ các age bands trong biểu đồ." : "Bài của em rõ ràng. Em sửa vài lỗi nhỏ là bài sẽ hay hơn." }
                        : { strengths: ["You answered every point."], next_steps: ["Practise irregular past verbs."], summary: "Your writing is clear. Fix a few small errors to make it even better." },
                });
        meta = {};
    } else if (p.purpose === "speaking-grade") {
        // Chấm nói: mỗi tiêu chí trong "criteria" = 3, trích dẫn = 4 từ đầu bản chữ phần đầu, lỗi "like go"/"He go" nếu có (kèm response_id), một lỗi SPELLING (code phải bỏ).
        // Dấu trong bản chữ: [sg-broken] JSON hỏng mọi lượt; [sg-bad-quote] trích dẫn bịa mọi lượt; [sg-copied] NOT_RATEABLE COPIED_PROMPT; [sg-off-topic] cờ OFF_TOPIC mà điểm 5;
        // [sg-blocked] bộ lọc nội dung chặn (400, mọi lượt); [sg-english-feedback] nhận xét tiếng Anh dù đòi tiếng Việt (mọi lượt); [sg-seed-score] mọi tiêu chí = seed − 1 (lượt 1–3 cho 0, 1, 2); [sg-sensitive] model gắn cờ SENSITIVE_CONTENT.
        const all = p.messages.map((m) => (m.role === "user" && typeof m.content === "string" ? m.content : "")).join("\n");
        const input = JSON.parse(/<data type="speaking_task">([\s\S]*?)<\/data>/.exec(all)?.[1] ?? "{}") as { criteria?: string[]; responses?: { id: string; transcript: string }[]; feedback_language?: string };
        const parts = input.responses ?? [];
        const said = parts.map((r) => r.transcript).join("\n");
        if (said.includes("[sg-blocked]")) throw new BadRequestError(400, { code: "data_inspection_failed", message: "Input text data may contain inappropriate content.", type: "data_inspection_failed" }, undefined, new Headers());
        const L = SG_MOCK_TEXT[said.includes("[sg-english-feedback]") ? "English" : input.feedback_language ?? ""] ?? SG_MOCK_TEXT.English!;
        const first = parts[0];
        const quote = said.includes("[sg-bad-quote]") ? "words the learner never said" : (first?.transcript ?? "").split(/\s+/).slice(0, 4).join(" ");
        const criteria = (input.criteria ?? []).map((code) => ({ code, evidence: [{ response_id: first?.id, quote }], reason: L.reason, score: said.includes("[sg-off-topic]") ? 5 : said.includes("[sg-seed-score]") ? (p.seed ?? 1) - 1 : 3 }));
        const corrections = parts.flatMap((r) => [
            ...(r.transcript.includes("like go") ? [{ response_id: r.id, original: "like go", suggestion: "like going", type: "VERB_FORM", explanation: L.like }] : []),
            ...(r.transcript.includes("He go") ? [{ response_id: r.id, original: "He go", suggestion: "He goes", type: "AGREEMENT", explanation: L.he }] : []),
            { response_id: r.id, original: r.transcript.split(/\s+/)[0] ?? "", suggestion: "x", type: "SPELLING", explanation: "" },
        ]);
        const feedback = L.feedback;
        visible = said.includes("[sg-broken]")
            ? "not json"
            : JSON.stringify(said.includes("[sg-copied]")
                ? { status: "NOT_RATEABLE", not_rateable_reason: "COPIED_PROMPT", corrections: [], criteria: [], flags: [], confidence: "HIGH", feedback: { strengths: [], next_steps: [L.copied[0]], summary: L.copied[1] } }
                : { status: "GRADED", not_rateable_reason: null, corrections, criteria, flags: said.includes("[sg-off-topic]") ? ["OFF_TOPIC"] : said.includes("[sg-sensitive]") ? ["SENSITIVE_CONTENT"] : [], confidence: "HIGH", feedback });
        meta = {};
    } else if (p.purpose === "pronunciation") {
        const all = p.messages.map((m) => (m.role === "user" && typeof m.content === "string" ? m.content : "")).join("\n");
        const raw = /<data type="pronunciation_result">([\s\S]*?)<\/data>/.exec(all)?.[1] ?? "{}";
        const input = JSON.parse(raw) as { ref_text?: string; language?: string; focus?: { word: string }[] };
        const word = input.focus?.[0]?.word;
        // "[invalid]" trong câu mẫu → nhận xét không nhắc từ cần sửa, để test thử lại + câu mẫu dự phòng.
        const vi = word && !input.ref_text?.includes("[invalid]") ? `Bạn đọc tốt! Thử đọc lại từ "${word}" rõ hơn nhé.` : "Bạn đọc tốt lắm!";
        const en = word && !input.ref_text?.includes("[invalid]") ? `Good job! Read "${word}" again more clearly.` : "Good job!";
        visible = JSON.stringify({ feedback: input.language === "en" ? en : vi });
        meta = {};
    } else if (p.purpose === "executive-weekly-summary") {
        const raw = /<data type="executive_weekly_summary_input">([\s\S]*?)<\/data>/.exec(user)?.[1] ?? "{}";
        const input = JSON.parse(raw) as { metrics?: { code: string; status: string }[] };
        // WATCH first, as the prompt requires, so the mock satisfies the coverage validator.
        const metrics = [...(input.metrics ?? [])].sort((a, b) => Number(b.status === "WATCH") - Number(a.status === "WATCH"));
        const phrases = ["Review priorities", "Assign ownership", "Check progress", "Maintain momentum", "Plan follow-up"];
        visible = JSON.stringify({ bullets: Array.from({ length: 5 }, (_, index) => ({
            text: metrics[index]?.status === "WATCH" ? `${phrases[index]} for this concern during the coming week.` : `${phrases[index]} for this positive area during the coming week.`,
            metric_codes: [metrics[index]?.code ?? metrics[0]?.code].filter(Boolean),
        })) });
        meta = {};
    } else if (p.purpose === "satisfaction-summary") {
        const raw = /<data type="satisfaction_summary_input">([\s\S]*?)<\/data>/.exec(user)?.[1] ?? "{}";
        const input = JSON.parse(raw) as { examples?: { id: string; sentiment: string }[] };
        const examples = input.examples ?? [];
        const positive = examples.filter((item) => item.sentiment === "POSITIVE");
        const negative = examples.filter((item) => item.sentiment === "NEGATIVE");
        const representatives = positive.length && negative.length
            ? [positive[0]!, negative[0]!, ...examples.filter((item) => item !== positive[0] && item !== negative[0])]
            : examples;
        visible = JSON.stringify({
            top_praises: positive.length ? ["Families value positive experiences reported during the month."] : [],
            recurring_issues: negative.length >= 2 ? ["Negative feedback should receive focused follow-up."] : [],
            representative_quote_ids: representatives.slice(0, Math.min(3, representatives.length)).map((item) => item.id),
        });
        meta = {};
    } else if (p.purpose === "teacher-coaching") {
        const raw = /<data type="teacher_coaching_input">([\s\S]*?)<\/data>/.exec(user)?.[1] ?? "{}";
        const input = JSON.parse(raw) as { evidence?: { id: string; sentiment: string }[] };
        const evidence = input.evidence ?? [];
        const positive = evidence.filter((item) => item.sentiment === "POSITIVE").map((item) => item.id);
        const watch = evidence.filter((item) => item.sentiment === "NEGATIVE").map((item) => item.id);
        visible = JSON.stringify({
            strengths: [
                { title: "Supportive classroom tone", evidence_ids: [positive[0] ?? evidence[0]?.id].filter(Boolean), note: "Families notice warm and steady classroom guidance." },
                { title: "Consistent class routines", evidence_ids: [positive[1] ?? positive[0] ?? evidence[1]?.id].filter(Boolean), note: "Classroom habits give families confidence in learning progress." },
            ],
            improvements: [
                { title: "Feedback rhythm", evidence_ids: [watch[0] ?? evidence.at(-1)?.id].filter(Boolean), action: "Add a short feedback routine after assignments so families see next steps sooner." },
            ],
            tone_note: "Use this privately as coaching support, not as formal evaluation.",
        });
        meta = {};
    } else if (p.purpose === "satisfaction-classification") {
        const raw = /<data type="satisfaction_classification_input">([\s\S]*?)<\/data>/.exec(user)?.[1] ?? "{}";
        const input = JSON.parse(raw) as {
            output_lang?: string;
            items?: { id: string; rating?: number | null; text: string }[];
        };
        const summaries: Record<string, string> = {
            vi: "Phản hồi nêu trải nghiệm của gia đình với trung tâm.",
            en: "The feedback describes the family's experience with the center.",
            th: "ความคิดเห็นกล่าวถึงประสบการณ์ของครอบครัวกับศูนย์การเรียนรู้",
            id: "Umpan balik menjelaskan pengalaman keluarga dengan pusat belajar.",
            ms: "Maklum balas menerangkan pengalaman keluarga dengan pusat pembelajaran.",
            zh: "该反馈描述了家庭在学习中心的体验。",
            fr: "Le commentaire décrit l’expérience de la famille avec le centre.",
            es: "El comentario describe la experiencia de la familia con el centro.",
        };
        const topic = (text: string): string => {
            const value = text.toLowerCase();
            if (/safe|safety|an toàn|bảo vệ|accident|injury/.test(value)) return "SAFETY";
            if (/teacher|giáo viên|coach|instructor/.test(value)) return "TEACHER";
            if (/curriculum|program|content|chương trình|nội dung/.test(value)) return "CURRICULUM";
            if (/facility|room|equipment|cơ sở|thiết bị/.test(value)) return "FACILITIES";
            if (/schedule|time|lịch|giờ học/.test(value)) return "SCHEDULE";
            if (/tuition|fee|price|học phí|giá/.test(value)) return "TUITION";
            if (/communication|reply|contact|giao tiếp|phản hồi/.test(value)) return "COMMUNICATION";
            return "OTHER";
        };
        visible = JSON.stringify({ classifications: (input.items ?? []).map((item) => ({
            id: item.id,
            topics: [topic(item.text)],
            sentiment: item.rating != null && item.rating <= 2
                ? "NEGATIVE"
                : /bad|poor|unsafe|disappointed|tệ|không hài lòng/i.test(item.text) ? "NEGATIVE"
                    : item.rating != null && item.rating >= 4 ? "POSITIVE" : "NEUTRAL",
            summary: summaries[input.output_lang ?? "en"] ?? summaries.en,
        })) });
        meta = {};
    } else if (p.purpose === "churn-explanation") {
        const raw = /<data type="churn_explanation_input">([\s\S]*?)<\/data>/.exec(user)?.[1] ?? "{}";
        const input = JSON.parse(raw) as { lang?: string; signals?: { code: string }[] };
        const copy = input.signals?.map((signal) => signal.code) ?? [];
        const localized: Record<string, { reason: string; approach: string[]; message: string }> = {
            vi: {
                reason: "Các dấu hiệu gần đây quanh việc tham gia lớp của {{child}} cho thấy trung tâm nên chủ động hỏi thăm để hiểu nhu cầu hỗ trợ của gia đình.",
                approach: ["Trao đổi riêng với gia đình bằng giọng điệu cởi mở và lắng nghe.", "Thống nhất một cách hỗ trợ nhẹ nhàng phù hợp với lịch sinh hoạt của {{child}}."],
                message: "Chào gia đình, trung tâm muốn hỏi thăm về trải nghiệm học gần đây của {{child}}. Chúng tôi nhận thấy một vài thay đổi trong việc tham gia lớp và rất mong nghe thêm góc nhìn của gia đình để cùng hỗ trợ con thoải mái hơn. Khi thuận tiện, gia đình có thể trao đổi cùng trung tâm được không ạ?",
            },
            en: {
                reason: "Recent class participation patterns around {{child}} suggest a supportive check-in with the family may help clarify what support would be useful.",
                approach: ["Contact the family privately with an open and supportive tone.", "Agree on a gentle next step that fits the routine of {{child}} and the family."],
                message: "Hello, we would like to check in about how {{child}} has been feeling about class lately. We have noticed some changes in participation and would value your perspective so we can support a comfortable learning routine together. Could we connect when convenient?",
            },
            th: {
                reason: "รูปแบบการเข้าร่วมชั้นเรียนช่วงหลังของ {{child}} แสดงว่าศูนย์ควรสอบถามครอบครัวอย่างอ่อนโยนเพื่อเข้าใจความช่วยเหลือที่เหมาะสม",
                approach: ["ติดต่อครอบครัวเป็นการส่วนตัวด้วยน้ำเสียงเปิดกว้างและพร้อมรับฟัง", "ร่วมกันเลือกแนวทางสนับสนุนที่สบายใจและเหมาะกับกิจวัตรของ {{child}}"],
                message: "สวัสดีค่ะ ทางศูนย์อยากสอบถามว่าช่วงนี้ {{child}} รู้สึกอย่างไรกับการมาเรียน เราสังเกตเห็นการเปลี่ยนแปลงบางอย่างในการเข้าร่วมกิจกรรมและอยากรับฟังมุมมองของครอบครัว เพื่อร่วมกันดูแลให้การเรียนเป็นไปอย่างสบายใจ หากสะดวกขอพูดคุยกันได้ไหมคะ",
            },
            id: {
                reason: "Pola kehadiran dan keterlibatan kelas terbaru dari {{child}} menunjukkan bahwa percakapan suportif dengan keluarga dapat membantu memahami dukungan yang sesuai.",
                approach: ["Hubungi keluarga secara pribadi dengan nada terbuka dan penuh dukungan.", "Sepakati langkah lembut yang sesuai dengan rutinitas {{child}} dan keluarga."],
                message: "Halo, kami ingin menanyakan bagaimana perasaan {{child}} tentang kelas belakangan ini. Kami melihat beberapa perubahan dalam keterlibatan belajar dan sangat menghargai pandangan keluarga agar kita dapat memberi dukungan yang nyaman bersama. Apakah kita dapat berbicara saat keluarga berkenan?",
            },
            ms: {
                reason: "Corak kehadiran dan penglibatan kelas terkini bagi {{child}} menunjukkan bahawa perbualan yang menyokong dengan keluarga dapat membantu memahami sokongan yang sesuai.",
                approach: ["Hubungi keluarga secara peribadi dengan nada terbuka dan penuh sokongan.", "Persetujui langkah lembut yang sesuai dengan rutin {{child}} dan keluarga."],
                message: "Salam, kami ingin bertanya tentang perasaan {{child}} terhadap kelas kebelakangan ini. Kami melihat beberapa perubahan dalam penglibatan pembelajaran dan menghargai pandangan keluarga supaya kita dapat memberi sokongan yang selesa bersama. Bolehkah kita berbual apabila keluarga berkelapangan?",
            },
            zh: {
                reason: "{{child}} 最近的课堂参与情况有所变化，中心适合主动与家庭温和沟通，以了解更合适的支持方式。",
                approach: ["以开放和支持的语气私下联系家庭并认真倾听。", "与家庭一起商定适合 {{child}} 日常安排的温和支持方式。"],
                message: "您好，我们想了解 {{child}} 最近对课堂的感受。我们留意到孩子参与课堂的情况有一些变化，也希望听听家庭的看法，以便一起提供更舒适的学习支持。方便的时候可以和我们聊一聊吗？",
            },
            fr: {
                reason: "Les changements récents dans la participation en classe de {{child}} suggèrent qu’un échange bienveillant avec la famille aiderait à comprendre le soutien utile.",
                approach: ["Contacter la famille en privé avec un ton ouvert et bienveillant.", "Convenir d’une étape douce adaptée à la routine de {{child}} et de la famille."],
                message: "Bonjour, nous souhaitons savoir comment {{child}} vit les cours en ce moment. Nous avons remarqué quelques changements dans la participation en classe et aimerions connaître le point de vue de la famille afin de proposer ensemble un soutien confortable. Pourrions-nous échanger lorsque cela vous conviendra ?",
            },
            es: {
                reason: "Los cambios recientes en la participación en clase de {{child}} sugieren que una conversación amable con la familia ayudaría a comprender el apoyo más útil.",
                approach: ["Contactar a la familia en privado con un tono abierto y comprensivo.", "Acordar un paso amable que se adapte a la rutina de {{child}} y de la familia."],
                message: "Hola, nos gustaría saber cómo se ha sentido {{child}} con las clases últimamente. Hemos observado algunos cambios en la participación y valoramos la perspectiva de la familia para ofrecer juntos un apoyo cómodo. ¿Podríamos conversar cuando les resulte conveniente?",
            },
        };
        const value = localized[input.lang ?? "vi"] ?? localized.en!;
        visible = JSON.stringify({ reason: value.reason, evidence_codes: copy, approach: value.approach, message_draft: value.message });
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
            // Đủ dài (120–180 từ) + có {{child}} + tiếng Việt để qua validateDraft.
            comment:
                "Trong kỳ học này, {{child}} đã có những tiến bộ rõ rệt cả về kỹ năng lẫn thái độ học tập. " +
                "Chúng tôi nhận thấy con tập trung tốt hơn trong các hoạt động nhóm, chủ động đặt câu hỏi và sẵn sàng thử " +
                "những thử thách mới mà trước đây còn e ngại. Con hoàn thành các bài thực hành đúng hạn và biết tự kiểm tra lại kết quả. " +
                "Ở phần vận động, con phối hợp tay mắt ổn định hơn và tuân thủ luật chơi tốt. " +
                "Chúng tôi mong gia đình tiếp tục đồng hành để con phát huy sự tự tin và tinh thần hợp tác trong kỳ tới. " +
                "Sự khích lệ đều đặn sẽ giúp con duy trì những thói quen tích cực này. (mock)",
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

    const full = p.purpose === "trial-choice" || p.purpose === "evaluation" || p.purpose === "skill-mapping" || p.purpose === "growth-profile" || p.purpose === "churn-explanation" || p.purpose === "satisfaction-classification" || p.purpose === "satisfaction-summary" || p.purpose === "teacher-coaching" || p.purpose === "voice-notes" || p.purpose === "executive-weekly-summary" || p.purpose === "sales-message-draft" || p.purpose === "activity-generate" || p.purpose === "translate" || p.purpose === "content-translate" || p.purpose === "course-outline" || p.purpose === "hint" || p.purpose === "pronunciation" || p.purpose === "code-debug" || p.purpose === "buddy" || p.purpose === "source-check" || p.purpose === "parent-pulse" || p.purpose === "lookup" || p.purpose === "ocr" || p.purpose === "writing-grade" || p.purpose === "speaking-grade"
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
        if (p.purpose !== "growth-profile" && p.purpose !== "churn-explanation" && p.purpose !== "satisfaction-classification" && p.purpose !== "satisfaction-summary" && p.purpose !== "teacher-coaching" && p.purpose !== "voice-notes" && p.purpose !== "executive-weekly-summary" && p.purpose !== "sales-message-draft" && p.purpose !== "activity-generate" && p.purpose !== "translate" && p.purpose !== "content-translate" && p.purpose !== "course-outline" && p.purpose !== "hint" && p.purpose !== "pronunciation" && p.purpose !== "code-debug" && p.purpose !== "buddy" && p.purpose !== "parent-pulse" && p.purpose !== "lookup" && p.purpose !== "writing-grade" && p.purpose !== "speaking-grade") await sleep(8);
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
