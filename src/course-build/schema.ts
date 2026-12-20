import { Type, type Static } from "@sinclair/typebox";

const Concept = Type.Object({ id: Type.String(), labels: Type.Object({ vi: Type.String(), en: Type.String() }) });
const Exercise = Type.Object({
    type: Type.Union([Type.Literal("MCQ"), Type.Literal("FILL_BLANK"), Type.Literal("ORDER")]),
    question: Type.String(), answer: Type.String(), distractors: Type.Array(Type.String()), uses: Type.Array(Type.String()),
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
});
const Stage = Type.Object({ title: Type.String(), lessons: Type.Array(Lesson), stage_test: Test });

export const CourseSpec = Type.Object({
    subject: Type.Literal("programming"), tool: Type.Union([Type.Literal("SCRATCH3"), Type.Literal("SCRATCHJR"), Type.Literal("APPINVENTOR")]), language: Type.Union([Type.Literal("vi"), Type.Literal("en")]),
    age_min: Type.Integer({ minimum: 2, maximum: 99 }), age_max: Type.Integer({ minimum: 2, maximum: 99 }),
    stages: Type.Integer({ minimum: 1, maximum: 20 }), lessons_min: Type.Integer({ minimum: 1, maximum: 100 }), lessons_max: Type.Integer({ minimum: 1, maximum: 100 }),
    brief: Type.String({ maxLength: 30000 }),
}, { additionalProperties: false });
export const Course = Type.Object({
    subject: Type.Literal("programming"), tool: Type.Union([Type.Literal("SCRATCH3"), Type.Literal("SCRATCHJR"), Type.Literal("APPINVENTOR")]), language: Type.Union([Type.Literal("vi"), Type.Literal("en")]),
    title: Type.String(), age_min: Type.Integer(), age_max: Type.Integer(), stages: Type.Array(Stage), certificate_exam: Test,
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
