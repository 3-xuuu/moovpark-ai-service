import { describe, expect, it } from "vitest";
import { Value } from "@sinclair/typebox/value";
import { BLOCK_LABELS as COURSE_BLOCK_NAMES } from "../src/blocks/index.js";
import { courseOpcodesInText } from "../src/course-build/labels.js";
import { checkCourse, checkFinal, checkLesson, checkPlan, checkTest, collectNeedsReview, type Plan, type ProblemCode } from "../src/course-build/check.js";
import { Course, type Course as CourseT, type CourseSpec } from "../src/course-build/schema.js";
import { TOOL_PACKS } from "../src/course-build/tools.js";

const spec: CourseSpec = { subject: "programming", tool: "SCRATCH3", language: "vi", age_min: 8, age_max: 11, stages: 2, lessons_min: 4, lessons_max: 4, brief: "Khóa Scratch 3." };
const exercise = (uses: string[] = []) => ({ type: "MCQ" as const, question: "Chọn câu đúng.", answer: "Đúng", distractors: ["Sai", "Khác"], uses });
const lesson = (number: number, id: string, previous?: string) => {
    const uses = [id, ...(previous ? [previous] : [])];
    return {
        number, title: `Bài ${number}`, new_concepts: [{ id, labels: COURSE_BLOCK_NAMES[id]! }], theory: "Lý thuyết.",
        steps: Array.from({ length: 4 }, () => ({ text: "Thực hành.", image_id: null })), images: [],
        exercises: Array.from({ length: 3 }, () => exercise(uses)), extensions: [{ label: "Tuỳ chọn – không có trong bài kiểm tra", text: "Thử thêm.", uses: ["control_repeat"] }],
        sample_project: null, rubric: null, needs_review: [],
    };
};
const test = (uses = ["event_whenflagclicked"], count = 6) => ({ questions: Array.from({ length: count }, () => exercise(uses)) });
const course = (): CourseT => ({
    subject: "programming", tool: "SCRATCH3", language: "vi", title: "Scratch 3", age_min: 8, age_max: 11,
    stages: [
        { title: "Bắt đầu", lessons: [lesson(1, "event_whenflagclicked"), lesson(2, "motion_movesteps", "event_whenflagclicked")], stage_test: test() },
        { title: "Tạo hoạt cảnh", lessons: [lesson(3, "looks_say", "motion_movesteps"), lesson(4, "control_repeat", "looks_say")], stage_test: test() },
    ], certificate_exam: test(["event_whenflagclicked"], 12), needs_review: [], publishable: true,
});
const codes = (value: CourseT, input = spec): ProblemCode[] => checkCourse(value, input).map((problem) => problem.code);

describe("dàn bài T3 (checkPlan)", () => {
    const plan = (): Plan => ({
        title: "Scratch", description: "Em làm hoạt cảnh.", promises: [{ text: "Hoạt cảnh có chuyển động", lessons: [2] }], fixes: [{ item: 1, how: "Thêm hình ở bài 2.", lessons: [2] }],
        stages: [
            { title: "A", lessons: [{ title: "Cờ", new_concepts: ["event_whenflagclicked"], review: [], project: "Chào", difficulty: 1, kind: "standard" }, { title: "Đi", new_concepts: ["motion_movesteps"], review: ["event_whenflagclicked"], project: "Đi", difficulty: 2, kind: "debug" }] },
            { title: "B", lessons: [{ title: "Nói", new_concepts: ["looks_say"], review: ["motion_movesteps"], project: "Nói", difficulty: 2, kind: "standard" }, { title: "Lặp", new_concepts: ["control_repeat"], review: ["looks_say"], project: "Lặp", difficulty: 3, kind: "standard" }] },
        ],
    });
    const khoi1: CourseSpec = { ...spec, lessons_per_stage: 2, fix_list: ["Thiếu hình"], min_debug_lessons: 1 };
    const planCodes = (value: Plan, input: CourseSpec = khoi1) => checkPlan(value, input).map((p) => `${p.where} ${p.code}`);

    it("nhận dàn bài đủ mô tả, lời hứa có bài chứng minh, cách sửa mọi mục LỖI PHẢI SỬA, đủ bài tìm lỗi", () => {
        expect(checkPlan(plan(), khoi1)).toEqual([]);
    });

    it("bắt lời hứa không có bài, mục lỗi chưa sửa, thiếu bài tìm lỗi, ôn lại khái niệm chưa dạy, số bài mỗi chặng lệch, độ khó thiếu", () => {
        const value = plan();
        value.promises = [{ text: "Làm game", lessons: [9] }];
        value.fixes = [];
        value.stages[0]!.lessons[1]!.kind = "standard";
        value.stages[1]!.lessons[0]!.review = ["control_forever"];
        value.stages[1]!.lessons[1]!.difficulty = Number.NaN;
        value.stages[1]!.lessons.push({ title: "Thêm", new_concepts: ["looks_hide"], review: ["looks_say"], project: "Ẩn", difficulty: 3 });
        expect(planCodes(value, { ...khoi1, lessons_max: 5 })).toEqual(expect.arrayContaining([
            "plan PROMISE", "plan FIX_LIST", "plan COUNTS", "lesson 3 UNTAUGHT", "lesson 4 COUNTS", "stage 2 COUNTS",
        ]));
        expect(planCodes({ ...plan(), description: "", promises: [] })).toEqual(["plan PROMISE", "plan PROMISE"]);
        // Khoá ≤ 7 tuổi: 1 khái niệm mỗi bài, trừ khi Khối 1 cho số khác.
        const two = plan();
        two.stages[0]!.lessons[1]!.new_concepts = ["motion_movesteps", "motion_turnright"];
        expect(planCodes(two, { ...khoi1, age_max: 7 })).toContain("lesson 2 TOO_MANY_NEW");
        expect(planCodes(two, { ...khoi1, age_max: 7, max_new_concepts: 2 })).not.toContain("lesson 2 TOO_MANY_NEW");
    });
});

