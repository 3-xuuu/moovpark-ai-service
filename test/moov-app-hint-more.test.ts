import { describe, expect, it, vi } from "vitest";
import { buildHintMessages, claimsAttempt, findLeak, generateHint, nearMissHint, oneWrongHint, prepareHint, templateHint, type HintRequestT, type PreparedHint } from "../src/evaluation/hint.js";

/** Gợi ý đợt 2 (BE 10/12): bài dự án, MATCH, ORDER, PASSAGE, DIALOGUE + L3, L5. */

const req = (activity: object, student_answer: object, extra: Partial<HintRequestT> = {}): HintRequestT =>
    ({ activity, student_answer, hint_level: 1, language: "vi", ...extra }) as HintRequestT;
const prep = (r: HintRequestT): PreparedHint => {
    const p = prepareHint(r);
    if ("error" in p) throw new Error(p.error.code);
    return p;
};
const code = (r: HintRequestT) => {
    const p = prepareHint(r);
    return "error" in p ? p.error.code : "ok";
};
const data = (p: PreparedHint) => JSON.parse(/<data type="hint_input">(.*)<\/data>/s.exec(String(buildHintMessages(p)[1]?.content))![1]!) as Record<string, unknown>;
const leak = (hint: string, p: PreparedHint) => findLeak(hint, p.view, p.grade, p.input.language, p);

const stage = {
    type: "BLOCK_STAGE", title: "Mèo chào bạn",
    content: {
        prompt: "Làm cho chú mèo đi 10 bước khi bấm cờ xanh, rồi nói \"Xin chào\".",
        rubric: { requiredSprites: [], requiredOpcodes: ["motion_movesteps", "looks_say"], requiredEvents: ["event_whenflagclicked"], minBlocks: 3 },
    },
};
const stageAnswer = (checks: { kind: string; name: string; ok: boolean }[]) => ({ project: { blocks: 2, sprites: 1, opcodes: { event_whenflagclicked: 1, motion_movesteps: 1 }, checks } });
const missingSay = stageAnswer([
    { kind: "BLOCK", name: "motion_movesteps", ok: true },
    { kind: "BLOCK", name: "looks_say", ok: false },
    { kind: "EVENT", name: "event_whenflagclicked", ok: true },
    { kind: "MIN_BLOCKS", name: "3", ok: false },
]);

