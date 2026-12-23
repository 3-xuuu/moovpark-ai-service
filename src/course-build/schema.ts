import { Type, type Static } from "@sinclair/typebox";

const Concept = Type.Object({ id: Type.String(), labels: Type.Object({ vi: Type.String(), en: Type.String() }) });
const Exercise = Type.Object({
    type: Type.Union([Type.Literal("MCQ"), Type.Literal("FILL_BLANK"), Type.Literal("ORDER")]),
    question: Type.String(), answer: Type.String(), distractors: Type.Array(Type.String()), uses: Type.Array(Type.String()),
    // T3: lời giải hiện cho em sau khi nộp; câu đề chặng ghi bài dạy khái niệm được hỏi ("Dạy ở bài") và độ khó.
    explanation: Type.Optional(Type.String()), taught_in: Type.Optional(Type.Integer()),
    difficulty: Type.Optional(Type.Union([Type.Literal("easy"), Type.Literal("medium"), Type.Literal("hard")])),
});
// DSL tạm (chưa có HUONG-DAN-DSL.md): ô nhận số, chữ ngắn, một khối lồng (ô "lấy ngẫu nhiên") hoặc một chuỗi khối (bên trong "lặp lại").
export const DslBlock = Type.Recursive((Self) => Type.Object({ opcode: Type.String(), inputs: Type.Optional(Type.Record(Type.String(), Type.Union([Type.Number(), Type.String(), Self, Type.Array(Self)]))) }));
export type DslBlock = Static<typeof DslBlock>;
const Image = Type.Union([
    Type.Object({ id: Type.String(), kind: Type.Literal("blocks"), caption: Type.String(), source: Type.Object({ dsl: Type.Object({ scripts: Type.Array(Type.Array(DslBlock)) }) }) }),
    Type.Object({ id: Type.String(), kind: Type.Literal("screenshot"), caption: Type.String(), source: Type.Object({ scenario: Type.String() }) }),
    Type.Object({ id: Type.String(), kind: Type.Literal("stage"), caption: Type.String(), source: Type.Object({ description: Type.String() }) }),
]);
const Test = Type.Object({ questions: Type.Array(Exercise) });
const StageRubric = Type.Object({ requiredEvents: Type.Array(Type.String()), requiredOpcodes: Type.Array(Type.String()), requiredSprites: Type.Array(Type.String()), minBlocks: Type.Integer({ minimum: 0 }) });
const JrRubric = Type.Object({ requiredOpcodes: Type.Array(Type.String()), minSprites: Type.Integer({ minimum: 0 }), minPages: Type.Integer({ minimum: 0 }), minBlocks: Type.Integer({ minimum: 0 }) });
const AppRubric = Type.Object({ requiredComponents: Type.Array(Type.String()), requiredEvents: Type.Array(Type.String()), minBlocks: Type.Integer({ minimum: 0 }) });
const Rubric = Type.Union([StageRubric, JrRubric, AppRubric]);
const Lesson = Type.Object({
    number: Type.Integer({ minimum: 1 }), title: Type.String(), new_concepts: Type.Array(Concept), theory: Type.String(),
    steps: Type.Array(Type.Object({ text: Type.String(), image_id: Type.Union([Type.String(), Type.Null()]) })), images: Type.Array(Image),
    exercises: Type.Array(Exercise), extensions: Type.Array(Type.Object({ label: Type.String(), text: Type.String(), uses: Type.Array(Type.String()) })),
    sample_project: Type.Union([Type.Object({ description: Type.String(), required_sprites: Type.Array(Type.String()) }), Type.Null()]),
    rubric: Type.Union([Rubric, Type.Null()]),
    needs_review: Type.Array(Type.String()),
    // T3 (khung 10 mục + dàn bài). Khoá cũ không có các trường này: bộ soát chỉ đòi khi bài có `goals`.
    story: Type.Optional(Type.String()), goals: Type.Optional(Type.Array(Type.String())), parent_note: Type.Optional(Type.String()), read_aloud: Type.Optional(Type.String()),
    review: Type.Optional(Type.Array(Type.String())), project_title: Type.Optional(Type.String()), difficulty: Type.Optional(Type.Integer()),
    kind: Type.Optional(Type.Union([Type.Literal("standard"), Type.Literal("debug")])),
    /** Đoạn giáo trình cũ bài này đọc (vị trí UTF-16 trong `spec.source.text`, `end` không tính). */
    source_range: Type.Optional(Type.Object({ start: Type.Integer(), end: Type.Integer() })),
});
/** "Thực hành chặng N": bài dự án, rubric máy chấm + 3 mức cho giáo viên. */
const Practice = Type.Object({ title: Type.String(), task: Type.String(), levels: Type.Object({ good: Type.String(), pass: Type.String(), retry: Type.String() }), rubric: Rubric, needs_review: Type.Array(Type.String()) });
/** Đề thực hành thi chứng chỉ: 100 điểm = 30 máy chấm theo rubric + 70 giáo viên chấm theo `teacher_criteria`. */
const Practical = Type.Object({ title: Type.String(), task: Type.String(), teacher_criteria: Type.String(), rubric: Rubric });
const Capstone = Type.Object({ title: Type.String(), task: Type.String(), criteria: Type.Array(Type.Object({ name: Type.String(), description: Type.String() })), rubric: Rubric });
const Final = Type.Object({ cert_practicals: Type.Array(Practical), capstone: Capstone, needs_review: Type.Array(Type.String()) });
/** Cỡ đề đã chốt (Khối 1, thiếu thì theo khoá mẫu Scratch 3.0). */
const Exams = Type.Object({
    checkpoint_questions: Type.Integer(), checkpoint_draw: Type.Integer(), mock1_draw: Type.Integer(), mock2_draw: Type.Integer(), cert_draw: Type.Integer(), cert_practicals: Type.Integer(), requires_mock: Type.Boolean(),
});
const Stage = Type.Object({ title: Type.String(), lessons: Type.Array(Lesson), stage_test: Test, practice: Type.Optional(Practice) });