describe("đề chặng T3 (checkTest)", () => {
    it("số trong đáp án có ở bài ghi taught_in thì không phải lệch số; bài khác hay đề không có thì vẫn bắt", () => {
        // Bài điền số (câu "chọn khối nào" có đáp án là khối kèm giá trị thì không so số, xem test dựng thử 23/12).
        const q = { type: "FILL_BLANK" as const, question: "Để nhân vật đi sang phải, em dùng khối Thay đổi x một lượng ___.", answer: "10", distractors: [], uses: ["motion_changexby"], explanation: "Khối này đổi x.", taught_in: 2, difficulty: "easy" as const };
        const taughtIn = new Map([[1, ["event_whenflagclicked"]], [2, ["motion_changexby"]]]);
        const codes = (texts?: Map<number, string>) => checkTest({ questions: [q] }, ["event_whenflagclicked", "motion_changexby"], "stage 1 test", undefined, "SCRATCH3", taughtIn, texts).map((p) => p.code);
        expect(codes(new Map([[1, "Bấm cờ xanh."], [2, "Đặt Thay đổi x một lượng 10 để đi sang phải."]]))).toEqual([]);
        expect(codes(new Map([[1, "Thay đổi x một lượng 10."], [2, "Đi sang phải."]]))).toContain("ANSWER_MISMATCH");
        expect(codes()).toContain("ANSWER_MISMATCH");
    });

    it("dự án tốt nghiệp: 4 tiêu chí đúng thứ tự màn chấm moov-app (ý tưởng, kỹ thuật, sáng tạo, trình bày)", () => {
        const rubric = { requiredEvents: ["event_whenflagclicked"], requiredOpcodes: ["motion_movesteps"], requiredSprites: [], minBlocks: 2 };
        const final = (names: string[]) => ({ cert_practicals: [], capstone: { title: "Game", task: "Bấm cờ xanh, nhân vật di chuyển.", criteria: names.map((name) => ({ name, description: "Tốt." })), rubric }, needs_review: [] });
        const capstone = (names: string[]) => checkFinal(final(names), new Set(["event_whenflagclicked", "motion_movesteps"]), { age_max: 10 }, 0).map((p) => p.message);
        expect(capstone(["Ý tưởng", "Kĩ thuật", "Sáng tạo", "Trình bày"])).toEqual([]);
        expect(capstone(["Idea", "Technique", "Creativity", "Presentation"])).toEqual([]);
        expect(capstone(["Kỹ thuật", "Ý tưởng", "Sáng tạo", "Trình bày"])).toEqual([expect.stringContaining("criterion 1"), expect.stringContaining("criterion 2")]);
    });
});