describe("bài dự án (APP_BUILDER, BLOCK_STAGE, BLOCK_JR)", () => {
    it("chấm theo checks: đúng hết → ANSWER_IS_CORRECT, checks rỗng → INVALID_REQUEST", () => {
        expect(code(req(stage, stageAnswer([{ kind: "BLOCK", name: "looks_say", ok: true }])))).toBe("ANSWER_IS_CORRECT");
        expect(code(req(stage, stageAnswer([])))).toBe("INVALID_REQUEST");
        expect(code(req(stage, { project: { unreadable: true, checks: [] } }))).toBe("ok");
        expect(code(req({ ...stage, content: { prompt: "" } }, missingSay))).toBe("INVALID_REQUEST");
    });

    it("trọng tâm là tiêu chí sai đầu tiên, gửi model tên trên khối, không opcode, không số khối", () => {
        const d = data(prep(req(stage, missingSay)));
        expect(d.focus).toEqual({ need: "missing_block", name: "Nói …", group: "Hiển thị" });
        expect(d.student_used).toEqual(["Khi bấm vào cờ xanh", "Di chuyển … bước"]);
        expect(JSON.stringify(d)).not.toMatch(/looks_say|motion_movesteps|"3"/);
        const minOnly = data(prep(req(stage, stageAnswer([{ kind: "BLOCK", name: "looks_say", ok: true }, { kind: "MIN_BLOCKS", name: "3", ok: false }]))));
        expect(minOnly.focus).toEqual({ need: "more_blocks", name: null, group: null });
        const app = {
            type: "APP_BUILDER", title: "Bấm nút",
            content: { prompt: [{ type: "TEXT", markdown: "Bấm nút thì chữ đổi." }], rubric: { requiredComponents: ["Button"], requiredEvents: ["Button.Click"], minBlocks: 2 } },
        };
        const appData = data(prep(req(app, { project: { blocks: 0, componentTypes: ["Button"], events: [], checks: [{ kind: "component", name: "Button", ok: true }, { kind: "event", name: "Button.Click", ok: false }] } })));
        expect(appData.focus).toEqual({ need: "missing_event_block", name: 'khối "khi bấm" của Nút (Button)', group: null });
        // Nhóm khối lấy từ bảng của đúng công cụ, theo ngôn ngữ gợi ý; ScratchJr là màu vì nút nhóm không có chữ.
        expect(data(prep(req(stage, missingSay, { language: "en" }))).focus).toMatchObject({ name: "Say …", group: "Looks" });
        const jrTask = { type: "BLOCK_JR", title: "Mèo nhảy", content: { prompt: "Bấm cờ xanh thì mèo nhảy lên.", rubric: { requiredOpcodes: ["up"], requiredEvents: ["onflag"], minBlocks: 2 } } };
        const jrAnswer = { project: { blocks: 1, opcodes: { onflag: 1 }, events: ["onflag"], checks: [{ kind: "EVENT", name: "onflag", ok: true }, { kind: "BLOCK", name: "up", ok: false }] } };
        expect(data(prep(req(jrTask, jrAnswer))).focus).toMatchObject({ group: "nhóm khối màu xanh dương" });
    });

    it("dự án không đọc được: server nói mở lại rồi lưu, không gọi model", async () => {
        const gateway = await import("../src/llm/gateway.js");
        const llm = vi.spyOn(gateway, "streamChat");
        const calls = llm.mock.calls.length;
        const r = await generateHint(prep(req(stage, { project: { unreadable: true, checks: [] } })));
        expect(r).toMatchObject({ model: "template", hint: expect.stringMatching(/mở lại dự án.*Lưu/) });
        expect(llm.mock.calls.length).toBe(calls);
    });

    it("chặn id khối thô và kể nhiều khối còn thiếu một lúc (bậc 1–2)", () => {
        const two = stageAnswer([{ kind: "BLOCK", name: "motion_movesteps", ok: false }, { kind: "BLOCK", name: "looks_say", ok: false }]);
        const p = prep(req(stage, two, { hint_level: 2 }));
        expect(leak("Em thêm khối motion_movesteps nhé.", p)).toMatch(/block id/);
        expect(leak("Em còn thiếu khối di chuyển 10 bước và khối nói nhé.", p)).toMatch(/several missing/);
        expect(leak("Em còn thiếu khối di chuyển 10 bước, em tìm trong nhóm Chuyển động nhé.", p)).toBeNull();
        expect(leak("Em còn thiếu khối di chuyển 10 bước và khối nói nhé.", prep(req(stage, two, { hint_level: 3 })))).toBeNull();
        // Khối thả vào vùng lập trình, không phải sân khấu (live 16/12); câu đúng có "sân khấu" ở vế khác hoặc nói về nhân vật thì không tính (review 16/12).
        const en = prep(req(stage, two, { language: "en" }));
        expect(leak("Em kéo khối 'khi bấm phím' từ nhóm Sự kiện ra sân khấu nhé.", p)).toMatch(/code area/);
        expect(leak("Em kéo khối 'Khi bấm cờ xanh' và khối 'đi sang phải' ra sân khấu nhé.", p)).toMatch(/code area/);
        expect(leak("Drag the 'say' block onto the stage.", en)).toMatch(/code area/);
        for (const ok of [
            "Em kéo khối 'nói' vào vùng lập trình, rồi xem mèo nói trên sân khấu nhé.",
            "Em kéo khối 'hiện' vào vùng lập trình để mèo hiện lên sân khấu.",
            "Em đặt nhân vật mới lên sân khấu rồi kéo bạn ấy ra sân khấu nhé.",
        ]) expect(leak(ok, p)).toBeNull();
        for (const ok of ["Drag the 'show' block into the code area so the cat is on the stage.", "Drag the cat on the stage to where it should start.", "Open the dropdown and pick the stage."]) expect(leak(ok, en)).toBeNull();
        const jr = {
            type: "BLOCK_JR", title: "Mèo chào",
            content: { prompt: [{ type: "TEXT", markdown: "Bấm cờ xanh thì mèo nói xin chào." }], rubric: { minSprites: 1, minPages: 1, requiredOpcodes: ["onflag", "say"], minBlocks: 2 } },
        };
        const jp = prep(req(jr, { project: { blocks: 1, sprites: 1, pages: 1, opcodes: { onflag: 1 }, checks: [{ kind: "BLOCK", name: "say", ok: false }] } }));
        expect(leak("Em nối thêm khối say sau khối onflag nhé.", jp)).toMatch(/block id/);
        expect(leak("Em nối thêm khối nói sau khối cờ xanh nhé.", jp)).toBeNull();
        expect(leak("Use onflag, then add the say block.", prep(req(jr, { project: { opcodes: {}, checks: [{ kind: "BLOCK", name: "onflag", ok: false }] } }, { language: "en" })))).toMatch(/block id "onflag"/);
        expect(leak("Add the block that makes the cat say hello.", prep(req(jr, { project: { opcodes: {}, checks: [{ kind: "BLOCK", name: "say", ok: false }] } }, { language: "en" })))).toBeNull();
    });
});

