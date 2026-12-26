/**
 * Bài lập trình Robot trên lưới (CODE_GRID, hợp đồng V2 trang 12). `runGrid` và `checkRows`/`checkProgram` chép từ
 * GridRunner.java / GridPrograms.java của moov-app (BE gửi 01/12/2026) và phải cho cùng kết quả: test chạy đủ 28 ca mẫu
 * dùng chung của BE (test/fixtures/grid-cases.json). BE đổi luật thì chép lại và cập nhật ca mẫu.
 *
 * Model chỉ vẽ màn chơi; lời giải mẫu do `solveGrid` tìm (BFS) rồi gộp đoạn lặp thành REPEAT, nên lời giải luôn chạy tới đích
 * và nhặt đủ xu (moov-app chạy lại lúc lưu, sai là bị từ chối).
 */

export type BlockType = "FORWARD" | "TURN_LEFT" | "TURN_RIGHT" | "JUMP" | "WAIT" | "PICK" | "REPEAT" | "IF_OBSTACLE";
export const ALL_BLOCKS: readonly BlockType[] = ["FORWARD", "TURN_LEFT", "TURN_RIGHT", "JUMP", "WAIT", "PICK", "REPEAT", "IF_OBSTACLE"];
export interface GridNode {
    id: string;
    type: string;
    times?: number;
    body?: GridNode[];
    then?: GridNode[];
    else?: GridNode[];
}
export interface GridFailure {
    step: number;
    blockId: string | null;
    x: number;
    y: number;
    reason: string;
}
export interface GridResult {
    reached: boolean;
    coins: number;
    coinsTotal: number;
    blocks: number;
    steps: number;
    stars: number;
    error: GridFailure | null;
}

export const STEP_LIMIT = 1_000;
export const MAX_DEPTH = 6;
export const MAX_WIDTH = 10;
export const MAX_HEIGHT = 8;
export const MAX_BLOCKS = 50;
export const MAX_REPEAT = 20;
const DX = [0, 1, 0, -1];
const DY = [-1, 0, 1, 0];
const BLOCKED = "BT~";

export const coinsIn = (rows: readonly string[]) => rows.join("").split("").filter((c) => c === "o").length;

export function countBlocks(program: readonly GridNode[]): number {
    return program.reduce((n, node) => n + 1 + countBlocks(node.body ?? []) + countBlocks(node.then ?? []) + countBlocks(node.else ?? []), 0);
}

function startOf(rows: readonly string[]) {
    for (let r = 0; r < rows.length; r++) {
        const c = [...(rows[r] ?? "")].findIndex((ch) => "^>v<".includes(ch));
        if (c >= 0) return { x: c, y: r, dir: "^>v<".indexOf(rows[r]![c]!) };
    }
    return { x: 0, y: 0, dir: 0 };
}

