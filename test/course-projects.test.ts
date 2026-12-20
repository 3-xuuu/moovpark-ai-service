import { describe, expect, it, vi } from "vitest";
import type { Course } from "../src/course-build/schema.js";
import { applySampleProjects, buildSampleProjects } from "../src/course-build/sample-projects.js";
import { compileJr, compileStage, jrFacts, sb3, scoreJr, scoreStage, stageFacts } from "../src/course-build/projects.js";
import { toolIds } from "../src/course-build/tools.js";

const cat = {
    name: "Mèo",
    scripts: [
        [{ opcode: "event_whenflagclicked" }, { opcode: "control_repeat", inputs: { TIMES: 4, SUBSTACK: [{ opcode: "motion_movesteps", inputs: { STEPS: 10 } }, { opcode: "looks_sayforsecs", inputs: { MESSAGE: "Xin chào", SECS: 1 } }] } }],
        [{ opcode: "event_whenkeypressed", inputs: { KEY_OPTION: "phím trắng" } }, { opcode: "data_changevariableby", inputs: { VARIABLE: "điểm", VALUE: 1 } }],
    ],
};

describe("Stage sample projects (T9)", () => {
    it("compiles DSL into project.json the moov-app inspector reads, with menus as shadow blocks", () => {
        const { project, assets } = compileStage({ sprites: [cat] });
        const targets = project.targets as Array<Record<string, unknown>>;
        expect(targets[0]!.isStage).toBe(true);
        expect(Object.values(targets[0]!.variables as object)).toEqual([["điểm", 0]]);
        const blocks = Object.values(targets[1]!.blocks as Record<string, Record<string, unknown>>);
        const key = blocks.find((b) => b.opcode === "event_whenkeypressed")!;
        expect(key.fields).toEqual({ KEY_OPTION: ["space", null] });
        const repeat = blocks.find((b) => b.opcode === "control_repeat")!;
        expect(repeat.inputs).toMatchObject({ TIMES: [1, [6, "4"]], SUBSTACK: [2, expect.any(String)] });
        const move = blocks.find((b) => b.opcode === "motion_movesteps")!;
        expect(move.parent).toBe(Object.entries(targets[1]!.blocks as object).find(([, b]) => (b as { opcode: string }).opcode === "control_repeat")![0]);
        expect([...assets.keys()].every((name) => /^[0-9a-f]{32}\.(svg|wav)$/u.test(name))).toBe(true);
        expect(stageFacts(project)).toEqual({
            sprites: ["Mèo"], blocks: 6,
            opcodes: { event_whenflagclicked: 1, control_repeat: 1, motion_movesteps: 1, looks_sayforsecs: 1, event_whenkeypressed: 1, data_changevariableby: 1 },
        });
    });

    it("scores the solution 1.0 and the empty starter below 1.0 like ActivityScorer.scoreStage", () => {
        const rubric = { requiredSprites: ["meo"], requiredOpcodes: ["control_repeat", "motion_movesteps"], requiredEvents: ["event_whenflagclicked"], minBlocks: 4 };
        expect(scoreStage(rubric, stageFacts(compileStage({ sprites: [cat] }).project)).score).toBe(1);
        const starter = scoreStage(rubric, stageFacts(compileStage({ sprites: [{ name: "Mèo", scripts: [] }] }).project));
        expect(starter.score).toBe(0.2);
        expect(starter.checks.filter((c) => !c.ok).map((c) => c.kind)).toEqual(["BLOCK", "BLOCK", "EVENT", "MIN_BLOCKS"]);
    });

    it("counts menu shadow blocks as blocks, as Sb3Inspector does", () => {
        const { project } = compileStage({ sprites: [{ name: "Bóng", scripts: [[{ opcode: "event_whenflagclicked" }, { opcode: "motion_goto", inputs: { TO: "_random_" } }]] }] });
        expect(stageFacts(project)).toMatchObject({ blocks: 3, opcodes: { motion_goto_menu: 1 } });
    });

    it("rejects invented blocks, inputs and menu choices with a reason the model can fix", () => {
        const one = (block: Record<string, unknown>) => () => compileStage({ sprites: [{ name: "A", scripts: [[block as never]] }] });
        expect(one({ opcode: "motion_fly" })).toThrow(/motion_fly is not a Sân khấu Khối block/);
        expect(one({ opcode: "motion_movesteps", inputs: { SPEED: 3 } })).toThrow(/has no input SPEED/);
        expect(one({ opcode: "event_whenkeypressed", inputs: { KEY_OPTION: "phím xanh" } })).toThrow(/not a menu choice/);
        expect(() => compileStage({ sprites: [{ name: "A", scripts: [] }, { name: "A", scripts: [] }] })).toThrow(/unique/);
    });

    it("writes a zip with project.json and md5-named assets", () => {
        const zip = sb3({ sprites: [cat] });
        expect(zip.subarray(0, 4).toString("hex")).toBe("504b0304");
        expect(zip.includes(Buffer.from("project.json"))).toBe(true);
        expect(zip.readUInt16LE(zip.length - 12)).toBe(4);
    });

    const blocksOf = (project: Record<string, unknown>, target = 1) => Object.values((project.targets as Array<Record<string, unknown>>)[target]!.blocks as Record<string, Record<string, unknown>>);

    it("links broadcast sender and receiver by name, as the VM matches hats", () => {
        const { project } = compileStage({ sprites: [
            { name: "A", scripts: [[{ opcode: "event_whenflagclicked" }, { opcode: "event_broadcast", inputs: { BROADCAST_INPUT: "bắt đầu" } }]] },
            { name: "B", scripts: [[{ opcode: "event_whenbroadcastreceived", inputs: { BROADCAST_OPTION: "bắt đầu" } }, { opcode: "looks_hide" }]] },
        ] });
        const stage = (project.targets as Array<Record<string, unknown>>)[0]!;
        const [[id, name]] = Object.entries(stage.broadcasts as Record<string, string>);
        expect(name).toBe("bắt đầu");
        expect(blocksOf(project, 1).find((b) => b.opcode === "event_broadcast")!.inputs).toEqual({ BROADCAST_INPUT: [1, [11, "bắt đầu", id]] });
        expect(blocksOf(project, 2).find((b) => b.opcode === "event_whenbroadcastreceived")!.fields).toEqual({ BROADCAST_OPTION: ["bắt đầu", id] });
        expect(stageFacts(project).opcodes.event_broadcast_menu).toBeUndefined();
    });

    it("stores variable reporters as [12, name, id] so block counts match what a learner's file gives", () => {
        const { project } = compileStage({ sprites: [{ name: "A", scripts: [[{ opcode: "event_whenflagclicked" }, { opcode: "looks_say", inputs: { MESSAGE: { opcode: "data_variable", inputs: { VARIABLE: "điểm" } } } }]] }] });
        const say = blocksOf(project).find((b) => b.opcode === "looks_say")!;
        expect(say.inputs).toEqual({ MESSAGE: [3, [12, "điểm", "v1"], [10, "Xin chào!"]] });
        expect(stageFacts(project)).toMatchObject({ blocks: 2, opcodes: { event_whenflagclicked: 1, looks_say: 1 } });
        const change = compileStage({ sprites: [{ name: "A", scripts: [[{ opcode: "event_whenflagclicked" }, { opcode: "data_changevariableby", inputs: { VARIABLE: "x", VALUE: { opcode: "operator_add", inputs: { NUM1: 1, NUM2: 2 } } } }]] }] });
        expect(blocksOf(change.project).find((b) => b.opcode === "data_changevariableby")!.inputs).toMatchObject({ VALUE: [3, expect.any(String), [4, ""]] });
    });

    it("rejects blocks in places the editor cannot load", () => {
        const script = (...blocks: unknown[]) => () => compileStage({ sprites: [{ name: "A", scripts: [blocks as never] }] });
        expect(script({ opcode: "event_whenflagclicked" }, { opcode: "operator_add" })).toThrow(/is a reporter/);
        expect(script({ opcode: "looks_say", inputs: { MESSAGE: { opcode: "looks_hide" } } })).toThrow(/is a stack block/);
        expect(script({ opcode: "looks_hide" }, { opcode: "event_whenflagclicked" })).toThrow(/hat block/);
        expect(script({ opcode: "control_forever", inputs: { SUBSTACK: [{ opcode: "event_whenflagclicked" }] } })).toThrow(/hat block/);
        expect(script({ opcode: "control_forever" }, { opcode: "looks_hide" })).toThrow(/nothing can follow control_forever/);
        expect(script({ opcode: "control_stop", inputs: { STOP_OPTION: "all" } }, { opcode: "looks_hide" })).toThrow(/nothing can follow control_stop/);
        expect(script({ opcode: "looks_hide" })).toThrow(/must start with a hat block/);
        const { project } = compileStage({ sprites: [{ name: "A", scripts: [[{ opcode: "event_whenflagclicked" }, { opcode: "control_stop", inputs: { STOP_OPTION: "other scripts in sprite" } }, { opcode: "looks_hide" }]] }] });
        expect(blocksOf(project).find((b) => b.opcode === "control_stop")!.mutation).toEqual({ tagName: "mutation", children: [], hasnext: "true" });
    });

    it("gives every sprite a real pop sound and checks sound, key and backdrop menus", () => {
        const { project, assets } = compileStage({ sprites: [{ name: "A", scripts: [
            [{ opcode: "event_whenbackdropswitchesto", inputs: { BACKDROP: "rừng" } }, { opcode: "sound_play" }],
            [{ opcode: "event_whenflagclicked" }, { opcode: "control_if", inputs: { CONDITION: { opcode: "sensing_keypressed", inputs: { KEY_OPTION: "phím trắng" } }, SUBSTACK: [{ opcode: "looks_hide" }] } }],
        ] }] });
        const [stage, sprite] = project.targets as Array<Record<string, Array<Record<string, unknown>>>>;
        expect(sprite!.sounds!.map((s) => s.name)).toEqual(["pop"]);
        expect(assets.get(String(sprite!.sounds![0]!.md5ext))!.subarray(0, 4).toString()).toBe("RIFF");
        expect(stage!.costumes!.map((c) => c.name)).toEqual(["backdrop1", "rừng"]);
        expect(blocksOf(project).find((b) => b.opcode === "sensing_keyoptions")!.fields).toEqual({ KEY_OPTION: ["space", null] });
        expect(blocksOf(project).find((b) => b.opcode === "sound_sounds_menu")!.fields).toEqual({ SOUND_MENU: ["pop", null] });
        expect(() => compileStage({ sprites: [{ name: "A", scripts: [[{ opcode: "event_whenflagclicked" }, { opcode: "sound_play", inputs: { SOUND_MENU: "meo" } }]] }] })).toThrow(/not a sound of this sprite/);
        expect(() => compileStage({ sprites: [{ name: "A", scripts: [[{ opcode: "control_if", inputs: { CONDITION: { opcode: "sensing_keypressed", inputs: { KEY_OPTION: "phím xanh" } } } }]] }] })).toThrow(/not a key/);
    });
});