const match = {
    type: "MATCH", title: "Nối con vật",
    content: { pairs: [{ id: "a1", left: "cat", right: "mèo" }, { id: "b2", left: "dog", right: "chó" }, { id: "c3", left: "fish", right: "cá" }], explanation: "cat là mèo." },
};
describe("MATCH", () => {
    it("chấm theo id cặp; nối thiếu = sai; id lạ → INVALID_REQUEST", () => {
        expect(code(req(match, { pairs: { a1: "a1", b2: "b2", c3: "c3" } }))).toBe("ANSWER_IS_CORRECT");
        expect(prep(req(match, { pairs: { a1: "b2", b2: "a1", c3: "c3" } })).grade.wrong).toEqual(["a1", "b2"]);
        expect(prep(req(match, { pairs: { a1: "a1" } })).grade.wrong).toEqual(["b2", "c3"]);
        expect(code(req(match, { pairs: { a1: "zz" } }))).toBe("INVALID_REQUEST");
    });

    it("ghép vế trái với vế phải đúng của cặp sai = lộ; chỉ gọi tên vế trái thì được", () => {
        const p = prep(req(match, { pairs: { a1: "b2", b2: "a1", c3: "c3" } }, { hint_level: 2 }));
        expect(leak("Cặp của 'cat' chưa khớp, cat là mèo đó.", p)).toMatch(/correct match/);
        expect(leak("Cặp của 'cat' chưa khớp, em nghĩ lại nhé.", p)).toBeNull();
        expect(leak("Fish là cá, em làm đúng rồi.", p)).toBeNull(); // cặp đúng sẵn
        expect(leak("Cat nghĩa là mèo đó em.", prep(req({ ...match, content: { pairs: [{ id: "a1", left: "cat", right: "con mèo" }, { id: "b2", left: "dog", right: "con chó" }] } }, { pairs: { a1: "b2", b2: "a1" } })))).toMatch(/correct match/);
        expect(data(p).wrong).toEqual(["cat", "dog"]);
    });
});

const order = {
    type: "ORDER", title: "Rửa tay",
    content: { items: [{ id: "i1", text: "Mở nước" }, { id: "i2", text: "Xoa xà phòng" }, { id: "i3", text: "Rửa sạch" }, { id: "i4", text: "Lau khô" }] },
};
describe("ORDER", () => {
    it("chấm từng vị trí; thiếu/thừa id → INVALID_REQUEST", () => {
        expect(code(req(order, { itemIds: ["i1", "i2", "i3", "i4"] }))).toBe("ANSWER_IS_CORRECT");
        expect(prep(req(order, { itemIds: ["i2", "i1", "i3", "i4"] })).grade.wrong).toEqual(["i1", "i2"]);
        expect(code(req(order, { itemIds: ["i1", "i2", "i3"] }))).toBe("INVALID_REQUEST");
        expect(code(req(order, { itemIds: ["i1", "i1", "i3", "i4"] }))).toBe("INVALID_REQUEST");
    });

    it("chặn nói vị trí, nói bước liền trước/sau, nói bước đầu/cuối", () => {
        const p = prep(req(order, { itemIds: ["i2", "i1", "i3", "i4"] }, { hint_level: 2 }));
        expect(leak("Mở nước phải là bước thứ 1 nhé.", p)).toMatch(/position/);
        expect(leak("Em mở nước rồi mới xoa xà phòng.", p)).toMatch(/before or after/);
        expect(leak("Mở nước là việc đầu tiên.", p)).toMatch(/first or last/);
        expect(leak("Bước \"Xoa xà phòng\" chưa đúng chỗ. Việc đầu tiên khi rửa tay là gì?", p)).toBeNull();
        expect(leak("Việc đầu tiên khi rửa tay là gì?", p)).toBeNull();
        expect(leak("Hai bước đầu đang bị đổi chỗ cho nhau đó.", p)).toMatch(/swapped/);
        expect(leak("Em thử đặt nó lên đầu xem.", p)).toMatch(/position/);
        expect(leak("Try putting it first.", p)).toMatch(/position/);
        expect(leak("Đặt mở nước lên trên cùng nhé.", p)).toMatch(/first or last/);
        expect(leak("Put Mở nước above everything else.", p)).toMatch(/first or last/);
        expect(leak("Try putting it at the top.", p)).toMatch(/position/);
        expect(leak("That step is wrong. It belongs at the top.", p)).toMatch(/position/);
        expect(leak("Bước này nên đứng đầu.", p)).toMatch(/position/);
        expect(leak("Bước này đang đứng đầu, em xem có đúng không?", p)).toBeNull();
        const words = { type: "ORDER", title: "Câu", content: { items: [{ id: "w1", text: "My" }, { id: "w2", text: "cat" }, { id: "w3", text: "is" }] } };
        expect(leak("The word 'My' is not in the right place. Try putting it at the very beginning.", prep(req(words, { itemIds: ["w2", "w1", "w3"] }, { language: "en" })))).toMatch(/position|first or last/);
    });

    it("nhận diện số một chữ số và phát hiện cặp liền kề bị nêu ra", () => {
        const numbers = { type: "ORDER", title: "Xếp số", content: { items: ["3", "7", "12", "25", "40"].map((text, i) => ({ id: `n${i + 1}`, text })) } };
        const p = prep(req(numbers, { itemIds: ["n2", "n1", "n3", "n4", "n5"] }, { hint_level: 2 }));
        expect(leak("Số 7 đang đứng trước số 3, nhưng khi xếp từ bé đến lớn thì số nào cần đứng trước nhỉ?", p)).toMatch(/right before or after/);
        expect(leak("Em hãy tìm số nhỏ nhất rồi xếp trước tiên nhé.", p)).toBeNull();
        // Số tách hàng nghìn trong mục đọc như trong gợi ý.
        const big = { type: "ORDER", title: "Xếp số", content: { items: ["500", "1.000", "2.500"].map((text, i) => ({ id: `b${i}`, text })) } };
        expect(leak("Số 1.000 đang đứng trước số 500, số nào nhỏ hơn?", prep(req(big, { itemIds: ["b1", "b0", "b2"] }, { hint_level: 2 })))).toMatch(/right before or after/);
    });

    it("MATCH phép tính số thập phân", () => {
        const dec = { type: "MATCH", title: "Nối", content: { pairs: [{ id: "d1", left: "2,5 × 2", right: "5" }, { id: "d2", left: "1,5 + 1", right: "2,5" }] } };
        const p = prep(req(dec, { pairs: { d1: "d2", d2: "d1" } }, { hint_level: 3 }));
        expect(leak("2,5 × 2 thì ra 5 đó em.", p)).toMatch(/correct match/);
        expect(leak("Em tính lại 12,5 × 2 xem.", p)).toBeNull();
    });
});