/** GridRunner.run: chạy chương trình trên lưới đã qua checkRows. */
export function runGrid(rows: readonly string[], starBlocks: number, program: readonly GridNode[]): GridResult {
    const cells = rows.map((row) => [...row].map((ch) => ("^>v<".includes(ch) ? "." : ch)));
    const height = cells.length;
    const width = cells[0]?.length ?? 0;
    let { x, y, dir } = startOf(rows);
    let coins = 0;
    let steps = 0;
    let lastBlock: string | null = null;
    class RunError {
        constructor(readonly failure: GridFailure) {}
    }
    const fail = (reason: string, blockId: string | null): never => {
        throw new RunError({ step: steps, blockId, x, y, reason });
    };
    const inside = (cx: number, cy: number) => cx >= 0 && cy >= 0 && cx < width && cy < height;
    const move = (node: GridNode, distance: number) => {
        const tx = x + DX[dir]! * distance;
        const ty = y + DY[dir]! * distance;
        if (distance === 2) {
            const mx = x + DX[dir]!;
            const my = y + DY[dir]!;
            if (inside(mx, my) && cells[my]![mx] === "T") fail("HIT_TREE", node.id);
            if (!inside(mx, my)) fail("OUT_OF_GRID", node.id);
        }
        if (!inside(tx, ty)) fail("OUT_OF_GRID", node.id);
        const cell = cells[ty]![tx];
        if (cell === "B") fail("HIT_CRATE", node.id);
        if (cell === "T") fail("HIT_TREE", node.id);
        if (cell === "~") fail("WATER", node.id);
        x = tx;
        y = ty;
    };
    const obstacleAhead = () => {
        const tx = x + DX[dir]!;
        const ty = y + DY[dir]!;
        return !inside(tx, ty) || BLOCKED.includes(cells[ty]![tx]!);
    };
    const exec = (nodes: readonly GridNode[] | undefined, depth: number) => {
        if (!nodes) return;
        if (depth > MAX_DEPTH) fail("STEP_LIMIT", null);
        for (const node of nodes) {
            if (++steps > STEP_LIMIT) fail("STEP_LIMIT", node.id);
            lastBlock = node.id;
            switch (node.type) {
                case "FORWARD": move(node, 1); break;
                case "JUMP": move(node, 2); break;
                case "TURN_LEFT": dir = (dir + 3) % 4; break;
                case "TURN_RIGHT": dir = (dir + 1) % 4; break;
                case "WAIT": break;
                case "PICK":
                    if (cells[y]![x] === "o") {
                        cells[y]![x] = ".";
                        coins++;
                    }
                    break;
                case "REPEAT":
                    for (let i = 0; i < (node.times ?? 0); i++) exec(node.body, depth + 1);
                    break;
                case "IF_OBSTACLE": exec(obstacleAhead() ? node.then : node.else, depth + 1); break;
                default: throw new Error(`unknown block ${node.type}`);
            }
        }
    };
    const total = coinsIn(rows);
    const blocks = countBlocks(program);
    let failure: GridFailure | null = null;
    try {
        exec(program, 0);
        if (cells[y]![x] !== "*") failure = { step: steps, blockId: lastBlock, x, y, reason: "GOAL_NOT_REACHED" };
    } catch (error) {
        if (!(error instanceof RunError)) throw error;
        failure = error.failure;
    }
    const reached = failure === null;
    const stars = !reached ? 0 : coins < total ? 1 : blocks <= starBlocks ? 3 : 2;
    return { reached, coins, coinsTotal: total, blocks, steps, stars, error: failure };
}

/** GridPrograms.checkRows: 1–8 hàng, 1–10 cột, đều nhau, ký tự hợp lệ, đúng một ô xuất phát và một đích. Lý do viết cho model đọc. */
export function checkRows(rows: unknown): string[] {
    if (!Array.isArray(rows) || rows.length < 1 || rows.length > MAX_HEIGHT || rows.some((r) => typeof r !== "string")) {
        throw new Error(`rows must be 1-${MAX_HEIGHT} strings`);
    }
    const width = (rows[0] as string).length;
    const long = rows.findIndex((r: string) => r.length > MAX_WIDTH);
    // Nói rõ hàng nào dài bao nhiêu: chỉ ghi "1-10 ô" thì model vẽ lại vẫn quá (eval 2026-12-01, bài vòng lặp).
    if (long >= 0) throw new Error(`row ${long + 1} "${rows[long]}" has ${rows[long].length} cells; every row must have at most ${MAX_WIDTH}, so remove ${rows[long].length - MAX_WIDTH} or more`);
    if (width < 1) throw new Error(`each row must have 1-${MAX_WIDTH} cells`);
    if (rows.some((r: string) => r.length !== width)) throw new Error("every row must have the same length");
    const all = rows.join("");
    const bad = [...all].find((c) => !".=~BTo*^>v<".includes(c));
    if (bad) throw new Error(`cell "${bad}" is not allowed; use only . = ~ B T o * ^ > v <`);
    if ([...all].filter((c) => "^>v<".includes(c)).length !== 1) throw new Error("the grid needs exactly one start cell (^ > v <)");
    if ([...all].filter((c) => c === "*").length !== 1) throw new Error("the grid needs exactly one goal cell (*)");
    return rows as string[];
}

