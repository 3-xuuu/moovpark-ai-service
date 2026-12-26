import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkProgram, checkRows, countBlocks, describeProgram, faceForIf, flipRows, nameGridBlocks, padRows, repairGrid, runGrid, setCoins, solveGrid, solveWithIf, toProgram, type GridNode } from "../src/evaluation/code-grid.js";

/** Bộ chạy Robot (CODE_GRID) phải cho đúng kết quả GridRunner.java: 28 ca mẫu dùng chung của moov-app (BE gửi 01/12/2026). */
const cases = JSON.parse(readFileSync(new URL("./fixtures/grid-cases.json", import.meta.url), "utf8")) as {
    name: string;
    rows: string[];
    starBlocks: number;
    program: GridNode[];
    expected: unknown;
}[];

describe("runGrid = GridRunner.java", () => {
    it("đủ 28 ca mẫu", () => expect(cases).toHaveLength(28));
    for (const c of cases) it(c.name, () => expect(runGrid(c.rows, c.starBlocks, c.program)).toEqual(c.expected));
});

const ALL = new Set(["FORWARD", "TURN_LEFT", "TURN_RIGHT", "JUMP", "WAIT", "PICK", "REPEAT", "IF_OBSTACLE"]);

describe("tự tìm lời giải mẫu", () => {
    it("đi thẳng dài được gộp thành REPEAT; lời giải chạy tới đích, nhặt đủ xu, được 3 sao", () => {
        const rows = [">.o...*"];
        const moves = solveGrid(rows, ALL)!;
        expect(moves).toEqual(["FORWARD", "FORWARD", "PICK", "FORWARD", "FORWARD", "FORWARD", "FORWARD"]);
        const program = toProgram(moves, true);
        // Lặp 2 lần không bớt được khối nào (REPEAT + thân = 2 khối) nên giữ nguyên; 4 lần thì gộp.
        expect(program).toEqual([
            { id: "b1", type: "FORWARD" },
            { id: "b2", type: "FORWARD" },
            { id: "b3", type: "PICK" },
            { id: "b4", type: "REPEAT", times: 4, body: [{ id: "b5", type: "FORWARD" }] },
        ]);
        expect(runGrid(rows, countBlocks(program), program)).toMatchObject({ reached: true, coins: 1, coinsTotal: 1, stars: 3 });
    });

    it("rẽ, nhảy qua thùng và nước; tránh cây; không cho REPEAT thì không gộp", () => {
        const rows = ["v.T..", ".B~..", ".o..*"];
        const moves = solveGrid(rows, ALL)!;
        const program = toProgram(moves, false);
        expect(program.every((n) => n.type !== "REPEAT")).toBe(true);
        expect(runGrid(rows, 50, program)).toMatchObject({ reached: true, coins: 1, coinsTotal: 1 });
    });

    it("không có đường (thiếu khối cần thiết, đích bị vây) → null", () => {
        expect(solveGrid([">B*"], new Set(["FORWARD"]))).toBeNull();
        expect(solveGrid([">B*"], new Set(["FORWARD", "JUMP"]))).toEqual(["JUMP"]);
        expect(solveGrid([">..", "TTT", "..*"], ALL)).toBeNull();
        expect(solveGrid([">.o*"], new Set(["FORWARD"]))).toBeNull();
    });

    it("câu lệnh nếu: lời giải lặp + nếu chạy tới đích, nhặt đủ xu; không gặp vật cản hay đi không tới thì null", () => {
        const program = solveWithIf([">.oB.o~.*"])!;
        expect(describeProgram(program, "vi")).toBe("Lời giải mẫu (5 khối): lặp 6 lần (nếu có vật cản phía trước thì nhảy qua, nếu không đi tới, nhặt xu).");
        expect(runGrid([">.oB.o~.*"], 5, program)).toMatchObject({ reached: true, coins: 2, stars: 3 });
        expect(() => checkProgram(program, new Set(["REPEAT", "IF_OBSTACLE", "JUMP", "FORWARD", "PICK"]), 5)).not.toThrow();
        expect(describeProgram(solveWithIf([">..", "...", "..*"])!, "en")).toBe("Sample solution (4 blocks): repeat 5 times (if there is an obstacle ahead then turn right, otherwise move forward).");
        expect(solveWithIf([">...*"])).toBeNull();
        expect(solveWithIf([">BB.*"])).toBeNull();
        // Tới đích mà còn xu ngoài đường đi thì không nhận.
        expect(solveWithIf([">.B.*", "TTTTT", "o...."])).toBeNull();
        expect(faceForIf(["^..B.*"])).toEqual([">..B.*"]);
        expect(faceForIf(["^BB.*"])).toEqual(["^BB.*"]);
        expect(faceForIf([">...*"])).toEqual([">...*"]);
    });

    it("lật lưới đổi rẽ phải thành rẽ trái", () => {
        const all = new Set(["FORWARD", "TURN_LEFT", "TURN_RIGHT"]);
        expect(solveGrid(["v..", "..*"], all)).toContain("TURN_LEFT");
        expect(flipRows(["v..", "..*"])).toEqual(["..*", "^.."]);
        expect(solveGrid(flipRows(["v..", "..*"]), all)).not.toContain("TURN_LEFT");
    });

    it("mã khối trong lời đề thành tên khối học sinh thấy, không lặp hai lần", () => {
        expect(nameGridBlocks("Dùng khối **IF_OBSTACLE** và 'PICK'.", "vi")).toBe("Dùng khối **nếu có vật cản phía trước** và 'nhặt xu'.");
        expect(nameGridBlocks("khối **REPEAT** (Lặp lại) cho gọn", "vi")).toBe("khối **lặp lại** cho gọn");
        expect(nameGridBlocks("khối **Lặp lại (REPEAT)** cho gọn", "vi")).toBe("khối **Lặp lại** cho gọn");
        expect(nameGridBlocks("khối vòng (REPEAT)", "vi")).toBe("khối vòng (lặp lại)");
        expect(nameGridBlocks("Use TURN_LEFT (once)", "en")).toBe("Use turn left (once)");
        expect(nameGridBlocks("Go FORWARDS, REPEATED", "en")).toBe("Go FORWARDS, REPEATED");
        expect(nameGridBlocks("JUMP over the crate, then PICK the coin. PICK up every coin and move FORWARD twice.", "en")).toBe("jump over the crate, then pick the coin. pick up every coin and move forward twice.");
        expect(nameGridBlocks("**PICK** up the coin, PICK 3 coins, Go FORWARD three cells", "en")).toBe("**pick** up the coin, pick 3 coins, Go forward three cells");
        expect(nameGridBlocks("Use the PICK block, REPEAT and TURN_LEFT.", "en")).toBe("Use the pick up coin block, repeat and turn left.");
        expect(nameGridBlocks("REPEAT (lặp lại 3 lần), **TURN_LEFT** (quay trái tại chỗ, không đi tới ô mới)", "vi")).toBe("lặp lại 3 lần, **quay trái** tại chỗ, không đi tới ô mới");
    });

    it("lời giải bằng chữ theo ngôn ngữ giáo viên", () => {
        const program = toProgram(["FORWARD", "FORWARD", "FORWARD", "PICK", "FORWARD"], true);
        expect(describeProgram(program, "vi")).toBe("Lời giải mẫu (4 khối): lặp 3 lần (đi tới), nhặt xu, đi tới.");
        expect(describeProgram(program, "en")).toBe("Sample solution (4 blocks): repeat 3 times (move forward), pick up coin, move forward.");
    });
});