export const CourseSpec = Type.Object({
    subject: Type.Literal("programming"), tool: Type.Union([Type.Literal("SCRATCH3"), Type.Literal("SCRATCHJR"), Type.Literal("APPINVENTOR")]), language: Type.Union([Type.Literal("vi"), Type.Literal("en")]),
    age_min: Type.Integer({ minimum: 2, maximum: 99 }), age_max: Type.Integer({ minimum: 2, maximum: 99 }),
    stages: Type.Integer({ minimum: 1, maximum: 20 }), lessons_min: Type.Integer({ minimum: 1, maximum: 100 }), lessons_max: Type.Integer({ minimum: 1, maximum: 100 }),
    brief: Type.String({ maxLength: 30000 }),
    // T5: Khối 1 (form Studio). Đều tuỳ chọn: thiếu thì theo khoá mẫu cùng công cụ.
    device: Type.Optional(Type.String({ maxLength: 200 })), source_language: Type.Optional(Type.String({ pattern: "^[a-z]{2,3}$" })),
    lessons_per_stage: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })), max_new_concepts: Type.Optional(Type.Integer({ minimum: 1, maximum: 3 })),
    requirements: Type.Optional(Type.Array(Type.String({ maxLength: 500 }), { maxItems: 20 })),
    parent_read_aloud: Type.Optional(Type.Boolean()), min_debug_lessons: Type.Optional(Type.Integer({ minimum: 0, maximum: 20 })),
    /** "LỖI PHẢI SỬA" của khoá cũ: dàn bài phải nói sửa từng mục ở đâu. */
    fix_list: Type.Optional(Type.Array(Type.String({ maxLength: 1000 }), { maxItems: 30 })),
    exams: Type.Optional(Type.Object({
        checkpoint_questions: Type.Optional(Type.Integer({ minimum: 6, maximum: 20 })), checkpoint_draw: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
        mock1_draw: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })), mock2_draw: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })), cert_draw: Type.Optional(Type.Integer({ minimum: 1, maximum: 47 })),
        cert_practicals: Type.Optional(Type.Integer({ minimum: 1, maximum: 3 })), requires_mock: Type.Optional(Type.Boolean()),
    }, { additionalProperties: false })),
    /** Giáo trình cũ (chữ `sources/extract`, ảnh `images=1`), không nhét vào `brief`: dàn bài chia đoạn cho từng bài. */
    source: Type.Optional(Type.Object({
        text: Type.String({ maxLength: 100000 }),
        images: Type.Optional(Type.Array(Type.Object({ source_ref: Type.String({ pattern: "^img-\\d{1,4}$" }), description: Type.String({ maxLength: 1000 }), has_text: Type.Optional(Type.Boolean()) }, { additionalProperties: false }), { maxItems: 150 })),
    }, { additionalProperties: false })),
}, { additionalProperties: false });
export const Course = Type.Object({
    subject: Type.Literal("programming"), tool: Type.Union([Type.Literal("SCRATCH3"), Type.Literal("SCRATCHJR"), Type.Literal("APPINVENTOR")]), language: Type.Union([Type.Literal("vi"), Type.Literal("en")]),
    title: Type.String(), age_min: Type.Integer(), age_max: Type.Integer(), stages: Type.Array(Stage),
    /** Khoá dựng trước T3 (đề chứng chỉ chỉ có câu hỏi); khoá mới dùng `final`. */
    certificate_exam: Type.Optional(Test),
    description: Type.Optional(Type.String()), promises: Type.Optional(Type.Array(Type.Object({ text: Type.String(), lessons: Type.Array(Type.Integer()) }))),
    fixes: Type.Optional(Type.Array(Type.Object({ item: Type.Integer(), problem: Type.String(), how: Type.String(), lessons: Type.Array(Type.Integer()) }))),
    exams: Type.Optional(Exams), final: Type.Optional(Final),
    needs_review: Type.Array(Type.String()), publishable: Type.Boolean(),
});
export type CourseSpec = Static<typeof CourseSpec>;
export type Course = Static<typeof Course>;
export type Concept = Static<typeof Concept>;
export type Exercise = Static<typeof Exercise>;
export type Image = Static<typeof Image>;
export type Test = Static<typeof Test>;
export type Lesson = Static<typeof Lesson>;
export type Stage = Static<typeof Stage>;
export type Practice = Static<typeof Practice>;
export type Final = Static<typeof Final>;
export type Exams = Static<typeof Exams>;
export type Rubric = Static<typeof Rubric>;

/** Cỡ đề theo Khối 1; thiếu thì theo khoá mẫu Scratch 3.0 (15 câu bốc 10, thi thử bốc 15 và 20, chứng chỉ 24 câu + 1 trong 3 đề thực hành, đòi thi thử). */
export function examSizes(spec: CourseSpec): Exams {
    const e = spec.exams ?? {};
    const checkpoint = e.checkpoint_questions ?? 15;
    return {
        checkpoint_questions: checkpoint, checkpoint_draw: Math.min(e.checkpoint_draw ?? 10, checkpoint), mock1_draw: e.mock1_draw ?? 15, mock2_draw: e.mock2_draw ?? 20,
        cert_draw: e.cert_draw ?? 24, cert_practicals: e.cert_practicals ?? 3, requires_mock: e.requires_mock ?? true,
    };
}
/** Số khái niệm mới tối đa mỗi bài: Khối 1, thiếu thì 1 cho khoá ≤ 7 tuổi, 2 cho khoá lớn hơn (luật 3). */
export const conceptLimit = (spec: Pick<CourseSpec, "age_max" | "max_new_concepts">) => spec.max_new_concepts ?? (spec.age_max <= 7 ? 1 : 2);