/** Bù ô trống "." cho hàng ngắn tới hàng dài nhất: model hay vẽ thiếu một ô mà lượt sửa vẽ lại y nguyên (eval 25/12: 4/30 bài lưới hỏng vì lệch hàng → 0/30). Hàng quá MAX_WIDTH thì để nguyên cho checkRows nói rõ hàng nào. */
export function padRows(rows: unknown): unknown {
    if (!Array.isArray(rows) || !rows.every((r) => typeof r === "string")) return rows;
    const width = Math.max(0, ...rows.map((r: string) => r.length));
    return width > MAX_WIDTH ? rows : rows.map((r: string) => r.padEnd(width, "."));
}

/** GridPrograms.checkProgram: khối cho phép, id hợp lệ không trùng, REPEAT 1–20 lần có thân, IF_OBSTACLE có then, lồng ≤ 6, ≤ maxBlocks. */
export function checkProgram(program: readonly GridNode[], allowed: ReadonlySet<string>, maxBlocks: number): void {
    if (!program.length) throw new Error("the program has no blocks");
    const ids = new Set<string>();
    const walk = (nodes: readonly GridNode[], depth: number) => {
        if (depth > MAX_DEPTH) throw new Error("blocks are nested too deeply");
        for (const node of nodes) {
            if (!ALL_BLOCKS.includes(node.type as BlockType)) throw new Error(`unknown block ${node.type}`);
            if (!allowed.has(node.type)) throw new Error(`block ${node.type} is not in allowedBlocks`);
            if (!/^[A-Za-z0-9_-]{1,24}$/.test(node.id) || ids.has(node.id)) throw new Error("block ids must be unique");
            ids.add(node.id);
            const repeat = node.type === "REPEAT";
            const branch = node.type === "IF_OBSTACLE";
            if (repeat && (!Number.isInteger(node.times) || node.times! < 1 || node.times! > MAX_REPEAT || !node.body?.length)) {
                throw new Error(`REPEAT needs times 1-${MAX_REPEAT} and a body`);
            }
            if (!repeat && (node.times !== undefined || node.body !== undefined)) throw new Error(`${node.type} has no loop part`);
            if (branch && !node.then?.length) throw new Error("IF_OBSTACLE needs blocks in then");
            if (!branch && (node.then !== undefined || node.else !== undefined)) throw new Error(`${node.type} has no branches`);
            if (repeat) walk(node.body!, depth + 1);
            if (branch) {
                walk(node.then!, depth + 1);
                if (node.else) walk(node.else, depth + 1);
            }
        }
    };
    walk(program, 0);
    if (ids.size > Math.min(maxBlocks, MAX_BLOCKS)) throw new Error(`the program uses ${ids.size} blocks, more than ${Math.min(maxBlocks, MAX_BLOCKS)}`);
}

type Move = "FORWARD" | "TURN_LEFT" | "TURN_RIGHT" | "JUMP" | "PICK";

// Giá mỗi khối khi tìm lời giải: nhảy đắt hơn 2 lần đi tới, để chỉ nhảy khi phải vượt thùng hay nước (không nhảy trên cỏ).
const COST: Record<Move, number> = { FORWARD: 2, TURN_LEFT: 2, TURN_RIGHT: 2, PICK: 2, JUMP: 5 };

/**
 * Chuỗi khối cơ bản rẻ nhất (đi, quay, nhảy, nhặt) nhặt đủ xu rồi dừng ở đích, chỉ dùng khối cho phép; null nếu không có.
 * Dijkstra (hàng đợi theo giá) trên trạng thái (ô, hướng, các xu đã nhặt): lưới ≤ 8×10, ≤ 6 xu → ≤ 20.480 trạng thái.
 */