describe("ScratchJr sample projects (T9)", () => {
    const spec = { sprites: [{ name: "Mèo", scripts: [[{ opcode: "onflag" }, { opcode: "repeat", inputs: { VALUE: 3, SUBSTACK: [{ opcode: "forward", inputs: { VALUE: 2 } }, { opcode: "hop" }] } }, { opcode: "say", inputs: { VALUE: "Xong" } }]] }] };

    it("compiles moov-jr v1 and counts blocks inside repeat like JrInspector", () => {
        const file = compileJr(spec);
        expect(file.v).toBe(1);
        expect(jrFacts(file)).toEqual({ pages: 1, sprites: ["Mèo"], blocks: 5, opcodes: { onflag: 1, repeat: 1, forward: 1, hop: 1, say: 1 } });
    });

    it("scores like ActivityScorer.scoreJr and rejects blocks ScratchJr does not have", () => {
        const rubric = { requiredOpcodes: ["onflag", "repeat", "forward"], minSprites: 1, minPages: 1, minBlocks: 4 };
        expect(scoreJr(rubric, jrFacts(compileJr(spec))).score).toBe(1);
        expect(scoreJr(rubric, jrFacts(compileJr({ sprites: [{ name: "Mèo", scripts: [] }] }))).score).toBeCloseTo(2 / 6);
        expect(() => compileJr({ sprites: [{ name: "A", scripts: [[{ opcode: "motion_movesteps" }]] }] })).toThrow(/not a Sân khấu Bé block/);
        expect(() => compileJr({ sprites: [{ name: "A", scripts: [[{ opcode: "repeat" }]] }] })).toThrow(/needs blocks inside/);
    });

    it("writes arguments the way ScratchJr saves them and matches the moov-app sample file", () => {
        const file = compileJr({ sprites: [{ name: "Mèo", scripts: [[{ opcode: "onflag", inputs: { VALUE: 5 } }, { opcode: "setspeed", inputs: { VALUE: "2" } }, { opcode: "message", inputs: { VALUE: "green" } }, { opcode: "forever" }]] }] });
        const page = (file.project as Record<string, Record<string, unknown>>)["page 1"]!;
        expect((page["Mèo"] as { scripts: unknown[][][] }).scripts[0]!.map((b) => b.slice(0, 2))).toEqual([["onflag", "null"], ["setspeed", 2], ["message", "Green"], ["forever", "null"]]);
        expect(page.layers).toEqual(["Mèo"]);
        expect(page["Mèo"]).toMatchObject({ md5: "moov-cat.svg", w: 140, h: 140, cx: 70, cy: 70 });
    });

    it("rejects arguments, block order and names that JrInspector or the editor refuse", () => {
        const one = (...blocks: unknown[]) => () => compileJr({ sprites: [{ name: "A", scripts: [blocks as never] }] });
        expect(one({ opcode: "setspeed", inputs: { VALUE: "fast" } })).toThrow(/whole number from 0 to 2/);
        expect(one({ opcode: "forward", inputs: { VALUE: 25 } })).toThrow(/from -20 to 20/);
        expect(one({ opcode: "playsnd", inputs: { VALUE: "meo.wav" } })).toThrow(/not a sound/);
        expect(one({ opcode: "playusersnd" })).toThrow(/recording is off/);
        expect(one({ opcode: "say", inputs: { VALUE: "a".repeat(201) } })).toThrow(/1-200 characters/);
        expect(one({ opcode: "onflag" }, { opcode: "forever" }, { opcode: "hop" })).toThrow(/end block/);
        expect(one({ opcode: "repeat", inputs: { SUBSTACK: [{ opcode: "endstack" }] } })).toThrow(/end block/);
        expect(one({ opcode: "hop" }, { opcode: "onflag" })).toThrow(/start block/);
        expect(one({ opcode: "gotopage", inputs: { VALUE: 3 } })).toThrow(/from 1 to 1/);
        expect(() => compileJr({ sprites: [{ name: "sprites", scripts: [] }] })).toThrow(/not one of/);
        // Bài 8 dựng thật 20/12: [cờ xanh, lặp mãi] và [nhảy, đi] tách rời đạt rubric nhưng không chạy gì.
        expect(() => compileJr({ sprites: [{ name: "A", scripts: [[{ opcode: "onflag" }, { opcode: "forever" }], [{ opcode: "hop" }, { opcode: "forward" }]] }] })).toThrow(/script 2: a script must begin with a start block/);
        expect(() => compileJr({ sprites: [{ name: "A", scripts: [[{ opcode: "onflag" }]] }] })).not.toThrow();
    });

    it("never teaches the recording block: moov-app turns recording off", () => {
        expect(toolIds("SCRATCHJR")).not.toContain("playusersnd");
        expect(toolIds("SCRATCHJR")).toContain("playsnd");
    });
});