describe("MATCH công thức ngắn", () => {
    const mathMatch = {
        type: "MATCH", title: "Nối phép tính với kết quả",
        content: { pairs: [
            { id: "p1", left: "3 × 4", right: "12" },
            { id: "p2", left: "2 × 3", right: "6" },
            { id: "p3", left: "5 + 4", right: "9" },
            { id: "p4", left: "10 − 7", right: "3" },
        ] },
    };

    it("nhận diện cách gõ công thức và số kết quả", () => {
        const p = prep(req(mathMatch, { pairs: { p1: "p2", p2: "p1", p3: "p4", p4: "p3" } }, { hint_level: 2 }));
        expect(leak("Cặp của $2 \\times 3$ chưa khớp.", p)).toBeNull();
        expect(leak("$2 \\times 3$ = 6 nhé", p)).toMatch(/correct match/);
        expect(leak("2x3 nối với 6", p)).toMatch(/correct match/);
    });
});

const passage = {
    type: "PASSAGE", title: "Thư viện",
    content: {
        blocks: [{ type: "TEXT", markdown: "The city library opens at nine in the morning and closes at six in the evening. Children can borrow three books every week." }],
        questions: [
            { id: "q1", kind: "MCQ", prompt: "When does the library open?", options: [{ id: "a", text: "At nine", correct: true }, { id: "b", text: "At six", correct: false }], multiple: false },
            { id: "q2", kind: "TFNG", prompt: "Children can borrow five books every week.", answer: "FALSE" },
            { id: "q3", kind: "FILL", prompt: "Children can borrow ___ books every week.", answers: ["three"], caseSensitive: false },
        ],
        explanation: "Đọc giờ mở cửa và số sách.",
    },
};
describe("PASSAGE", () => {
    it("chấm từng câu con; câu chưa trả lời = sai; focus_question_id chọn câu", () => {
        const all = { answers: { q1: { optionIds: ["a"] }, q2: { value: "false" }, q3: { text: " Three" } } };
        expect(code(req(passage, all))).toBe("ANSWER_IS_CORRECT");
        const p = prep(req(passage, { answers: { q1: { optionIds: ["a"] }, q3: { text: "five" } } }));
        expect(p.grade.wrong).toEqual(["q2", "q3"]);
        expect(p.grade.focus).toBe("q2");
        expect(prep(req(passage, { answers: { q1: { optionIds: ["a"] }, q3: { text: "five" } } }, { focus_question_id: "q3" })).grade.focus).toBe("q3");
        // Câu học sinh hỏi đã đúng → gợi ý câu sai đầu tiên.
        expect(prep(req(passage, { answers: { q3: { text: "five" } } }, { focus_question_id: "q1" })).grade.focus).toBe("q1");
        expect(prep(req(passage, { answers: { q1: { optionIds: ["a"] } } }, { focus_question_id: "q1" })).grade.focus).toBe("q2");
        expect(code(req(passage, { answers: { q1: { optionIds: ["zz"] } } }))).toBe("INVALID_REQUEST");
    });

    it("chỉ gửi model câu đang gợi ý; chặn TFNG nói kết luận, chép bài đọc, viết đáp án FILL", () => {
        const p = prep(req(passage, { answers: { q1: { optionIds: ["a"] }, q2: { value: "TRUE" }, q3: { text: "five" } } }));
        const d = data(p);
        expect(d.question).toEqual({ kind: "TFNG", prompt: "Children can borrow five books every week." });
        expect(d.answer_key).toBe("FALSE");
        expect(leak("Câu này sai đó em.", p)).toMatch(/verdict/);
        expect(leak("Em tìm xem bài đọc có nhắc tới năm cuốn sách không nhé.", p)).toBeNull();
        expect(leak("Bài đọc không nói về điều đó nhé.", p)).toMatch(/verdict/);
        expect(leak("Is it true or false?", p)).toMatch(/verdict/);
        expect(leak("It is false.", p)).toMatch(/verdict/);
        expect(leak("Em tìm câu nói về việc mượn sách nhé.", p)).toBeNull();
        expect(leak("Em đọc câu: the city library opens at nine in the morning nhé.", p)).toMatch(/copies/);
        const fillP = prep(req(passage, { answers: { q1: { optionIds: ["a"] }, q2: { value: "FALSE" }, q3: { text: "five" } } }));
        expect(leak("The answer is three.", fillP)).toMatch(/missing word/);
        expect(leak("Em tìm con số trong câu nói về mượn sách nhé.", fillP)).toBeNull();
    });

    it("bỏ qua đáp án đúng mà học sinh đã chọn trong câu nhiều đáp án", () => {
        const multi = {
            ...passage,
            content: { ...passage.content, questions: [{
                id: "q1", kind: "MCQ", prompt: "Which animals live in the forest?",
                options: [{ id: "a", text: "Lions", correct: true }, { id: "b", text: "Tigers", correct: true }, { id: "c", text: "Bears", correct: false }], multiple: true,
            }] },
        };
        const p = prep(req(multi, { answers: { q1: { optionIds: ["a", "c"] } } }, { hint_level: 2 }));
        expect(leak("Em chọn đúng Lions rồi, nhưng hãy nghĩ tiếp nhé.", p)).toBeNull();
        expect(leak("Tigers là đáp án em còn thiếu.", p)).toMatch(/correct option/);
    });

    it("trần content 60.000 ký tự riêng cho PASSAGE", () => {
        const long = (n: number) => ({ ...passage, content: { ...passage.content, blocks: [{ type: "TEXT", markdown: `${"a ".repeat(n)}` }] } });
        expect(code(req(long(20_000), { answers: {} }))).toBe("ok");
        expect(code(req(long(31_000), { answers: {} }))).toBe("INVALID_REQUEST");
        expect(code(req({ ...match, content: { ...match.content, explanation: "x".repeat(33_000) } }, { pairs: {} }))).toBe("INVALID_REQUEST");
    });
});