export function solveGrid(rows: readonly string[], allowed: ReadonlySet<string>): Move[] | null {
    return search(rows, allowed, false);
}

// Khi sửa lưới: đi xuyên một chướng ngại (= bỏ nó) và dùng khối chưa cho phép đều đắt, để chỉ làm khi không còn cách nào.
const BREAK_COST = 20;
const EXTRA_BLOCK_COST = 10;

function search(rows: readonly string[], allowed: ReadonlySet<string>, repair: boolean): Move[] | null {
    const height = rows.length;
    const width = rows[0]!.length;
    const coinAt = new Map<number, number>();
    rows.forEach((row, r) => [...row].forEach((ch, c) => ch === "o" && coinAt.set(r * width + c, coinAt.size)));
    const full = (1 << coinAt.size) - 1;
    const moves = (["FORWARD", "TURN_LEFT", "TURN_RIGHT", "JUMP", "PICK"] as const).filter((m) => repair || allowed.has(m));
    const cell = (cx: number, cy: number) => (cx >= 0 && cy >= 0 && cx < width && cy < height ? rows[cy]![cx]! : null);
    const start = startOf(rows);
    const key = (x: number, y: number, dir: number, mask: number) => ((y * width + x) * 4 + dir) * (full + 1) + mask;
    const prev = new Map<number, { from: number; move: Move } | null>([[key(start.x, start.y, start.dir, 0), null]]);
    const done = new Set<number>();
    // Hàng đợi theo giá (giá là số nguyên nhỏ): buckets[giá] = các trạng thái.
    const buckets: [number, number, number, number][][] = [[[start.x, start.y, start.dir, 0]]];
    const cost = new Map<number, number>([[key(start.x, start.y, start.dir, 0), 0]]);
    for (let c = 0; c < buckets.length; c++) for (const [x, y, dir, mask] of buckets[c] ?? []) {
        const here = key(x, y, dir, mask);
        if (done.has(here) || cost.get(here) !== c) continue;
        done.add(here);
        if (mask === full && cell(x, y) === "*") {
            const path: Move[] = [];
            for (let k = here, step = prev.get(k); step; k = step.from, step = prev.get(k)) path.unshift(step.move);
            return path;
        }
        for (const move of moves) {
            let [nx, ny, nd, nm] = [x, y, dir, mask];
            if (move === "TURN_LEFT") nd = (dir + 3) % 4;
            else if (move === "TURN_RIGHT") nd = (dir + 1) % 4;
            else if (move === "PICK") {
                const coin = coinAt.get(y * width + x);
                if (coin === undefined || mask & (1 << coin)) continue;
                nm = mask | (1 << coin);
            } else {
                const distance = move === "JUMP" ? 2 : 1;
                const middle = cell(x + DX[dir]!, y + DY[dir]!);
                if (distance === 2 && (middle === null || middle === "T")) continue;
                nx = x + DX[dir]! * distance;
                ny = y + DY[dir]! * distance;
                const target = cell(nx, ny);
                if (target === null || (BLOCKED.includes(target) && !(repair && move === "FORWARD"))) continue;
            }
            const next = key(nx, ny, nd, nm);
            const broke = repair && move === "FORWARD" && BLOCKED.includes(cell(nx, ny)!);
            const nc = c + COST[move] + (broke ? BREAK_COST : 0) + (repair && !allowed.has(move) ? EXTRA_BLOCK_COST : 0);
            if (done.has(next) || (cost.get(next) ?? Infinity) <= nc) continue;
            cost.set(next, nc);
            prev.set(next, { from: here, move });
            (buckets[nc] ??= []).push([nx, ny, nd, nm]);
        }
    }
    return null;
}

