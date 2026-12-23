import type { Problem } from "./check.js";
import type { Course, CourseSpec } from "./schema.js";
import { TOOL_PACKS } from "./tools.js";

/**
 * Báo cáo tự kiểm tra (T3 bước 4, như BUOC4 của khoá làm tay), sinh bằng code: lời hứa ↔ bài, "LỖI PHẢI SỬA" ↔ cách sửa, bảng bài, ma trận phủ khái niệm,
 * câu đề chặng ↔ bài dạy, số khung hình, chỗ CẦN KIỂM TRA còn lại, lỗi soát bằng code.
 * shortcut: chỉ viết tiếng Việt (người đọc là chủ dự án/giáo viên duyệt), khoá ngôn ngữ khác vẫn ra báo cáo tiếng Việt; khi trung tâm nước ngoài dùng thì thêm bộ chữ.
 */
export function courseReport(course: Course, problems: Problem[], spec?: CourseSpec): string {
    const pack = TOOL_PACKS[course.tool];
    const name = (id: string) => `${pack.label(id, course.language)} (${id})`;
    const lessons = course.stages.flatMap((stage, si) => stage.lessons.map((lesson) => ({ lesson, stage: si + 1 })));
    const taughtAt = new Map(lessons.flatMap(({ lesson }) => lesson.new_concepts.map((c) => [c.id, lesson.number] as const)));
    const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
    const out: string[] = [
        `# Báo cáo tự kiểm tra: ${course.title}`, "",
        `- Công cụ: ${pack.displayName}; tuổi ${course.age_min}–${course.age_max}; ${course.stages.length} chặng, ${lessons.length} bài.`,
        ...(course.exams ? [`- Đề chặng ${course.exams.checkpoint_questions} câu bốc ${course.exams.checkpoint_draw}; thi thử bốc ${course.exams.mock1_draw} và ${course.exams.mock2_draw}; chứng chỉ bốc ${course.exams.cert_draw} câu lý thuyết + 1 trong ${course.final?.cert_practicals.length ?? 0} đề thực hành; ${course.exams.requires_mock ? "phải thi thử trước" : "không bắt thi thử"}.`] : []),
        `- Dự án tốt nghiệp: ${(course.final?.capstone.title.replace(/^dự án tốt nghiệp\s*[:：–-]?\s*/iu, "") || course.final?.capstone.title) || "chưa có"}.`,
        `- Xuất bản được: ${course.publishable ? "có" : "chưa"} (${problems.length} lỗi soát bằng code, ${course.needs_review.length} chỗ cần kiểm tra).`, "",
    ];
    if (course.description) out.push("## Mô tả khoá", "", course.description, "");
    out.push("## Lời hứa ↔ bài chứng minh", "");
    for (const p of course.promises ?? []) out.push(`- ${p.text} → bài ${p.lessons.join(", ") || "**chưa có bài**"}`);
    if (!course.promises?.length) out.push("- (chưa có)");
    out.push("");
    if (spec?.fix_list?.length) {
        out.push("## LỖI PHẢI SỬA (Khối 1) → đã sửa ở đâu", "");
        spec.fix_list.forEach((item, i) => {
            const fix = course.fixes?.find((f) => f.item === i + 1);
            out.push(`${i + 1}. ${item}`, `   - ${fix ? `${fix.how}${fix.lessons.length ? ` (bài ${fix.lessons.join(", ")})` : ""}` : "**CHƯA SỬA**"}`);
        });
        out.push("");
    }
    out.push("## Bảng bài", "", "| Chặng | Bài | Tên | Khối mới | Ôn lại | Dự án | Độ khó | Loại | Khung hình |", "|---|---|---|---|---|---|---|---|---|");
    for (const { lesson, stage } of lessons) {
        out.push(`| ${stage} | ${lesson.number} | ${cell(lesson.title)} | ${cell(lesson.new_concepts.map((c) => c.labels[course.language]).join(", "))} | ${cell((lesson.review ?? []).map((id) => pack.label(id, course.language)).join(", "))} | ${cell(lesson.project_title ?? "")} | ${lesson.difficulty ?? ""} | ${lesson.kind === "debug" ? "tìm và sửa lỗi" : "bài chính"} | ${lesson.images.length} |`);
    }
    out.push("");
    // Ma trận phủ: khái niệm dạy ở bài nào, được dùng lại ở bài nào (bài tập, rubric, ảnh, ôn lại), có trong đề chặng nào.
    out.push("## Ma trận phủ khái niệm", "", "| Khái niệm | Dạy ở bài | Dùng lại ở bài | Có trong đề chặng |", "|---|---|---|---|");
    for (const [id, at] of taughtAt) {
        const reused = lessons.filter(({ lesson }) => lesson.number > at && (
            (lesson.review ?? []).includes(id) || lesson.exercises.some((e) => e.uses.includes(id)) || JSON.stringify(lesson.rubric ?? {}).includes(`"${id}"`)
            || lesson.images.some((im) => JSON.stringify(im).includes(`"${id}"`)))).map(({ lesson }) => lesson.number);
        const tested = course.stages.flatMap((s, si) => (s.stage_test.questions.some((q) => q.uses.includes(id)) ? [si + 1] : []));
        out.push(`| ${cell(name(id))} | ${at} | ${reused.join(", ") || "—"} | ${tested.join(", ") || "—"} |`);
    }
    out.push("");
    out.push("## Câu đề chặng ↔ bài dạy", "");
    let untaught = 0;
    course.stages.forEach((stage, si) => {
        const last = stage.lessons.at(-1)?.number ?? 0;
        out.push(`### Thử thách chặng ${si + 1} (${stage.stage_test.questions.length} câu)`, "");
        stage.stage_test.questions.forEach((q, i) => {
            const late = q.uses.filter((id) => (taughtAt.get(id) ?? Infinity) > last);
            untaught += late.length ? 1 : 0;
            const uses = q.uses.map((id) => `${pack.label(id, course.language)} (bài ${taughtAt.get(id) ?? "?"})`).join(", ");
            out.push(`- Câu ${i + 1}${q.difficulty ? ` [${q.difficulty}]` : ""}: dạy ở bài ${q.taught_in ?? "?"}; khối: ${uses || "—"}${late.length ? ` — **CHƯA DẠY tới chặng này: ${late.join(", ")}**` : ""}`);
        });
        out.push("");
    });
    out.push(`Số câu hỏi thứ chưa dạy: ${untaught}.`, "");
    out.push("## Chỗ cần kiểm tra còn lại", "", ...(course.needs_review.length ? course.needs_review.map((x) => `- ${x}`) : ["- (không còn)"]), "");
    out.push("## Lỗi soát bằng code", "", ...(problems.length ? problems.map((p) => `- ${p.where} [${p.code}]: ${p.message}`) : ["- (không có)"]), "");
    return out.join("\n");
}