const dialogue = {
    type: "DIALOGUE", title: "Chào hỏi",
    content: {
        partnerName: "Anna",
        turns: [
            { id: "t1", speaker: "PARTNER", text: "How old are you?" },
            { id: "t2", speaker: "STUDENT", text: null, options: [{ id: "o1", text: "I am seven years old.", correct: true }, { id: "o2", text: "I like apples.", correct: false }] },
        ],
        explanation: "Anna hỏi tuổi.",
    },
};
describe("DIALOGUE", () => {
    it("chấm lượt STUDENT; chặn nêu/kể lại câu trả lời đúng", () => {
        expect(code(req(dialogue, { choices: { t2: "o1" } }))).toBe("ANSWER_IS_CORRECT");
        const p = prep(req(dialogue, { choices: { t2: "o2" } }, { hint_level: 2 }));
        expect(data(p).conversation).toEqual([{ speaker: "PARTNER", text: "How old are you?" }]);
        expect(leak("Em chọn \"I am seven years old.\" nhé.", p)).toMatch(/correct option/);
        expect(leak("Anna hỏi em bao nhiêu tuổi, câu em chọn có nói về tuổi không?", p)).toBeNull();
    });

    it("model lộ 2 lần → câu mẫu theo loại bài thay vì 422", async () => {
        const r = await generateHint(prep(req({ ...dialogue, title: "[leak] Chào hỏi" }, { choices: { t2: "o2" } })));
        expect(r).toMatchObject({ model: "template", hint: expect.stringMatching(/câu bạn vừa nói/) });
    });
});

describe("xin gợi ý trước khi làm (MATCH, ORDER, PASSAGE, DIALOGUE)", () => {
    for (const activity of [match, order, passage, dialogue]) {
        it(`${activity.type}: chuẩn bị được, model biết em chưa làm, câu mẫu không nói tới bài em đã làm`, () => {
            const p = prep(req(activity, {}));
            expect(p.grade.wrong.length).toBeGreaterThan(0);
            expect(data(p)).toMatchObject({ attempted: false, student_answer: null, wrong: null });
            expect(templateHint(p)).not.toMatch(/đã nối|chưa hợp|xếp lại|so thật kỹ/);
        });
    }

    it("nhiều câu mà chưa làm: nói rõ gợi ý cho câu đầu", async () => {
        const gateway = await import("../src/llm/gateway.js");
        const spy = vi.spyOn(gateway, "streamChat").mockResolvedValue({ content: '{"hint":"Em tìm đoạn nói về ý của câu hỏi nhé."}', model: "m", usage: { promptTokens: 1, completionTokens: 1 } } as never);
        expect((await generateHint(prep(req(passage, {})))).hint).toBe("Câu 1: Em tìm đoạn nói về ý của câu hỏi nhé.");
        spy.mockRestore();
    });

    it("chặn gợi ý bịa là em đã làm", () => {
        expect(claimsAttempt("Cặp của 'cat' chưa khớp, em xem lại nhé.")).toBe(true);
        expect(claimsAttempt("Em hãy kiểm tra lại cặp 'cat' xem đã nối đúng chưa nhé.")).toBe(true);
        expect(claimsAttempt("Your match for 'cat' is not right.")).toBe(true);
        expect(claimsAttempt("Em nghĩ xem 'cat' là con gì nhé.")).toBe(false);
        expect(claimsAttempt("Read both columns, then start with the one you know.")).toBe(false);
        // Chữ của đề, không phải bài em làm (review 22/12).
        expect(claimsAttempt("What do you put on the brush first?")).toBe(false);
        expect(claimsAttempt("Look for the statement that is not correct.")).toBe(false);
        expect(claimsAttempt("Tìm câu chưa đúng trong các câu sau nhé.")).toBe(false);
        expect(claimsAttempt("Read both columns before you make your choice.")).toBe(false);
    });

    it("bài dự án vẫn cần dự án đã nộp", () => {
        expect(code(req(stage, {}))).toBe("INVALID_REQUEST");
    });
});