/**
 * Lưới model vẽ không giải được (2 chướng ngại liền nhau, xu bị vây, thiếu khối quay…) → sửa ít nhất có thể: bỏ các chướng
 * ngại thật sự chặn đường và thêm khối cơ bản còn thiếu. Vẫn ưu tiên nhảy qua (rẻ hơn bỏ chướng ngại), nên "~B" thành "~.".
 * Model vẽ lại kèm lý do không cứu được: eval 2026-12-01, 2 lượt liền vẫn vẽ lưới không có đường ~50% số lần.
 */
export function repairGrid(rows: readonly string[], allowed: ReadonlySet<string>): { rows: string[]; allowed: Set<string>; removed: number } {
    const moves = search(rows, allowed, true);
    if (!moves) throw new Error("the grid cannot be solved even after removing obstacles");
    const grid = rows.map((row) => [...row]);
    let { x, y, dir } = startOf(rows);
    let removed = 0;
    for (const move of moves) {
        if (move === "TURN_LEFT") dir = (dir + 3) % 4;
        else if (move === "TURN_RIGHT") dir = (dir + 1) % 4;
        else if (move === "FORWARD" || move === "JUMP") {
            const distance = move === "JUMP" ? 2 : 1;
            x += DX[dir]! * distance;
            y += DY[dir]! * distance;
            if (BLOCKED.includes(grid[y]![x]!)) {
                grid[y]![x] = ".";
                removed++;
            }
        }
    }
    return { rows: grid.map((r) => r.join("")), allowed: new Set([...allowed, ...moves]), removed };
}

/**
 * Đặt đúng `wanted` xu: thiếu thì thêm xu lên các ô cỏ robot đi qua theo lời giải (rải đều), thừa thì bỏ bớt xu cuối.
 * Model hay vẽ sai số xu giáo viên xin ("nhặt 3 xu" mà vẽ 2) và lượt làm lại thường bận sửa lỗi khác (eval 2026-12-01).
 */
export function setCoins(rows: readonly string[], moves: readonly Move[], wanted: number): string[] {
    const grid = rows.map((row) => [...row]);
    const coins = grid.flatMap((row, y) => row.flatMap((ch, x) => (ch === "o" ? [[x, y] as const] : [])));
    for (const [x, y] of coins.slice(wanted)) grid[y]![x] = ".";
    const need = wanted - coins.length;
    if (need > 0) {
        let { x, y, dir } = startOf(rows);
        const free: (readonly [number, number])[] = [];
        for (const move of moves) {
            if (move === "TURN_LEFT") dir = (dir + 3) % 4;
            else if (move === "TURN_RIGHT") dir = (dir + 1) % 4;
            else if (move === "FORWARD" || move === "JUMP") {
                x += DX[dir]! * (move === "JUMP" ? 2 : 1);
                y += DY[dir]! * (move === "JUMP" ? 2 : 1);
                if ((grid[y]![x] === "." || grid[y]![x] === "=") && !free.some(([fx, fy]) => fx === x && fy === y)) free.push([x, y]);
            }
        }
        // Rải đều trên đường đi: xu thứ k ở ô floor((k + 1) · n / (cần + 1)).
        const total = Math.min(need, free.length);
        for (let k = 0; k < total; k++) {
            const [cx, cy] = free[Math.floor(((k + 1) * free.length) / (total + 1))]!;
            grid[cy]![cx] = "o";
        }
    }
    return grid.map((r) => r.join(""));
}