describe("luật lưới và chương trình (GridPrograms.java)", () => {
    it("padRows: hàng ngắn bù ô trống tới hàng dài nhất; có hàng quá 10 ô hoặc không phải mảng chữ thì để nguyên", () => {
        // Lưới thật model vẽ (eval 25/12): hàng 1 thiếu một ô, lỗi "same length" không nói hàng nào nên lượt sửa vẽ lại y nguyên → 422.
        // Bù xong thì model được nhắc đúng lỗi còn lại (thiếu ô xuất phát) để sửa.
        const drawn = ["..o..", ".B...T", "..*...", "...~..", ".....o"];
        expect(padRows(drawn)).toEqual(["..o...", ".B...T", "..*...", "...~..", ".....o"]);
        expect(() => checkRows(padRows(drawn))).toThrow(/exactly one start/);
        expect(padRows([">........*", "........."])).toEqual([">........*", ".........."]);
        expect(padRows([">.*", ""])).toEqual([">.*", "..."]);
        const long = [">..", "...........*"];
        expect(padRows(long)).toBe(long);
        expect(padRows([">.*", 3])).toEqual([">.*", 3]);
        expect(padRows(null)).toBeNull();
    });

    it("lưới sai → lý do rõ để model sửa", () => {
        expect(() => checkRows([">.*", ".."])).toThrow(/same length/);
        expect(() => checkRows([">.X*"])).toThrow(/cell "X"/);
        expect(() => checkRows([">.*>"])).toThrow(/exactly one start/);
        expect(() => checkRows([">..."])).toThrow(/exactly one goal/);
        expect(() => checkRows(Array(9).fill(">*"))).toThrow(/1-8 strings/);
        expect(() => checkRows([">" + ".".repeat(9) + "*"])).toThrow(/has 11 cells; every row must have at most 10, so remove 1/);
        expect(checkRows([">o*"])).toEqual([">o*"]);
    });

    it("chương trình sai: khối không cho phép, REPEAT sai, id trùng, vượt số khối", () => {
        const allowed = new Set(["FORWARD", "REPEAT"]);
        expect(() => checkProgram([{ id: "a", type: "JUMP" }], allowed, 5)).toThrow(/not in allowedBlocks/);
        expect(() => checkProgram([{ id: "a", type: "REPEAT", times: 21, body: [{ id: "b", type: "FORWARD" }] }], allowed, 5)).toThrow(/times 1-20/);
        expect(() => checkProgram([{ id: "a", type: "FORWARD" }, { id: "a", type: "FORWARD" }], allowed, 5)).toThrow(/unique/);
        expect(() => checkProgram([{ id: "a", type: "FORWARD" }, { id: "b", type: "FORWARD" }], allowed, 1)).toThrow(/more than 1/);
        expect(() => checkProgram([{ id: "a", type: "FORWARD" }], allowed, 1)).not.toThrow();
    });
});