describe("ngôn ngữ gợi ý", () => {
    it("language en mà viết tiếng Việt → làm lại; chữ trích trong ngoặc và café thì được", async () => {
        const { vietnameseProblem } = await import("../src/evaluation/hint.js");
        expect(vietnameseProblem("Em hãy nhìn kỹ con vật nhé.", "en")).toMatch(/Vietnamese/);
        expect(vietnameseProblem("Nối với nhau.", "en")).toMatch(/Vietnamese/);
        expect(vietnameseProblem("C'est une fête au café.", "fr")).toBeNull();
        expect(vietnameseProblem("Which word means 'con mèo'? Look for a café.", "en")).toBeNull();
        expect(vietnameseProblem("Em hãy nhìn kỹ con vật nhé.", "vi")).toBeNull();
    });
});

describe("gợi ý gần đúng do server viết", () => {
    const fill = (answers: string[], text = "Word: {{1}}.") => ({ type: "FILL_BLANK", title: "Fill", content: { text, blanks: answers.map((answer) => ({ answers: [answer], caseSensitive: false })) } });
    const passageFill = {
        type: "PASSAGE", title: "Read", content: {
            blocks: [{ type: "TEXT", markdown: "I have five apples." }],
            questions: [{ id: "q", kind: "FILL", prompt: "I have ___ apples.", answers: ["five"], caseSensitive: false }],
        },
    };
    // Bài viết hẳn tiếng Anh thì gợi ý tiếng Anh dù moov-app gửi "vi" (21/12): bản vi có tên bài tiếng Việt như khoá dạy tiếng Anh cho học sinh Việt.
    const passage = (language: string, level: number) => prep(req(language === "vi" ? { ...passageFill, title: "Bài đọc" } : passageFill, { answers: { q: { text: "fiv" } } }, { language, hint_level: level, focus_question_id: "q" }));

    it("writes PASSAGE near misses at every level in Vietnamese and English without calling the model", async () => {
        const viExpected = [
            "Em gần đúng rồi! Có một vài chữ cái chưa đúng, em kiểm tra lại chính tả nhé.",
            "Từ em viết gần giống đáp án, chỉ sai một hoặc hai chữ cái. Em đọc thật chậm từng chữ cái nhé.",
            "Em tìm từ đó trong bài đọc rồi so từng chữ cái với từ em viết, chữ nào khác thì sửa lại nhé.",
        ];
        const enExpected = [
            "You're very close! A letter or two is off, so check your spelling.",
            "Your word is almost right: only one or two letters are wrong. Read it slowly, letter by letter.",
            "Find that word in the passage and compare it with your answer letter by letter; fix the one that is different.",
        ];
        const gateway = await import("../src/llm/gateway.js");
        const spy = vi.spyOn(gateway, "streamChat");
        for (const [language, expected] of [["vi", viExpected], ["en", enExpected]] as const) {
            for (let level = 1; level <= 3; level++) {
                const p = passage(language, level);
                expect(nearMissHint(p)).toBe(expected[level - 1]);
                expect(await generateHint(p)).toMatchObject({ hint: expected[level - 1], model: "template", usage: { promptTokens: 0, completionTokens: 0 } });
                expect(leak(expected[level - 1]!, p)).toBeNull();
            }
        }
        expect(spy).not.toHaveBeenCalled();
        spy.mockRestore();
    });

    it("adds blank location and supports numeric, while unsupported or mixed misses stay on model path", () => {
        const two = prep(req(fill(["one", "three"]), { blanks: ["one", "thre"] }, { language: "en" }));
        expect(nearMissHint(two)).toBe("You're very close! A letter or two in blank 2 is off, so check your spelling.");
        const single = prep(req(fill(["lục lạp"]), { blanks: ["luc lap"] }));
        expect(nearMissHint(single)).toBe("Em gần đúng rồi! Chữ em điền còn thiếu hoặc sai dấu, em kiểm tra lại các dấu nhé.");
        const numeric = {
            type: "NUMERIC", title: "Multiply", content: { prompt: [{ type: "TEXT", markdown: "6 × 1" }], answer: 6 },
        };
        expect(nearMissHint(prep(req(numeric, { value: 60 }, { language: "en", hint_level: 3 })))).toBe("Work through the calculation again step by step, writing each digit in its place (ones, tens, hundreds...), then count the zeros.");
        expect(nearMissHint(passage("fr", 1))).toBeNull();
        expect(nearMissHint(prep(req(fill(["two", "apple"]), { blanks: ["tow", "pear"] })))).toBeNull();
        for (const hint of [nearMissHint(two)!, nearMissHint(single)!]) expect(leak(hint, two)).toBeNull();
    });

    it("all near-miss kinds and levels produce leak-free templates", () => {
        const cases: [object, object, string][] = [
            [fill(["lục lạp"]), { blanks: ["luc lap"] }, "vi"],
            [fill(["five"]), { blanks: ["fiv"] }, "en"],
            [{ ...fill(["London"]), content: { ...fill(["London"]).content, blanks: [{ answers: ["London"], caseSensitive: true }] } }, { blanks: ["london"] }, "en"],
            [{ type: "NUMERIC", title: "Math", content: { prompt: [{ type: "TEXT", markdown: "6 × 1" }], answer: 6 } }, { value: 60 }, "en"],
            [{ type: "NUMERIC", title: "Math", content: { prompt: [{ type: "TEXT", markdown: "42" }], answer: 42 } }, { value: 24 }, "en"],
            [{ type: "NUMERIC", title: "Math", content: { prompt: [{ type: "TEXT", markdown: "6" }], answer: 6 } }, { value: -6 }, "en"],
        ];
        for (const [activity, answer, language] of cases) {
            for (let level = 1; level <= 3; level++) {
                const p = prep(req(activity, answer, { language, hint_level: level }));
                const hint = nearMissHint(p);
                expect(hint).not.toBeNull();
                expect(leak(hint!, p)).toBeNull();
            }
        }
    });
});