/** Gộp đoạn lặp liền nhau thành REPEAT khi bớt được khối ([F,F,F] → lặp 3 {F}; [F,P,F,P] → lặp 2 {F,P}); id b1, b2… */
export function toProgram(moves: readonly Move[], canRepeat: boolean): GridNode[] {
    const parts: (Move | { times: number; body: Move[] })[] = [];
    const same = (a: readonly Move[], b: readonly Move[]) => a.length === b.length && a.every((m, i) => m === b[i]);
    for (let i = 0; i < moves.length; ) {
        let best: { len: number; times: number; saved: number } | null = null;
        for (let len = 1; canRepeat && len <= 4 && i + len <= moves.length; len++) {
            const pattern = moves.slice(i, i + len);
            let times = 1;
            while (times < MAX_REPEAT && same(moves.slice(i + times * len, i + (times + 1) * len), pattern)) times++;
            const saved = times * len - (1 + len);
            if (times >= 2 && saved > 0 && (!best || saved > best.saved)) best = { len, times, saved };
        }
        if (best) {
            parts.push({ times: best.times, body: moves.slice(i, i + best.len) });
            i += best.len * best.times;
        } else {
            parts.push(moves[i]!);
            i++;
        }
    }
    let n = 0;
    const node = (type: Move): GridNode => ({ id: `b${++n}`, type });
    return parts.map((p) => (typeof p === "string" ? node(p) : { id: `b${++n}`, type: "REPEAT", times: p.times, body: p.body.map(node) }));
}

/**
 * Lời giải dạng "lặp n lần: nếu có vật cản thì nhảy (hay quay), không thì đi tới" cho bài dạy câu lệnh nếu; null khi lưới không đi được theo kiểu đó.
 * BFS không bao giờ ra khối nếu, nên bài "câu lệnh nếu" có lời giải mẫu không hề dùng nó (prod 27/12).
 */
export function solveWithIf(rows: readonly string[]): GridNode[] | null {
    const coins = coinsIn(rows);
    const pick: GridNode[] = coins ? [{ id: "b5", type: "PICK" }] : [];
    const loop = (times: number, body: GridNode[]): GridNode[] => [{ id: "b1", type: "REPEAT", times, body: [...body, ...pick] }];
    const solved = (program: GridNode[]) => { const run = runGrid(rows, 0, program); return run.reached && run.coins === coins; };
    // Đi thẳng là tới: khối nếu thừa.
    for (let times = 1; times < MAX_WIDTH; times++) if (solved(loop(times, [{ id: "b4", type: "FORWARD" }]))) return null;
    for (const then of ["JUMP", "TURN_RIGHT", "TURN_LEFT"] as const) {
        for (let times = 2; times <= MAX_REPEAT; times++) {
            const program = loop(times, [{ id: "b2", type: "IF_OBSTACLE", then: [{ id: "b3", type: then }], else: [{ id: "b4", type: "FORWARD" }] }]);
            if (solved(program)) return program;
        }
    }
    return null;
}

/** Lật lưới trên xuống dưới: đường rẽ phải thành rẽ trái. */
export const flipRows = (rows: readonly string[]) => [...rows].reverse().map((r) => r.replace(/[\^v]/g, (c) => (c === "^" ? "v" : "^")));
/** Bài dạy câu lệnh nếu: quay sẵn robot về hướng mà "lặp: nếu có vật cản thì nhảy, không thì đi tới" tới được đích; không có hướng nào thì giữ nguyên. */
export function faceForIf(rows: readonly string[]): string[] {
    for (const c of ["", ">", "v", "<", "^"]) {
        const turned = rows.map((r) => (c ? r.replace(/[\^>v<]/, c) : r));
        const found = solveWithIf(turned);
        // Xoay robot vào tường trống để "nếu" có việc thì đề sai ("nhìn về lá cờ") và khối nếu vẫn thừa: chỉ xoay khi nhánh nếu là nhảy qua vật cản.
        if (found && (!c || found[0]!.body![0]!.then![0]!.type === "JUMP")) return turned;
    }
    return [...rows];
}

