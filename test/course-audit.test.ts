import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { auditCourse, loadImportDir, loadProdBackup, parseKhoi1, type AuditCourse } from "../src/course-build/audit.js";
import type { ProblemCode } from "../src/course-build/check.js";

const tempDirs: string[] = [];
const tempDir = () => {
    const dir = mkdtempSync(path.join(tmpdir(), "course-audit-"));
    tempDirs.push(dir);
    return dir;
};
afterEach(() => tempDirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const labels = [
    ["Khi bấm vào cờ xanh", "Khi bấm vào cờ xanh"],
    ["di chuyển (10) bước", "di chuyển (10) bước"],
    ["nói (Xin chào!)", "nói (Xin chào!)"],
    ["lặp lại (3) lần", "lặp lại (3) lần"],
];
const lessonFixture = (index: number) => {
    const [label] = labels[index]!;
    const reuse = index > 0 ? `\n\n**Ôn lại:** dùng "${labels[index - 1]![0]}".` : "\n\n**Ôn lại:** chưa có.";
    return {
        code: `B${String(index + 1).padStart(2, "0")}`,
        title: `Bài ${index + 1}`,
        starter: null,
        teacherNote: "",
        activities: [
            { type: "CONTENT", title: "Bài học", content: { blocks: [
                { type: "TEXT", markdown: `## Khối mới và phần ôn lại\n\n**Khái niệm 1 – Bài học**\n- "${label}"${reuse}` },
                { type: "TEXT", markdown: `## Hướng dẫn từng bước\n\n1. Kéo khối "${label}" vào khu lập trình.` },
                { type: "IMAGE", frame: `${index + 1}.1`, alt: "Minh hoạ bước học." },
            ] } },
            { type: "MCQ", title: "Câu hỏi", tests: "", content: { prompt: [{ type: "TEXT", markdown: "Chọn đáp án đúng." }], options: [{ text: "A" }, { text: "B" }] } },
        ],
    };
};
const examFixture = (code: string, tests: string, teachesAt = "Bài 1") => ({
    code, title: `Đề ${code}`, role: "CHECKPOINT", activities: [{ code, type: "MCQ", tests, teachesAt, spare: false, content: { prompt: [{ type: "TEXT", markdown: "Chọn đáp án." }], options: [{ text: "A" }, { text: "B" }] } }],
});

function importFixture(): { dir: string; course: AuditCourse } {
    const dir = tempDir();
    for (let i = 0; i < 4; i++) {
        writeFileSync(path.join(dir, `B${String(i + 1).padStart(2, "0")}.json`), JSON.stringify(lessonFixture(i)));
    }
    writeFileSync(path.join(dir, "EX-chang1.json"), JSON.stringify(examFixture("C1", "Khi bấm vào cờ xanh")));
    writeFileSync(path.join(dir, "EX-chang2.json"), JSON.stringify(examFixture("C1", "di chuyển (10) bước", "Bài 3")));
    return { dir, course: loadImportDir(dir) };
}
const codes = (course: AuditCourse): ProblemCode[] => auditCourse(course).map((problem) => problem.code);
const clone = (course: AuditCourse): AuditCourse => structuredClone(course);

describe("course audit", () => {
    it("loads and accepts a small import course with two stages and checkpoints", () => {
        const { course } = importFixture();
        expect(course.stages).toHaveLength(2);
        expect(course.stages.map((stage) => stage.lessons.length)).toEqual([2, 2]);
        expect(auditCourse(course)).toEqual([]);
    });

    it("detects lesson, image, progression, reuse, and exam issues", () => {
        const { course } = importFixture();

        const tooMany = clone(course);
        tooMany.stages[0]!.lessons[0]!.explicitNewConcepts = 3;
        expect(codes(tooMany)).toContain("TOO_MANY_NEW");

        const noReuse = clone(course);
        noReuse.stages[0]!.lessons[1]!.sections = [{ heading: "Khối mới", markdown: '"di chuyển (10) bước"' }];
        noReuse.stages[0]!.lessons[1]!.exercises = [];
        expect(codes(noReuse)).toContain("NO_REUSE");

        const untaughtLesson = clone(course);
        untaughtLesson.stages[0]!.lessons[0]!.exercises[0]!.text = 'Dùng "đặt x bằng 5".';
        expect(codes(untaughtLesson)).toContain("UNTAUGHT");

        const unknownOption = clone(course);
        unknownOption.stages[0]!.lessons[0]!.exercises[0]!.text = "Chọn một đáp án.";
        unknownOption.stages[0]!.lessons[0]!.exercises[0]!.wrongOptions = ['"đặt x bằng 5"'];
        expect(codes(unknownOption)).toContain("UNTAUGHT_OPTION_WARNING");

        const missingImage = clone(course);
        missingImage.stages[0]!.lessons[0]!.images = 0;
        expect(codes(missingImage)).toContain("IMAGE_MISSING");

        const wrongStage = clone(course);
        expect(wrongStage.stages[0]!.checkpoint).toBeDefined();
        expect(wrongStage.stages[0]!.checkpoint!.questions).toHaveLength(1);
        wrongStage.stages[0]!.checkpoint!.questions[0]!.tests = "lặp lại (3) lần";
        expect(codes(wrongStage)).toContain("WRONG_STAGE");

        const notTaughtExam = clone(course);
        notTaughtExam.stages[0]!.checkpoint!.questions[0]!.tests = '"đặt x bằng 5"';
        expect(codes(notTaughtExam)).toContain("UNTAUGHT_EXAM");

        const badTeachesAt = clone(course);
        badTeachesAt.stages[0]!.checkpoint!.questions[0]!.teachesAt = "Bài 99";
        expect(codes(badTeachesAt)).toContain("INVALID_TEACHES_AT");
    });

    it("detects description mismatch and untaught nested-loop practical requirements", () => {
        const { course } = importFixture();
        const changed = clone(course);
        changed.stages[0]!.title = "Chặng 1: Bản sao";
        changed.stages[1]!.lessons[0]!.newOpcodes.push("control_create_clone_of");
        changed.stages[1]!.lessons[0]!.newConceptText += '\n"tạo bản sao của nhân vật"';
        changed.exams.push({ code: "CERT", title: "Thi chứng chỉ", role: "CERT", questions: [], practical: [{ title: "Vẽ hoa", text: "Dùng vòng lặp lồng nhau để vẽ hoa.", rubric: "" }] });
        expect(codes(changed)).toEqual(expect.arrayContaining(["DESCRIPTION_MISMATCH", "PRACTICAL_UNTAUGHT"]));
    });

    it("loads the prod backup pair and reads V2 content strings", () => {
        const dir = tempDir();
        const treeFile = path.join(dir, "tree.json");
        const activitiesFile = path.join(dir, "activities.json");
        const contentId = "content-1";
        const examId = "exam-1";
        writeFileSync(treeFile, JSON.stringify({ title: "Scratch thử", description: "Khóa thử", modules: [{ title: "Chặng 1: Khởi đầu", lessons: [
            { id: "L1", title: "Bài mở đầu", kind: "STANDARD", activities: [{ id: contentId, type: "CONTENT" }] },
            { id: "E1", title: "Thử thách chặng 1", kind: "EXAM", activities: [{ id: examId, type: "MCQ" }] },
        ] }] }));
        writeFileSync(activitiesFile, JSON.stringify({
            [contentId]: JSON.stringify({ type: "CONTENT", content: { blocks: [
                { type: "TEXT", markdown: '## Em sẽ học được\n\n- "Khi bấm vào cờ xanh"\n\n## Các bước làm\n\n1. Dùng "Khi bấm vào cờ xanh".' },
                { type: "IMAGE", frame: "1.1" },
            ] } }),
            [examId]: JSON.stringify({ type: "MCQ", title: "Câu 1", content: { question: '"Khi bấm vào cờ xanh"', options: ["A", "B"] } }),
        }));
        const course = loadProdBackup(treeFile, activitiesFile);
        expect(course.stages[0]!.lessons[0]!.newOpcodes).toContain("event_whenflagclicked");
        expect(course.stages[0]!.checkpoint?.questions).toHaveLength(1);
        expect(auditCourse(course)).toEqual([]);
    });
    it("counts blocks used in the steps as taught, but not blocks only in the optional extension", () => {
        const { course } = importFixture();
        const used = clone(course);
        used.stages[0]!.lessons[0]!.usedOpcodes.push("motion_setx");
        used.stages[0]!.checkpoint!.questions[0]!.tests = '"đặt x bằng 5"';
        expect(codes(used)).not.toContain("UNTAUGHT_EXAM");

        const dir = tempDir();
        const lesson = lessonFixture(0);
        (lesson.activities[0]!.content as { blocks: unknown[] }).blocks.push({ type: "TEXT", markdown: '## Thử thách mở rộng (tùy chọn)\n\nThử "đặt x bằng 5".' });
        writeFileSync(path.join(dir, "B01.json"), JSON.stringify(lesson));
        expect(loadImportDir(dir).stages[0]!.lessons[0]!.usedOpcodes).not.toContain("motion_setx");
    });

    it("checks practical tasks of stage exams against blocks taught up to that stage", () => {
        const { course } = importFixture();
        const changed = clone(course);
        changed.stages[0]!.practice = { code: "TH1", title: "Thực hành chặng 1", role: "CHECKPOINT", stageNumber: 1, questions: [], practical: [{ title: "Dự án", text: 'Dùng "lặp lại (3) lần".', rubric: "" }] };
        expect(codes(changed)).toContain("PRACTICAL_UNTAUGHT");
    });

    it("uses ScratchJr labels when auditing whether an exam block was taught", () => {
        const course: AuditCourse = {
            tool: "SCRATCHJR", title: "Jr", description: "Khóa ScratchJr", maxNewPerLesson: 1,
            stages: [{ title: "Bắt đầu", lessons: [{
                code: "B01", title: "Cờ xanh", sections: [{ heading: "Khối mới và phần ôn lại", markdown: '"Khi bấm cờ xanh"' }],
                images: 1, exercises: [], newOpcodes: ["onflag"], usedOpcodes: ["onflag"], newConceptText: '"Khi bấm cờ xanh"',
            }], checkpoint: { code: "EX1", title: "Kiểm tra", role: "CHECKPOINT", stageNumber: 1, questions: [{ type: "MCQ", text: 'Khối "Quay phải" dùng để làm gì?' }] } }],
            exams: [],
        };
        expect(codes(course)).toContain("UNTAUGHT_EXAM");
    });

    it("uses App Inventor raw ids in audit without treating ordinary words as concepts", () => {
        const course: AuditCourse = {
            tool: "APPINVENTOR", title: "App", description: "Xưởng App", maxNewPerLesson: 2,
            stages: [{ title: "Thông báo", lessons: [{
                code: "B01", title: "Thông báo", sections: [{ heading: "Khối mới", markdown: "Notifier.ShowAlert" }],
                images: 1, exercises: [], newOpcodes: ["Notifier.ShowAlert"], usedOpcodes: ["Notifier.ShowAlert"], newConceptText: "Notifier.ShowAlert",
            }], checkpoint: { code: "EX1", title: "Kiểm tra", role: "CHECKPOINT", stageNumber: 1, questions: [
                { type: "MCQ", text: "Notifier.ShowAlert" }, { type: "MCQ", text: "Em bấm nút rồi xem kết quả." },
            ] } }],
            exams: [],
        };
        expect(codes(course)).not.toContain("UNTAUGHT_EXAM");
        const notTaught = clone(course);
        notTaught.stages[0]!.checkpoint!.questions[0]!.text = "Notifier.ShowChooseDialog";
        expect(codes(notTaught)).toContain("UNTAUGHT_EXAM");
    });

    it("fails loudly on a missing activity or a checkpoint without a stage", () => {
        const dir = tempDir();
        const treeFile = path.join(dir, "tree.json");
        const activitiesFile = path.join(dir, "activities.json");
        writeFileSync(treeFile, JSON.stringify({ title: "T", modules: [{ title: "Chặng 1", lessons: [{ id: "L1", title: "Bài 1", kind: "STANDARD", activities: [{ id: "missing" }] }] }] }));
        writeFileSync(activitiesFile, "{}");
        expect(() => loadProdBackup(treeFile, activitiesFile)).toThrow(/missing/);

        const importDir = tempDir();
        for (let i = 0; i < 2; i++) writeFileSync(path.join(importDir, `B0${i + 1}.json`), JSON.stringify(lessonFixture(i)));
        writeFileSync(path.join(importDir, "EX-chang3.json"), JSON.stringify(examFixture("C3", "Khi bấm vào cờ xanh")));
        expect(() => loadImportDir(importDir)).toThrow(/EX-chang3/);
    });
});

describe("parseKhoi1", () => {
    it("sets the young-course limit from the upper age bound", () => {
        expect(parseKhoi1("Độ tuổi: 5–7")).toMatchObject({ ageMin: 5, ageMax: 7, young: true, maxNewPerLesson: 1 });
        const older = parseKhoi1("Độ tuổi: 6-10+");
        expect(older.young).toBe(false);
        expect(older.maxNewPerLesson).toBe(2);
        expect(older.ageMax).toBe(Number.POSITIVE_INFINITY);
    });

    it("reads limit overrides, desired lessons, and known errors", () => {
        expect(parseKhoi1("Độ tuổi: 5-7\nSố bài mong muốn: 12–16\nMỗi bài tối đa 3 khái niệm mới\nLỖI PHẢI SỬA:\n  1. Lỗi đầu.\n  2. Lỗi sau.")).toMatchObject({
            maxNewPerLesson: 3, desiredLessons: "12–16", knownErrors: ["Lỗi đầu.", "Lỗi sau."],
        });
        expect(parseKhoi1("Số khái niệm mới tối đa mỗi bài: 1").maxNewPerLesson).toBe(1);
    });

    it("accepts the ScratchJr Khối 1 brief's age and lesson summary", () => {
        expect(parseKhoi1("- Khoá: Lập trình Scratch Jr | Độ tuổi: 5–7 | Thiết bị: máy tính bảng, App chưa có tiếng Việt\n- Số bài mong muốn: 20, chia 4 chặng | Mỗi bài tối đa 1 khái niệm mới\n- LỖI PHẢI SỬA:\n  1. Thiếu hình ở một số bài.")).toMatchObject({
            ageMin: 5, ageMax: 7, young: true, maxNewPerLesson: 1, desiredLessons: "20, chia 4 chặng", knownErrors: ["Thiếu hình ở một số bài."],
        });
    });
});