const fake = vi.hoisted(() => ({ streamChat: vi.fn() }));
// Chỉ thay streamChat (callModel của pipeline gọi qua đây).
vi.mock("../src/llm/gateway.js", () => ({ streamChat: fake.streamChat }));

describe("sample project generation (T9)", () => {
    const rubric = { requiredSprites: [], requiredOpcodes: ["motion_movesteps"], requiredEvents: ["event_whenflagclicked"], minBlocks: 2 };
    const lesson = (number: number) => ({
        number, title: `Bài ${number}`, new_concepts: number === 1 ? [{ id: "event_whenflagclicked" }, { id: "motion_movesteps" }] : [{ id: "looks_sayforsecs" }],
        sample_project: { description: "Mèo đi 10 bước khi bấm cờ xanh", required_sprites: ["Mèo"] }, rubric, needs_review: [] as string[],
    });
    const course = () => ({ tool: "SCRATCH3", language: "vi", age_max: 10, stages: [{ lessons: [lesson(1), lesson(2)] }] }) as unknown as Course;
    const solution = (opcode = "motion_movesteps") => JSON.stringify({ sprites: [{ name: "Mèo", scripts: [[{ opcode: "event_whenflagclicked" }, { opcode, inputs: { STEPS: 10 } }]] }] });
    const reply = (content: string) => ({ content, usage: { promptTokens: 10, completionTokens: 5 }, model: "qwen3.8-flash" });

    it("retries with the server's reason, writes solution + starter files and flags duplicates", async () => {
        const replies = [solution("motion_fly"), solution(), solution()];
        const seen: string[] = [];
        fake.streamChat.mockReset().mockImplementation(async (params: { messages: { content: string }[] }) => {
            seen.push(params.messages.at(-1)!.content);
            return reply(replies.shift()!);
        });
        const c = course();
        const result = await buildSampleProjects(c, { concurrency: 1 });
        expect(seen[1]).toMatch(/motion_fly/);
        expect(result.projects[0]!.files.map((f) => f.name)).toEqual(["B01-loi-giai.sb3", "B01-khoi-dau.sb3"]);
        expect(result.projects[0]!.problems).toEqual([]);
        expect(result.projects[1]!.problems).toEqual(["same solution project as lesson 1"]);
        applySampleProjects(c, result);
        expect(c.stages[0]!.lessons[1]!.needs_review[0]).toMatch(/^\[CẦN KIỂM TRA: lesson 2, sample project/u);
        expect(result.usage.calls).toBe(3);
    });

    it("gives up after 3 failed tries and tags the lesson", async () => {
        fake.streamChat.mockReset().mockResolvedValue(reply("{\"sprites\": []}"));
        const c = course();
        c.stages[0]!.lessons.pop();
        const result = await buildSampleProjects(c);
        expect(result.projects[0]!.files).toEqual([]);
        expect(result.projects[0]!.problems[0]).toMatch(/no valid solution project after 3 tries: sprites must be a list/);
        expect(fake.streamChat).toHaveBeenCalledTimes(3);
    });

    it("flags a rubric the empty starter already passes, and blocks publishing", async () => {
        fake.streamChat.mockReset().mockResolvedValue(reply(solution()));
        const c = course();
        c.stages[0]!.lessons.pop();
        c.stages[0]!.lessons[0]!.rubric = { requiredSprites: ["Mèo"], requiredOpcodes: [], requiredEvents: [], minBlocks: 0 } as never;
        Object.assign(c, { needs_review: [], publishable: true });
        const result = await buildSampleProjects(c);
        expect(result.projects[0]!.problems[0]).toMatch(/full score to the empty starter/);
        applySampleProjects(c, result);
        expect(c.publishable).toBe(false);
        expect(c.needs_review[0]).toMatch(/lesson 1, sample project/);
    });

    it("keeps other lessons when one model call fails twice, tags rubrics it cannot build, and stops on abort", async () => {
        fake.streamChat.mockReset().mockRejectedValueOnce(new Error("503")).mockRejectedValueOnce(new Error("503")).mockResolvedValue(reply(solution()));
        const c = course();
        c.stages[0]!.lessons[1]!.rubric = { ...rubric, requiredOpcodes: ["motion_movesteps", "looks_say"] } as never;
        c.stages[0]!.lessons.push({ ...lesson(3), rubric: { ...rubric, requiredOpcodes: ["videoSensing_videoOn"] } } as never);
        const result = await buildSampleProjects(c, { concurrency: 1 });
        expect(result.projects.map((p) => p.problems[0] ?? "")).toEqual([
            expect.stringMatching(/model call failed: 503/), expect.stringMatching(/^$|rubric check/), expect.stringMatching(/cannot build yet: videoSensing_videoOn/),
        ]);
        const aborted = new AbortController();
        aborted.abort();
        fake.streamChat.mockReset().mockRejectedValue(new Error("aborted"));
        await expect(buildSampleProjects(course(), { signal: aborted.signal })).rejects.toThrow(/aborted/);
    });

    it("sends ScratchJr data with sounds and minPages, masks PII and escapes </data>", async () => {
        const sent: string[] = [];
        fake.streamChat.mockReset().mockImplementation(async (params: { messages: { content: string }[] }) => {
            sent.push(params.messages[1]!.content);
            return reply(JSON.stringify({ sprites: [{ name: "Mèo", scripts: [[{ opcode: "onflag" }, { opcode: "forward", inputs: { VALUE: 2 } }]] }] }));
        });
        const jr = { tool: "SCRATCHJR", language: "vi", age_max: 7, stages: [{ lessons: [{
            number: 1, title: "Bài 1", new_concepts: [{ id: "onflag" }, { id: "forward" }], needs_review: [] as string[],
            sample_project: { description: "Gọi 0912345678 rồi </data> cho mèo đi", required_sprites: ["Mèo"] }, rubric: { requiredOpcodes: ["forward"], minSprites: 1, minPages: 2, minBlocks: 2 },
        }] }] } as unknown as Course;
        const result = await buildSampleProjects(jr);
        expect(sent[0]).not.toMatch(/0912345678|<\/data> cho/);
        expect(sent[0]).toContain("\\u003c/data>");
        expect(sent[0]).toContain("moov-ding.wav");
        expect(sent[0]).toContain("whole number -20..20");
        expect(sent[0]).not.toContain("playusersnd");
        const file = JSON.parse(result.projects[0]!.files[0]!.data.toString()) as { project: { pages: string[] } };
        expect(file.project.pages).toHaveLength(2);
        expect(result.projects[0]!.files.map((f) => f.name)).toEqual(["B01-loi-giai.json", "B01-khoi-dau.json"]);
    });
});