describe("course-build schema and checks", () => {
    it("chấp nhận khóa 2 chặng, 4 bài và mọi bài dùng lại khái niệm đã học", () => {
        const value = course();
        expect(Value.Check(Course, value)).toBe(true);
        expect(checkCourse(value, spec)).toEqual([]);
    });

    it("bắt khái niệm chưa dạy được khai báo hoặc nhắc bằng tên khối in trên khối", () => {
        const value = course();
        value.stages[0]!.lessons[1]!.exercises[0] = { ...exercise(["event_whenflagclicked"]), question: 'Khối "lặp lại 3 lần" dùng để làm gì?' };
        expect(codes(value)).toContain("UNTAUGHT");
    });

    it("bắt tên ScratchJr chỉ xuất hiện trong câu hỏi nhưng chưa được dạy", () => {
        const value = course();
        value.tool = "SCRATCHJR";
        value.stages[0]!.lessons = [lesson(1, "onflag"), lesson(2, "forward", "onflag")];
        value.stages[1]!.lessons = [lesson(3, "say", "forward"), lesson(4, "repeat", "say")];
        value.stages[0]!.stage_test = test(["onflag"]);
        value.stages[1]!.stage_test = test(["onflag"]);
        value.certificate_exam = test(["onflag"], 12);
        value.stages[0]!.stage_test.questions[0] = { ...exercise(["onflag"]), question: 'Khối "Quay phải" làm gì?' };
        expect(checkCourse(value).some((problem) => problem.code === "UNTAUGHT")).toBe(true);
    });

    it("extension không làm khái niệm trở thành đã dạy", () => {
        const value = course();
        value.stages[0]!.lessons[0]!.extensions[0]!.uses = ["looks_say"];
        value.stages[0]!.stage_test = test(["looks_say"]);
        expect(codes(value)).toContain("UNTAUGHT");
    });

    it("giới hạn còn một khái niệm mới khi tuổi tối đa không quá 7", () => {
        const value = course();
        value.stages[0]!.lessons[0]!.new_concepts.push({ id: "motion_movesteps", labels: COURSE_BLOCK_NAMES["motion_movesteps"]! });
        expect(codes(value, { ...spec, age_max: 7 })).toContain("TOO_MANY_NEW");
    });

    it("bắt bài không dùng lại khái niệm cũ", () => {
        const value = course();
        value.stages[0]!.lessons[1]!.steps = [{ text: "Tạo dự án mới.", image_id: null }];
        value.stages[0]!.lessons[1]!.exercises = [exercise(["motion_movesteps"])];
        expect(codes(value)).toContain("NO_REUSE");
    });

    it("bắt concept không tồn tại và concept bị giới thiệu lại", () => {
        const unknown = course();
        unknown.stages[0]!.lessons[0]!.new_concepts[0]!.id = "scratch_magic_block";
        expect(codes(unknown)).toContain("UNKNOWN_CONCEPT");
        const repeated = course();
        repeated.stages[0]!.lessons[1]!.new_concepts[0] = { id: "event_whenflagclicked", labels: COURSE_BLOCK_NAMES["event_whenflagclicked"]! };
        expect(codes(repeated)).toContain("REINTRODUCED");
    });

    it("bắt bước thiếu ảnh và tham chiếu ảnh không tồn tại", () => {
        const missing = course();
        missing.stages[0]!.lessons[0]!.steps = [{ text: 'Dùng khối "khi bấm vào cờ xanh".', image_id: null }];
        expect(codes(missing)).toContain("IMAGE_MISSING");
        const ref = course();
        ref.stages[0]!.lessons[0]!.steps = [{ text: "Không nêu khối.", image_id: "missing" }];
        expect(codes(ref)).toContain("IMAGE_REF");
    });

    it("bắt opcode lạ và chuỗi tự do trong DSL khối", () => {
        const value = course();
        value.stages[0]!.lessons[0]!.images = [{ id: "dsl", kind: "blocks", caption: "Khối", source: { dsl: { scripts: [[{ opcode: "not_a_scratch_opcode", inputs: { TEXT: "a whole sentence" } }]] } } }];
        expect(codes(value)).toContain("IMAGE_TEXT");
    });

    it("bắt đáp án số không có trong câu hỏi/lý thuyết/bước và MCQ thiếu lựa chọn hợp lệ", () => {
        const value = course();
        value.stages[0]!.lessons[0]!.exercises[0] = { ...exercise(), answer: "42" };
        expect(codes(value)).toContain("ANSWER_MISMATCH");
        value.stages[0]!.lessons[0]!.exercises[0] = { ...exercise(), distractors: ["Đúng"] };
        expect(codes(value)).toContain("ANSWER_MISMATCH");
    });

    it("bắt rubric không hợp lệ, khóa sai số lượng và bài kiểm tra trống", () => {
        const value = course();
        value.stages[0]!.lessons[0]!.sample_project = { description: "Dự án", required_sprites: [] };
        value.stages[0]!.lessons[0]!.rubric = { requiredEvents: ["unknown_event"], requiredOpcodes: [], requiredSprites: [], minBlocks: 1 };
        value.stages[1]!.stage_test = { questions: [] };
        expect(codes(value, { ...spec, stages: 3 })).toEqual(expect.arrayContaining(["RUBRIC", "COUNTS"]));
    });

    it("rubric Scratch 3: requiredSprites trống vẫn hợp lệ; tên nhân vật mà đề không dặn đặt tên thì báo rõ lý do cho model sửa", () => {
        const value = course();
        const second = value.stages[0]!.lessons[1]!;
        second.steps[0] = { text: "Khi bấm cờ xanh, mèo di chuyển 10 bước.", image_id: null };
        second.sample_project = { description: "Mèo đi khi bấm cờ xanh.", required_sprites: [] };
        second.rubric = { requiredEvents: ["event_whenflagclicked"], requiredOpcodes: ["motion_movesteps"], requiredSprites: [], minBlocks: 2 };
        expect(codes(value)).not.toContain("RUBRIC");
        second.rubric = { ...second.rubric, requiredSprites: ["Mèo"] };
        const problem = checkCourse(value, spec).find((p) => p.code === "RUBRIC");
        expect(problem?.message).toContain('never tells the learner to name a sprite "Mèo"');
        second.steps[1] = { text: 'Đặt tên nhân vật là "Mèo".', image_id: null };
        expect(codes(value)).not.toContain("RUBRIC");
    });

    it("review 18/12: đáp số tính từ đề chỉ được nhận khi đề hỏi kết quả", () => {
        const value = course();
        const ex = value.stages[0]!.lessons[1]!.exercises;
        ex[0] = { type: "FILL_BLANK", question: "Lặp lại 3 lần khối đợi 2 giây. Tổng thời gian chờ là ___ giây.", answer: "6", distractors: [], uses: ["motion_movesteps"] };
        expect(codes(value)).not.toContain("ANSWER_MISMATCH");
        ex[0] = { type: "FILL_BLANK", question: "Mèo đợi 2 giây rồi đi 3 bước. Em đi ___ bước.", answer: "5", distractors: [], uses: ["motion_movesteps"] };
        expect(codes(value)).toContain("ANSWER_MISMATCH");
    });

    it("prod 22/12: đề ghi -5, đáp 'đi lùi 5 bước' không phải lệch số", () => {
        const value = course();
        const ex = value.stages[0]!.lessons[1]!.exercises;
        ex[0] = { type: "MCQ", question: "Nếu đặt khối Di chuyển … bước là -5, nhân vật làm gì?", answer: "Đi lùi lại 5 bước", distractors: ["Xoay phải", "Đứng yên"], uses: ["motion_movesteps"] };
        expect(codes(value)).not.toContain("ANSWER_MISMATCH");
        ex[0] = { ...ex[0], answer: "Đi lùi lại 7 bước" };
        expect(codes(value)).toContain("ANSWER_MISMATCH");
        // Số tính ra giữ dấu: x = 100 đổi -150 → -50, đáp 50 vẫn sai (review 22/12).
        ex[0] = { type: "FILL_BLANK", question: "Mèo ở x = 100, đổi x một lượng -150. Sau khi chạy, x bằng bao nhiêu? ___", answer: "50", distractors: [], uses: ["motion_movesteps"] };
        expect(codes(value)).toContain("ANSWER_MISMATCH");
        ex[0] = { ...ex[0], answer: "-50" };
        expect(codes(value)).not.toContain("ANSWER_MISMATCH");
    });

    it("thu thập tag Việt/Anh mà không biến tag thành problem", () => {
        const value = course();
        value.stages[0]!.lessons[0]!.theory = "[CẦN KIỂM TRA: xác minh âm thanh]";
        value.stages[0]!.lessons[1]!.theory = "[NEEDS REVIEW: confirm asset]";
        expect(checkCourse(value, spec)).toEqual([]);
        expect(collectNeedsReview(value)).toEqual(["[CẦN KIỂM TRA: xác minh âm thanh]", "[NEEDS REVIEW: confirm asset]"]);
        value.needs_review = collectNeedsReview(value);
        value.publishable = false;
        expect(value.publishable).toBe(false);
    });

    it("review 16/12: câu thường không bị coi là tên khối; tên trong ngoặc kép, lựa chọn chỉ ghi tên khối và mã thô thì có", () => {
        for (const text of ["Nếu em bấm cờ xanh thì mèo sẽ đi.", "Kéo khối và thả vào vùng lập trình.", "Đợi vài giây rồi bấm lại.", "Lặp lại bước 2 thêm một lần nữa.", "If you click the flag, then the cat moves", "Drag the block and drop it"]) {
            expect(courseOpcodesInText(text), text).toEqual([]);
        }
        expect(courseOpcodesInText('Khối "nói Xin chào trong 2 giây" khác "nghĩ … trong … giây" ở đâu?').sort()).toEqual(["looks_sayforsecs", "looks_thinkforsecs"]);
        expect(courseOpcodesInText("nói").sort()).toEqual(["looks_say", "looks_sayforsecs"]);
        expect(courseOpcodesInText("dùng motion_movesteps nhé")).toEqual(["motion_movesteps"]);
        // Nháy đơn lồng trong nháy kép không cắt đôi tên; gọi tắt "nghĩ" có thể là khối đã dạy "nghĩ … trong … giây".
        expect(courseOpcodesInText(`Thêm khối "nghĩ 'Thắng rồi!' trong 2 giây" vào.`)).toEqual(["looks_thinkforsecs"]);
        expect(courseOpcodesInText('Ngay sau khối "nghĩ", thêm khối khác.').sort()).toEqual(["looks_think", "looks_thinkforsecs"]);
        const short = course();
        short.stages[1]!.lessons[0]!.new_concepts = [{ id: "looks_sayforsecs", labels: COURSE_BLOCK_NAMES["looks_sayforsecs"]! }];
        short.stages[1]!.lessons[0]!.exercises = Array.from({ length: 3 }, () => ({ ...exercise(["looks_sayforsecs", "motion_movesteps"]), question: 'Khối "nói" hiện bong bóng gì?' }));
        short.stages[1]!.lessons[1]!.exercises = Array.from({ length: 3 }, () => exercise(["control_repeat", "looks_sayforsecs"]));
        expect(checkCourse(short, spec).filter((p) => p.code === "UNTAUGHT")).toEqual([]);
        const value = course();
        value.stages[0]!.lessons[0]!.exercises[0] = { ...exercise(["event_whenflagclicked"]), question: "Khối nào làm nhân vật biến mất?", answer: "ẩn", distractors: ["hiện", "Không khối nào"] };
        expect(checkCourse(value, spec).filter((p) => p.code === "UNTAUGHT").map((p) => p.message).join(" ")).toMatch(/looks_hide.*looks_show|looks_show.*looks_hide/s);
    });

    it("dựng thử 23/12: gọi tắt 'Thay đổi', 'x/y' không phải phép chia, lựa chọn chữ thường cạnh đáp án không phải tên khối, ô trống và ô biến trong ảnh, tên bài gọi khối chưa dạy", () => {
        // Nới gọi tắt chỉ khi người gọi coi nhóm là "một trong" (anyOf, bộ soát); audit.ts coi là "tất cả" nên giữ cách cũ.
        expect(TOOL_PACKS.SCRATCH3.mentions("Thay đổi", { anyOf: true })[0]).toEqual(expect.arrayContaining(["data_changevariableby", "motion_changexby", "pen_changePenColorParamBy"]));
        expect(TOOL_PACKS.SCRATCH3.mentions("Thay đổi")).toEqual([["pen_changePenColorParamBy"]]);
        // Ô nhiều chữ cách dấu một khoảng trắng vẫn là phép so sánh; lời thoại "Đợi…" không phải tên khối.
        expect(courseOpcodesInText('Gắn "đồng hồ bấm giờ > 5" vào khối Nếu.')).toEqual(["operator_gt"]);
        expect(TOOL_PACKS.SCRATCH3.mentions('Mèo nói "Đợi…" rồi chạy.', { anyOf: true })).toEqual([]);
        // "A và B" nối hai tên khối là hai khối; biểu thức "Điểm > 5 và chạm màu đỏ" vẫn là khối "… và …".
        expect(TOOL_PACKS.SCRATCH3.mentions("Khi bấm vào cờ xanh và Di chuyển … bước", { anyOf: true })).toEqual([["event_whenflagclicked"], ["motion_movesteps"]]);
        expect(TOOL_PACKS.SCRATCH3.mentions("'Điểm > 5 và chạm màu đỏ'", { anyOf: true })).toEqual([["operator_and"]]);
        expect(TOOL_PACKS.SCRATCH3.mentions('"Chuột được nhấn? và phím space được bấm?"', { anyOf: true })).toEqual([["operator_and"]]);
        expect(TOOL_PACKS.SCRATCH3.mentions('Tạo một biến tên là "Màu".', { anyOf: true })).toEqual([]);
        // "và" không có vế bên kia (tách không được): trước đây gọi lại chính nó tới tràn ngăn xếp.
        expect(TOOL_PACKS.SCRATCH3.mentions("a … và", { anyOf: true })).toEqual([["operator_and"]]);
        // Câu chọn khối: số trong đáp án là giá trị của khối; câu hỏi tính kết quả thì vẫn so số.
        const pick = (question: string, answer: string) => {
            const value = course();
            value.stages[0]!.lessons[1]!.exercises[0] = { type: "MCQ", question, answer, distractors: ["Di chuyển 200 bước", "Không khối nào"], uses: ["motion_movesteps"] };
            return checkCourse(value, spec).filter((p) => p.where === "lesson 2, exercise 1" && p.code === "ANSWER_MISMATCH").length;
        };
        expect(pick("Muốn mèo đi xa hơn, em chọn khối nào?", "Di chuyển 50 bước")).toBe(0);
        expect(pick("Muốn mèo lên trên cùng, em chọn khối nào?", "Thay đổi y một lượng 100")).toBe(0);
        expect(pick("Mèo đi 10 bước rồi 20 bước. Tổng cộng mèo đi bao nhiêu bước?", "Di chuyển 50 bước")).toBe(1);
        expect(courseOpcodesInText("Gắn khối 'Thay đổi x/y' vào dưới khối sự kiện")).toEqual([]);
        expect(courseOpcodesInText('Khối "10 / 2" cho kết quả bao nhiêu?')).toEqual(["operator_divide"]);
        const options = (answer: string) => {
            const value = course();
            value.stages[0]!.lessons[0]!.exercises[0] = { ...exercise(["event_whenflagclicked"]), question: "Hiệu ứng làm nhân vật trông thế nào?", answer, distractors: ["Tối hơn", "Nhỏ hơn"] };
            return checkCourse(value, spec).filter((p) => p.code === "UNTAUGHT").map((p) => p.message).join(" ");
        };
        expect(options("Sáng hơn")).toBe("");
        expect(options("ẩn")).toMatch(/operator_lt/);
        const base = course().stages[0]!.lessons[1]!;
        const picture = (inputs: Record<string, unknown>) => ({ ...base, steps: Array.from({ length: 4 }, () => ({ text: "Thực hành.", image_id: "b1" })),
            images: [{ id: "b1", kind: "blocks" as const, caption: "Khối", source: { dsl: { scripts: [[{ opcode: "control_if", inputs }]] } } }] }) as typeof base;
        const imageProblems = (inputs: Record<string, unknown>, before: string[]) => checkLesson(picture(inputs), before, spec, { concepts: false }).filter((p) => p.where.includes("image")).map((p) => p.code);
        expect(imageProblems({ CONDITION: "" }, ["event_whenflagclicked", "control_if"])).toEqual([]);
        const variable = { CONDITION: { opcode: "operator_gt", inputs: { OPERAND1: { opcode: "data_variable", inputs: { VARIABLE: "Điểm" } }, OPERAND2: 50 } } };
        expect(imageProblems(variable, ["event_whenflagclicked", "control_if", "operator_gt", "data_setvariableto"])).toEqual([]);
        expect(imageProblems(variable, ["event_whenflagclicked", "control_if", "operator_gt"])).toEqual(["UNTAUGHT"]);
        const jrSpec: CourseSpec = { ...spec, tool: "SCRATCHJR", age_max: 7 };
        const jrPlan: Plan = { title: "Jr", description: "Bé làm nhân vật.", promises: [{ text: "Nhân vật ẩn hiện", lessons: [2] }], stages: [
            { title: "A", lessons: [{ title: "Cờ xanh", new_concepts: ["onflag"], review: [], project: "Chào", difficulty: 1 }, { title: "Ẩn và Hiện", new_concepts: ["hide"], review: ["onflag"], project: "Trốn tìm", difficulty: 1 }] },
            { title: "B", lessons: [{ title: "Đi sang phải", new_concepts: ["forward"], review: ["hide"], project: "Đi", difficulty: 2 }, { title: "Lớn lên", new_concepts: ["grow"], review: ["forward"], project: "Lớn", difficulty: 2 }] },
        ] };
        expect(checkPlan(jrPlan, jrSpec).map((p) => `${p.where} ${p.code} ${p.message.slice(0, 40)}`)).toEqual(['lesson 2 UNTAUGHT lesson 2 title "Ẩn và Hiện" names show (']);
        // Tên một vế là chủ đề chung ("Phát âm thanh" trùng đầu nhãn "Phát âm thanh … đến hết"); bài "Dự án tốt nghiệp" trong dàn bài bị bắt.
        jrPlan.stages[0]!.lessons[1]!.title = "Phát âm thanh";
        jrPlan.stages[1]!.lessons[1]!.title = "Dự án tốt nghiệp";
        expect(checkPlan(jrPlan, { ...jrSpec, tool: "SCRATCH3" }).filter((p) => p.code === "UNTAUGHT" && p.message.includes("title"))).toEqual([]);
        expect(checkPlan(jrPlan, jrSpec).map((p) => `${p.where} ${p.code}`)).toEqual(["lesson 4 COUNTS"]);
        // Đáp án bài điền xét tại chỗ: "Màu" là ô của khối hiệu ứng; đáp án là trọn tên khối chưa dạy thì vẫn bắt. Tên viết tắt "…" là mọi khối bắt đầu như vậy.
        const fill = (answer: string) => {
            const value = course();
            value.stages[0]!.lessons[0]!.exercises[0] = { type: "FILL_BLANK", question: "Em dùng khối Thay đổi hiệu ứng ___ một lượng 5.", answer, distractors: [], uses: ["event_whenflagclicked"] };
            return checkCourse(value, spec).filter((p) => p.code === "UNTAUGHT").map((p) => p.message).join(" ");
        };
        expect(fill("Màu")).toBe("");
        expect(fill("Ẩn")).toMatch(/looks_hide/);
        expect(TOOL_PACKS.SCRATCH3.mentions("Khác nhau giữa 'Đi tới điểm x…' và 'Lướt trong … giây tới điểm x…'?", { anyOf: true })).toEqual([["motion_goto", "motion_gotoxy"], ["motion_glideto", "motion_glidesecstoxy"]]);
        // Câu đã điền nhắc khối thì không xét đáp án riêng: "Nói" của 'Khối "___ Xin chào! trong 2 giây"' là khối đã dạy "Nói … trong … giây".
        const said = course();
        said.stages[0]!.lessons[0]!.new_concepts = [{ id: "looks_sayforsecs", labels: COURSE_BLOCK_NAMES["looks_sayforsecs"]! }];
        for (const question of ['Khối "___ Xin chào! trong 2 giây" làm mèo nói.', "Em kéo khối ___ Xin chào trong 2 giây vào dưới khối cờ xanh nhé."]) {
            said.stages[0]!.lessons[0]!.exercises[0] = { type: "FILL_BLANK", question, answer: "Nói", distractors: [], uses: ["looks_sayforsecs"] };
            expect(checkCourse(said, spec).filter((p) => p.where === "lesson 1, exercise 1" && p.code === "UNTAUGHT"), question).toEqual([]);
        }
        // Tên khối có chữ "và" trong tên bài không bị tách đôi.
        const ask: Plan = { ...jrPlan, stages: [{ title: "A", lessons: [{ title: "Cờ xanh", new_concepts: ["event_whenflagclicked"], review: [], project: "Chào", difficulty: 1 }, { title: "Hỏi và đợi", new_concepts: ["sensing_askandwait"], review: ["event_whenflagclicked"], project: "Hỏi tên", difficulty: 1 }] },
            { title: "B", lessons: [{ title: "Nói", new_concepts: ["looks_say"], review: ["sensing_askandwait"], project: "Nói", difficulty: 2 }, { title: "Lặp", new_concepts: ["control_repeat"], review: ["looks_say"], project: "Lặp", difficulty: 2 }] }] };
        expect(checkPlan(ask, spec).filter((p) => p.message.includes("title"))).toEqual([]);
        ask.stages[0]!.lessons[1]!.title = "Trò chuyện: Hỏi và đợi";
        expect(checkPlan(ask, spec).filter((p) => p.message.includes("title"))).toEqual([]);
    });

    it("ảnh khối: khối lồng và chuỗi trong khối chữ C được đọc; khối chưa dạy trong ảnh bị bắt; chữ ngắn tiếng Việt trong ô được phép; ảnh dùng lại khối cũ tính là dùng lại", () => {
        const value = course();
        const l2 = value.stages[0]!.lessons[1]!;
        l2.exercises[0]!.uses = ["motion_movesteps"];
        l2.steps = Array.from({ length: 4 }, () => ({ text: 'Kéo khối "di chuyển 10 bước".', image_id: "b1" }));
        l2.images = [{ id: "b1", kind: "blocks", caption: "Khối", source: { dsl: { scripts: [[{ opcode: "event_whenflagclicked" }, { opcode: "motion_movesteps", inputs: { STEPS: 10 } }]] } } }];
        expect(checkCourse(value, spec)).toEqual([]);
        l2.images = [{ id: "b1", kind: "blocks", caption: "Khối", source: { dsl: { scripts: [[{ opcode: "event_whenflagclicked" }, { opcode: "control_forever", inputs: { SUBSTACK: [{ opcode: "motion_movesteps", inputs: { STEPS: { opcode: "operator_random", inputs: { FROM: 1, TO: "Xin chào" } } } }] } }]] } } }];
        const problems = checkCourse(value, spec);
        expect(Value.Check(Course, value)).toBe(true);
        expect(problems.filter((p) => p.code === "UNTAUGHT").map((p) => p.message).join(" ")).toMatch(/control_forever[\s\S]*operator_random/);
        expect(problems.some((p) => p.code === "IMAGE_TEXT")).toBe(false);
        (l2.images[0]!.source as { dsl: { scripts: unknown[][] } }).dsl.scripts = [[{ opcode: "motion_movesteps", inputs: { STEPS: "Con mèo đi rất xa rồi quay lại chỗ cũ" } }]];
        expect(codes(value)).toContain("IMAGE_TEXT");
    });

    it("thẻ cần kiểm tra viết khác kiểu và ghi chú trần trong needs_review đều chặn xuất bản", () => {
        for (const text of ["[CẦN KIỂM TRA]", "[Cần kiểm tra: tên âm thanh]", "[NEEDS REVIEW] x", "[cần kiểm tra – tên phông]", "[Cần kiểm tra: tên âm thanh]".normalize("NFD")]) {
            const value = course();
            value.stages[0]!.lessons[0]!.theory = `Lý thuyết ${text}`;
            expect(collectNeedsReview(value).length, text).toBe(1);
        }
        const value = course();
        value.stages[0]!.lessons[0]!.needs_review = ["kiểm tra tên âm thanh Meo"];
        expect(collectNeedsReview(value)).toEqual(["kiểm tra tên âm thanh Meo"]);
    });

    it("bắt số bước, số bài tập, số câu kiểm tra, FILL_BLANK thiếu ô trống, rubric sai nhóm và ảnh rỗng", () => {
        const value = course();
        value.stages[0]!.lessons[0]!.steps = [{ text: "Một bước.", image_id: null }];
        value.stages[0]!.lessons[0]!.exercises = [exercise(["event_whenflagclicked"])];
        value.stages[0]!.stage_test = test(["event_whenflagclicked"], 1);
        value.certificate_exam = test(["event_whenflagclicked"], 11);
        value.stages[0]!.lessons[1]!.exercises[0] = { ...exercise(["motion_movesteps"]), type: "FILL_BLANK", question: "Điền số.", answer: "2", distractors: [] };
        value.stages[0]!.lessons[1]!.rubric = { requiredEvents: ["motion_movesteps"], requiredOpcodes: [], requiredSprites: [], minBlocks: 1 };
        value.stages[0]!.lessons[1]!.sample_project = { description: "Dự án", required_sprites: [] };
        value.stages[0]!.lessons[1]!.images = [{ id: "s1", kind: "screenshot", caption: "Ảnh", source: { scenario: "  " } }, { id: "b1", kind: "blocks", caption: "", source: { dsl: { scripts: [[]] } } }];
        expect(codes(value)).toEqual(expect.arrayContaining(["COUNTS", "ANSWER_MISMATCH", "RUBRIC", "IMAGE_MISSING"]));
        const split = course();
        split.stages[0]!.lessons[0]!.rubric = { requiredEvents: ["motion_movesteps"], requiredOpcodes: [], requiredSprites: [], minBlocks: 1 };
        expect(checkCourse(split, spec).some((p) => p.code === "RUBRIC")).toBe(true);
        const fill = course();
        fill.stages[0]!.lessons[0]!.exercises[0] = { ...exercise(["event_whenflagclicked"]), type: "FILL_BLANK", question: "Điền ___ vào đây.", answer: "Đúng", distractors: [] };
        expect(checkCourse(fill, spec).some((p) => p.code === "ANSWER_MISMATCH")).toBe(false);
        const noRubric = course();
        noRubric.stages[0]!.lessons[0]!.sample_project = { description: "Dự án", required_sprites: ["Mèo"] };
        expect(checkCourse(noRubric, spec).some((p) => p.code === "RUBRIC")).toBe(true);
    });
});