// Tên khối đúng chữ trên màn hình học sinh (moov-app `student.learn.codeGrid.block`).
const WORDS = {
    vi: { FORWARD: "đi tới", TURN_LEFT: "quay trái", TURN_RIGHT: "quay phải", JUMP: "nhảy qua", PICK: "nhặt xu", WAIT: "đợi", REPEAT: "lặp lại", IF_OBSTACLE: "nếu có vật cản phía trước", branch: (yes: string, no: string) => `nếu có vật cản phía trước thì ${yes}, nếu không ${no}`, repeat: (n: number, body: string) => `lặp ${n} lần (${body})`, head: (n: number) => `Lời giải mẫu (${n} khối): ` },
    en: { FORWARD: "move forward", TURN_LEFT: "turn left", TURN_RIGHT: "turn right", JUMP: "jump over", PICK: "pick up coin", WAIT: "wait", REPEAT: "repeat", IF_OBSTACLE: "if there is an obstacle ahead", branch: (yes: string, no: string) => `if there is an obstacle ahead then ${yes}, otherwise ${no}`, repeat: (n: number, body: string) => `repeat ${n} times (${body})`, head: (n: number) => `Sample solution (${n} blocks): ` },
};
/** Lời giải bằng chữ theo ngôn ngữ của giáo viên (vi, còn lại tiếng Anh): đúng từng khối, không phải model đoán. */
export function describeProgram(program: readonly GridNode[], language: string): string {
    const w = language === "vi" ? WORDS.vi : WORDS.en;
    const say = (nodes: readonly GridNode[]): string =>
        nodes.map((n) => (n.type === "REPEAT" ? w.repeat(n.times ?? 0, say(n.body ?? [])) : n.type === "IF_OBSTACLE" ? w.branch(say(n.then ?? []), say(n.else ?? [])) : w[n.type as keyof typeof w] as string)).join(", ");
    return `${w.head(countBlocks(program))}${say(program)}.`;
}
/** Mã khối trong lời đề ("IF_OBSTACLE", "**REPEAT** (Lặp lại)", "Lặp lại (REPEAT)") → tên khối học sinh thấy trên màn hình, không lặp hai lần. */
export function nameGridBlocks(text: string, language: string): string {
    const w = language === "vi" ? WORDS.vi : WORDS.en;
    const ids = "FORWARD|TURN_LEFT|TURN_RIGHT|JUMP|WAIT|PICK|REPEAT|IF_OBSTACLE";
    const has = (a: string, id: BlockType) => a.toLowerCase().includes(w[id].slice(0, 6));
    return text
        .replace(new RegExp(`(.{0,40}?)(\\s{0,3})\\(["'\`*]*(${ids})["'\`*]*\\)`, "g"), (_all, before: string, gap: string, id: BlockType) => `${before}${has(before, id) ? "" : `${gap}(${w[id]})`}`)
        // Tiếng Anh dùng mã khối làm động từ ("PICK up every coin", "move FORWARD twice"): chỉ hạ chữ thường, thay bằng tên khối thì lặp chữ.
        .replace(new RegExp(language === "vi" ? "(?!)" : "(?<=\\b(?:[Mm]ov(?:e|es|ing)|[Gg]o(?:es|ing)?) [\"'`*]*)FORWARD\\b|\\b(?:JUMP|PICK|WAIT|REPEAT)(?=[\"'`*]* (?!blocks?\\b|commands?\\b|and\\b|or\\b|to\\b)[a-z0-9])", "g"), (verb) => verb.toLowerCase())
        // Phần giải nghĩa trong ngoặc bắt đầu bằng chính tên khối thì gộp lại: "REPEAT (lặp lại 3 lần)" → "lặp lại 3 lần".
        .replace(new RegExp(`\\b(${ids})\\b(["'\`*]*)(\\s{0,3}\\([^()]{1,60}\\))?`, "g"), (_all, id: BlockType, marks: string, gloss: string | undefined) => {
            const inside = gloss?.trim().slice(1, -1).trim() ?? "";
            return `${w[id]}${marks}${inside.toLowerCase().startsWith(w[id]) ? inside.slice(w[id].length) : (gloss ?? "")}`;
        });
}