describe("gợi ý ORDER/MATCH bậc 2 do server viết và rò rỉ", () => {
    const numbers = { type: "ORDER", title: "Xếp số", content: { items: ["3", "7", "12", "25", "40"].map((text, i) => ({ id: `n${i}`, text })) } };
    it("chỉ nêu một mục sai ở ORDER và MATCH", () => {
        const p = prep(req(numbers, { itemIds: ["n1", "n0", "n2", "n3", "n4"] }, { hint_level: 2 }));
        expect(oneWrongHint(p)).toBe('"3" chưa đúng chỗ. Em nghĩ xem nó nên đứng ở đâu nhé.');
        expect(oneWrongHint(prep(req(numbers, { itemIds: ["n1", "n0", "n2", "n3", "n4"] }, { hint_level: 1 })))).toBeNull();
        expect(oneWrongHint(prep(req(numbers, { itemIds: ["n1", "n0", "n2", "n3", "n4"] }, { hint_level: 3 })))).toBeNull();
        const pairs = { type: "MATCH", title: "Nối", content: { pairs: [{ id: "a", left: "cat", right: "mèo" }, { id: "b", left: "dog", right: "chó" }] } };
        expect(oneWrongHint(prep(req(pairs, { pairs: { a: "b" } }, { hint_level: 2 })))).toBe('Cặp của "cat" chưa khớp. Em đọc lại "cat" rồi tìm mục hợp với nó hơn nhé.');
        expect(oneWrongHint(prep(req(pairs, { pairs: {} }, { hint_level: 2 })))).toBe('Em chưa nối "cat". Em đọc lại "cat" rồi tìm mục hợp với nó nhé.');
    });

    it("chặn chỉ dẫn thứ tự tương đối và diễn giải vế MATCH đúng", () => {
        const orderActivity = { type: "ORDER", title: "Vòng đời", content: { items: ["Tưới nước cho hạt", "Hạt nảy mầm", "Cây lớn lên"].map((text, i) => ({ id: `s${i}`, text })) } };
        const orderP = prep(req(orderActivity, { itemIds: ["s1", "s0", "s2"] }, { hint_level: 3 }));
        expect(leak("Em thử đặt 'Tưới nước cho hạt' lên trên 'Hạt nảy mầm' xem sao.", orderP)).toMatch(/right before or after/);
        expect(leak("Em tìm số nhỏ nhất trước nhé.", prep(req(numbers, { itemIds: ["n1", "n0", "n2", "n3", "n4"] })))).toBeNull();

        const science = { type: "MATCH", title: "Nối quá trình với mô tả", content: { pairs: [
            { id: "p1", left: "Quang hợp", right: "Cây dùng ánh sáng mặt trời để tạo ra chất dinh dưỡng" },
            { id: "p2", left: "Hô hấp", right: "Cây lấy khí ô-xi và thải ra khí các-bô-níc" },
            { id: "p3", left: "Thoát hơi nước", right: "Nước bay hơi qua lá cây" },
        ] } };
        const matchP = prep(req(science, { pairs: { p1: "p2", p2: "p1", p3: "p3" } }, { hint_level: 2 }));
        expect(leak("Em xem lại cặp của 'Quang hợp' nhé. Quang hợp cần ánh sáng để tạo chất dinh dưỡng, chứ không phải lấy khí ô-xi.", matchP)).toMatch(/describes the correct match|correct match/);
        expect(leak("'Quang hợp' liên quan đến ánh sáng, em thử nối lại xem?", prep(req(science, { pairs: { p1: "p2", p2: "p1", p3: "p3" } }, { hint_level: 3 })))).toBeNull();
    });
});