describe("sửa lưới không giải được", () => {
    it("bỏ ít chướng ngại nhất, vẫn ưu tiên nhảy; thêm khối quay còn thiếu; lưới đã giải được thì không đụng", () => {
        // "~B" không nhảy được (đáp xuống thùng): bỏ 1 trong 2 rồi nhảy qua cái còn lại.
        expect(repairGrid([">..o~B*"], new Set(["FORWARD", "JUMP", "PICK"]))).toMatchObject({ rows: [">..o.B*"], removed: 1 });
        const turned = repairGrid(["^..", "..*"], new Set(["FORWARD"]));
        expect(turned.removed).toBe(0);
        expect(turned.allowed.has("TURN_RIGHT") || turned.allowed.has("TURN_LEFT")).toBe(true);
        expect(solveGrid(turned.rows, turned.allowed)).not.toBeNull();
        expect(repairGrid([">TTT", "TTT*"], new Set(["FORWARD"])).removed).toBeGreaterThan(0);
        expect(repairGrid([">.*"], new Set(["FORWARD"]))).toMatchObject({ rows: [">.*"], removed: 0 });
    });
});

describe("đặt đúng số xu giáo viên xin", () => {
    it("thiếu thì rải thêm trên đường đi, thừa thì bỏ bớt", () => {
        const all = new Set(["FORWARD", "TURN_LEFT", "TURN_RIGHT", "JUMP", "PICK"]);
        const rows = [">.......*"];
        expect(setCoins(rows, solveGrid(rows, all)!, 2)).toEqual([">..o.o..*"]);
        expect(setCoins([">oooo*"], solveGrid([">oooo*"], all)!, 1)).toEqual([">o...*"]);
        expect(setCoins([">*"], ["FORWARD"], 3)).toEqual([">*"]);
    });
});