describe("L3, L5", () => {
    it("khoá cache có previous_hints", () => {
        const a = prep(req(match, { pairs: {} }, { hint_level: 2, previous_hints: ["Gợi ý A"] }));
        const b = prep(req(match, { pairs: {} }, { hint_level: 2, previous_hints: ["Gợi ý B"] }));
        expect(a.key).not.toBe(b.key);
    });

    it("số đã có trong đề vẫn là lộ khi gợi ý chốt nó làm kết quả", () => {
        const numeric = {
            type: "NUMERIC", title: "Điểm",
            content: { prompt: [{ type: "TEXT", markdown: "Bài có 10 câu, mỗi câu 1 điểm. Làm đúng hết được mấy điểm?" }], answer: 10, tolerance: 0, unit: null },
        };
        const p = prep(req(numeric, { value: 9 }));
        expect(leak("Vậy kết quả là 10 điểm.", p)).toMatch(/final result/);
        expect(leak("Em làm phép tính = 10 nhé.", p)).toMatch(/final result/);
        expect(leak("Bài có 10 câu, mỗi câu được mấy điểm?", p)).toBeNull();
        expect(leak("Số câu trong bài là 10, em tính tổng thế nào?", p)).toBeNull();
        expect(leak("10 is the answer.", { ...p, input: { ...p.input, language: "en" } })).toMatch(/final result/);
        expect(leak("Em sẽ được 10 điểm.", p)).toMatch(/final result/);
    });
});

describe("câu trọng âm, phát âm (prod 27/12)", () => {
    const sound = (question: string, texts: string[], extra: Partial<HintRequestT> = {}) => prep(req({
        type: "MCQ", title: "Sounds", content: { prompt: [{ type: "TEXT", markdown: question }], options: texts.map((t, i) => ({ id: `o${i}`, text: t.replace("*", ""), correct: t.startsWith("*") })) },
    }, { selected: ["o0"] }, { hint_level: 3, language: "en", ...extra }));
    const stress = sound("Which word has a different stress pattern from the others?", ["decide", "forget", "*happy", "begin"]);
    const named = (p: PreparedHint, hint: string) => leak(hint, p);

    it("kể tên mọi lựa chọn sai = lộ", () => {
        expect(named(stress, "Notice that decide, forget, and begin all stress the second part. Which one is different?")).toMatch(/every option except/);
        expect(named(stress, "You picked 'decide', which has the same beat as 'forget'. Clap each word and listen.")).toBeNull();
        expect(named(stress, "Say be-gin, de-cide, for-get and the last word slowly, clapping each beat.")).toBeNull();
        // Lựa chọn là số hay chữ quá ngắn trùng chữ thường trong gợi ý.
        const sum = sound("What is 2 + 3?", ["2", "3", "*5"]);
        expect(named(sum, "Start at 2 and count on 3 more.")).toBeNull();
    });

    it("model hỏng 2 lần → câu mẫu dạy cách nghe, không phải câu chung", async () => {
        const gateway = await import("../src/llm/gateway.js");
        const spy = vi.spyOn(gateway, "streamChat").mockResolvedValue({ content: JSON.stringify({ hint: "Decide, forget and begin all stress the second part." }), usage: { promptTokens: 1, completionTokens: 1 }, model: "m" } as never);
        expect(await generateHint(stress)).toMatchObject({ model: "template", hint: expect.stringMatching(/clap once for each beat/) });
        spy.mockRestore();
        const vi1 = { language: "vi" };
        expect(templateHint(sound("Which word has a different pronunciation for the letters **ea**?", ["head", "*great", "bread"]))).toMatch(/listen only to the part/);
        expect(templateHint(sound("Which word has a **silent** letter?", ["ten", "*knee", "tea"]))).toMatch(/listen only to the part/);
        expect(templateHint(sound("Nam: That sounds like fun. What does Nam think?", ["It is boring.", "*It is fun.", "It is hard."]))).toMatch(/Read the question again/);
        expect(templateHint(sound("Khối nào dùng để phát âm thanh?", ["di chuyển", "*phát âm thanh meo", "xoay"], vi1))).not.toMatch(/đọc to/);
        // Đáp án là chữ trong câu mẫu ("đọc to"): dùng câu chung, không 422.
        const words = sound("Từ nào có phần in đậm phát âm khác?", ["quyển go", "*to", "quyển so", "quyển no"], vi1);
        expect(findLeak(templateHint(words)!, words.view, words.grade, "vi", words, true)).toBeNull();
        expect(templateHint(sound("Từ nào có trọng âm khác các từ còn lại?", ["quyển sách", "cái bàn", "*bông hoa"], vi1))).toMatch(/vỗ tay/);
        expect(templateHint(sound("Từ nào có phần in đậm phát âm khác?", ["quyển sách", "cái bàn", "*bông hoa"], vi1))).toMatch(/đọc to từng từ/);
        expect(templateHint(sound("Minh is under stress before the exam. How does he feel?", ["happy", "bored", "*worried"]))).toMatch(/Read the question again/);
    });
});
