import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startFakeBe, type FakeBe } from "./fake-be.js";

/**
 * Lượt chat THẬT (runTurn + fake BE + Postgres) với LLM giả lập theo KỊCH BẢN từng test.
 *
 * WHY không dùng mock.ts: mock cố định không tạo được các hình dạng output gây lỗi ở prod — model
 * viết META ngay vòng gọi tool, trả template META mặc định, bị abort trước token đầu… (review
 * 2026-09-25, docs/AI_REVIEW_2026-09-25.md P0-1/3/4/5/6).
 */

type Params = {
    purpose: string;
    signal?: AbortSignal;
    onToken?: (t: string) => void;
    messages: { role: string; content?: unknown }[];
    toolChoice?: string;
};
type Script = (p: Params) => Promise<unknown>;
let script: Script;
vi.mock("../src/llm/gateway.js", async (orig) => {
    const real = (await orig()) as Record<string, unknown>;
    return { ...real, streamChat: (p: Params) => script(p) };
});

const USAGE = { promptTokens: 3800, cachedTokens: 3000, completionTokens: 100 };
const result = (content: string, toolCalls: { id: string; name: string; arguments: string }[] = []) => ({
    content, toolCalls, usage: USAGE, costUsd: 0.00003, latencyMs: 10, ttftMs: 5, model: "scripted", finishReason: "stop",
});
function streamOut(p: Params, text: string) {
    for (const tk of text.match(/.{1,5}/gs) ?? []) p.onToken?.(tk);
}
const abortError = () => Object.assign(new Error("Request was aborted."), { name: "AbortError" });
/** Chờ tới khi signal abort rồi throw như SDK thật. */
const waitAbort = (p: Params) =>
    new Promise<never>((_res, rej) => {
        if (p.signal?.aborted) return rej(abortError());
        p.signal?.addEventListener("abort", () => rej(abortError()));
    });

let be: FakeBe;
let runTurn: typeof import("../src/chat/consultant.js").runTurn;
let repo: typeof import("../src/repo/chats.js");

beforeAll(async () => {
    be = await startFakeBe();
    process.env.BE_BASE_URL = be.url;
    ({ runTurn } = await import("../src/chat/consultant.js"));
    repo = await import("../src/repo/chats.js");
});
beforeEach(() => {
    be.profilePatch.aiMonthlyCredits = 1000;
});
afterAll(async () => {
    await be?.close();
    const { sql } = await import("../src/db/client.js");
    await sql.end();
});

type Frame = { type: string; data: Record<string, unknown> };
async function turn(chatId: string, message: string, opts: { abortWhen?: (frames: Frame[]) => boolean; authToken?: string; customerId?: number } = {}) {
    const frames: Frame[] = [];
    const ac = new AbortController();
    await runTurn(
        { partnerId: 12, customerId: opts.customerId ?? 555000111, chatId, language: "vi", message, mode: "live", authToken: opts.authToken },
        ac.signal,
        (f) => {
            frames.push(f as Frame);
            if (opts.abortWhen?.(frames)) ac.abort();
        },
    );
    return { frames, text: frames.filter((f) => f.type === "chunk").map((f) => f.data.token).join("") };
}

async function ledger(chatId: string) {
    const { db } = await import("../src/db/client.js");
    const { aiCreditEvents } = await import("../src/db/schema.js");
    const { eq } = await import("drizzle-orm");
    return db.select({ credits: aiCreditEvents.credits }).from(aiCreditEvents).where(eq(aiCreditEvents.chatId, chatId));
}
const monthStart = () => `${new Date().toISOString().slice(0, 7)}-01`;

describe("P0-3 — câu trả lời lưu DB được mask đúng", () => {
    it("hotline trung tâm KHÔNG thành ref mồ côi trùng với SĐT khách (REST history)", async () => {
        be.profilePatch.phone = "0901 234 567";
        let n = 0;
        script = async (p) => {
            if (p.purpose !== "consultant") return result("{}");
            n++;
            const t = n === 1
                ? 'Anh/chị gọi hotline 0901 234 567 nhé. Anh/chị cần gì thêm không ạ?\n<<<META>>>\n{"answered":true}'
                : 'Em đã ghi nhận số <PHONE_1>. Anh/chị cho em xin tên được không ạ?\n<<<META>>>\n{"answered":true,"lead_state":{"phone_ref":"<PHONE_1>"}}';
            streamOut(p, t);
            return result(t);
        };
        try {
            await turn("p03-hotline", "Cho em xin số hotline?");
            await turn("p03-hotline", "SĐT em là 0987 654 321");
        } finally {
            delete be.profilePatch.phone;
        }
        // Model lượt sau thấy hotline dạng rõ, KHÔNG phải ref.
        const hist = await repo.loadHistory("p03-hotline", 10);
        expect(hist[1]!.content).toContain("0901 234 567");
        expect(hist[3]!.content).toContain("<PHONE_1>");
        // Widget F5 → hotline vẫn là hotline, SĐT khách vẫn là SĐT khách.
        const { buildApp } = await import("../src/app.js");
        const app = await buildApp();
        const res = await app.inject({ method: "GET", url: "/api/conversation/partner/12/user/555000111/chats/p03-hotline/messages" });
        await app.close();
        const rows = res.json() as { role: string; content: string }[];
        expect(rows[1]!.content).toContain("hotline 0901 234 567");
        expect(rows[1]!.content).not.toContain("0987 654 321");
        expect(rows[3]!.content).toContain("0987 654 321");
    });

    it("tên con/PH (parent mode) lưu dạng ref, không gửi tên thật cho LLM ở lượt sau", async () => {
        const seen: string[] = [];
        script = async (p) => {
            if (p.purpose !== "consultant") return result("{}");
            seen.push(JSON.stringify(p.messages));
            const t = 'Dạ <CHILD_1> đang học lớp Ball Movers ạ. Chị <NAME_1> cần em hỗ trợ gì thêm không ạ?\n<<<META>>>\n{"answered":true}';
            streamOut(p, t);
            return result(t);
        };
        const r = await turn("p03-names", "Bin học lớp nào vậy em?", { authToken: "parent-token" });
        expect(r.text).toContain("Nguyễn Văn Bin"); // khách vẫn thấy tên thật
        const hist = await repo.loadHistory("p03-names", 10);
        expect(hist[1]!.content).toContain("<CHILD_1>");
        expect(hist[1]!.content).not.toContain("Nguyễn Văn Bin");
        expect(hist[1]!.content).not.toContain("Nguyễn Thị Lan");
        await turn("p03-names", "Cảm ơn em", { authToken: "parent-token" });
        expect(seen.at(-1)).not.toContain("Nguyễn Văn Bin");
        expect(seen.at(-1)).not.toContain("Nguyễn Thị Lan");
    });
});

describe("P0-5 — template META mặc định không phá lead_state", () => {
    it("3 lượt: danh sách con + intent HOT giữ nguyên, BE chỉ nhận 1 lần tạo lead", async () => {
        const metaTurn1 = '{"lead_state":{"child_age":5,"children":[{"age":5,"interest":"robotics"},{"age":8}],"interest":"robotics","area":"Q7","parent_name":null,"phone_ref":"<PHONE_1>","email_ref":null,"preferred_time":null,"intent":"HOT"},"lead_summary":"Need: robotics\\nChildren: 5, 8\\nNext: call","answered":true,"source":"faq"}';
        const template = '{"lead_state":{"child_age":null,"children":[],"interest":null,"area":null,"parent_name":null,"phone_ref":null,"email_ref":null,"preferred_time":null,"intent":"COLD"},"suggest":[],"answered":true,"source":"none"}';
        let n = 0;
        script = async (p) => {
            if (p.purpose !== "consultant") return result("{}");
            n++;
            const t = `Dạ em ghi nhận ạ. Anh/chị cần gì thêm không ạ?\n<<<META>>>\n${n === 1 ? metaTurn1 : template}`;
            streamOut(p, t);
            return result(t);
        };
        const before = be.leads.length;
        await turn("p05-lead", "Số em 0987 000 222, 2 bé 5 và 8 tuổi muốn học robotics ở Q7");
        await turn("p05-lead", "Cảm ơn em");
        await turn("p05-lead", "Trung tâm mở cửa mấy giờ?");
        const chat = await repo.getChat("p05-lead");
        const ls = chat!.leadState as Record<string, unknown>;
        expect(ls.children).toEqual([{ age: 5, interest: "robotics" }, { age: 8 }]);
        expect(ls.intent).toBe("HOT");
        expect(ls.area).toBe("Q7");
        const posts = be.leads.slice(before);
        expect(posts).toHaveLength(1);
        expect(posts[0]!.children).toEqual([{ age: 5, interest: "robotics" }, { age: 8 }]);
    });
});

describe("P0-6 — lead_id do model điền không bao giờ tới BE", () => {
    it("execTool: bỏ qua lead_id của model, chỉ dùng lead đã gắn với chat", async () => {
        const { execTool } = await import("../src/chat/tools.js");
        const piiMap = new Map([["<PHONE_1>", "0987000111"]]);
        const ctx = { partnerId: 12, rootId: 12, chatId: "p06-direct", lang: "vi", mode: "live" as const, piiMap, today: "2026-09-25" };
        const args = JSON.stringify({ phone_ref: "<PHONE_1>", lead_id: 4242, summary: "x", intent: "HOT" });
        await execTool("create_lead", args, { ...ctx, existingLeadId: null });
        expect(be.leads.at(-1)!.leadId).toBeNull();
        await execTool("create_lead", args, { ...ctx, existingLeadId: 77 });
        expect(be.leads.at(-1)!.leadId).toBe(77);
    });

    it("cùng 1 lượt: create_lead lần 2 (khách xưng tên) cập nhật đúng lead vừa tạo, không theo lead_id bị inject", async () => {
        script = async (p) => {
            if (p.purpose !== "consultant") return result("{}");
            const toolMsgs = p.messages.filter((m) => m.role === "tool").length;
            if (toolMsgs === 0) return result("", [{ id: "c1", name: "create_lead", arguments: JSON.stringify({ phone_ref: "<PHONE_1>", lead_id: 4242, summary: "s", intent: "HOT" }) }]);
            if (toolMsgs === 1) return result("", [{ id: "c2", name: "create_lead", arguments: JSON.stringify({ phone_ref: "<PHONE_1>", lead_id: 4242, parent_name: "Hoa", summary: "s", intent: "HOT" }) }]);
            const t = 'Cảm ơn chị Hoa, nhân viên sẽ gọi lại ạ. Chị cần gì thêm không ạ?\n<<<META>>>\n{"answered":true}';
            streamOut(p, t);
            return result(t);
        };
        const before = be.leads.length;
        await turn("p06-turn", "Chị tên Hoa, số 0987 111 999 nhé");
        const posts = be.leads.slice(before);
        expect(posts).toHaveLength(2);
        expect(posts[0]!.leadId).toBeNull();
        // fake-be cấp id = 500 + số lead đã nhận → id BE trả cho lần tạo đầu tiên của lượt này.
        const firstId = 500 + before + 1;
        expect(posts[1]!.leadId).toBe(firstId);
        expect(posts.some((b) => b.leadId === 4242)).toBe(false);
    });
});

describe("P0-8 — SĐT Malaysia nội địa", () => {
    it("được che trước khi tới LLM và vẫn tạo lead", async () => {
        const seen: string[] = [];
        script = async (p) => {
            if (p.purpose !== "consultant") return result("{}");
            seen.push(JSON.stringify(p.messages));
            const t = 'Terima kasih, saya sudah catat <PHONE_1>. Boleh saya tahu nama anda?\n<<<META>>>\n{"answered":true,"lead_state":{"phone_ref":"<PHONE_1>"}}';
            streamOut(p, t);
            return result(t);
        };
        const before = be.leads.length;
        const r = await turn("p08-my-phone", "Nombor saya 012-345 6789, anak saya 6 tahun");
        expect(seen.join("")).not.toContain("345 6789");
        expect(seen.join("")).toContain("<PHONE_1>");
        expect(r.text).toContain("012-345 6789"); // khách vẫn thấy số của mình
        const posts = be.leads.slice(before);
        expect(posts).toHaveLength(1);
        expect(posts[0]!.parentPhone).toBe("012-345 6789");
    });
});

describe("P0-2 — guard 'bé lạ' ở parent mode", () => {
    const answer = async (p: Params) => {
        if (p.purpose !== "consultant") return result("{}");
        const t = 'Dạ hôm nay <CHILD_1> học Ball Movers lúc 16:30 ạ. Chị cần gì thêm không ạ?\n<<<META>>>\n{"answered":true}';
        streamOut(p, t);
        return result(t);
    };

    it.each([
        ["Hôm nay bé có học không?", "vi"],
        ["Lịch học của con tuần này thế nào?", "vi"],
        ["Will there be class tomorrow?", "en"],
    ])("'%s' → tới LLM, trả lời bằng dữ liệu thật", async (message) => {
        let llmCalled = false;
        script = async (p) => {
            llmCalled = true;
            return answer(p);
        };
        const r = await turn(`p02-ok-${message.length}`, message, { authToken: "parent-token" });
        expect(llmCalled).toBe(true);
        expect(r.text).not.toMatch(/không tìm thấy bé|couldn't find/);
        expect(r.text).toContain("Nguyễn Văn Bin");
    });

    it("tên bé không có trong hồ sơ → câu cố định, không lộ lịch của Bin", async () => {
        script = answer;
        const r = await turn("p02-unknown", "Bé Na hôm nay có học không?", { authToken: "parent-token" });
        expect(r.text).toContain("không tìm thấy bé Na");
        expect(r.text).not.toContain("16:30");
        expect(r.text).not.toContain("Nguyễn Văn Bin");
    });
});

describe("P1-6 — hỏi lịch ở parent mode", () => {
    /** Model "ngoan": làm đúng theo server_hint — hint ép get_schedule thì gọi get_schedule. */
    const obedient = async (p: Params) => {
        if (p.purpose !== "consultant") return result("{}");
        const last = String(p.messages.filter((m) => m.role === "user").at(-1)?.content ?? "");
        const called = p.messages.some((m) => m.role === "tool");
        if (!called && /MUST call get_schedule/.test(last)) return result("", [{ id: "s1", name: "get_schedule", arguments: "{}" }]);
        const t = 'Dạ hôm nay <CHILD_1> học Ball Movers lúc 16:30 ạ. Chị cần gì thêm không ạ?\n<<<META>>>\n{"answered":true}';
        streamOut(p, t);
        return result(t);
    };

    it("hint không ép get_schedule; trả lời 1 vòng, tính 1 credit", async () => {
        const hints: string[] = [];
        script = async (p) => {
            hints.push(String(p.messages.filter((m) => m.role === "user").at(-1)?.content ?? ""));
            return obedient(p);
        };
        const r = await turn("p16-parent-sched", "Hôm nay Bin có lịch học không?", { authToken: "parent-token" });
        expect(hints[0]).toContain('Answer ONLY from the sessions listed in <data type="parent">');
        expect(hints[0]).not.toContain("MUST call get_schedule");
        expect(r.text).toContain("16:30");
        const led = await ledger("p16-parent-sched");
        expect(led.map((l) => l.credits)).toEqual([1]);
    });

    it("khách vãng lai hỏi lịch vẫn bị ép gọi get_schedule như trước", async () => {
        const hints: string[] = [];
        script = async (p) => {
            hints.push(String(p.messages.filter((m) => m.role === "user").at(-1)?.content ?? ""));
            return obedient(p);
        };
        await turn("p16-guest-sched", "Lớp Kids A học thứ mấy?");
        expect(hints[0]).toContain("MUST call get_schedule");
    });
});

describe("P1-5 — từ khoá chuyển nhân viên", () => {
    const reply = async (p: Params) => {
        if (p.purpose !== "consultant") return result("{}");
        const t = 'Dạ học phí Kids A là 2.400.000 VND ạ. Chị cần gì thêm không ạ?\n<<<META>>>\n{"answered":true}';
        streamOut(p, t);
        return result(t);
    };
    it("câu phủ định không báo nhân viên; xin gặp thật thì có", async () => {
        script = reply;
        const n0 = be.handoffs.length;
        const neg = await turn("p15-neg", "Không cần gặp nhân viên đâu, em trả lời giúp chị học phí nhé");
        expect(neg.frames.some((f) => f.type === "resource" && f.data.type === "handoff")).toBe(false);
        expect(be.handoffs.length).toBe(n0);
        const pos = await turn("p15-pos", "Tôi không hiểu, cho tôi gặp nhân viên");
        expect(pos.frames.some((f) => f.type === "resource" && f.data.type === "handoff")).toBe(true);
        expect(be.handoffs.length).toBe(n0 + 1);
    });
});

describe("P1-10 — content gốc của provider đi tiếp sang vòng tool sau", () => {
    it("providerContent vòng 1 có mặt nguyên vẹn trong messages vòng 2", async () => {
        const native = [
            { type: "thinking", thinking: "", signature: "sig-xyz" },
            { type: "tool_use", id: "tu_9", name: "get_events", input: {} },
        ];
        const seen: Params["messages"][] = [];
        script = async (p) => {
            if (p.purpose !== "consultant") return result("{}");
            seen.push(p.messages);
            if (!p.messages.some((m) => m.role === "tool")) {
                return { ...result("", [{ id: "tu_9", name: "get_events", arguments: "{}" }]), providerContent: native };
            }
            const t = 'Sự kiện gần nhất là Open Day ạ. Anh/chị muốn đăng ký không ạ?\n<<<META>>>\n{"answered":true}';
            streamOut(p, t);
            return result(t);
        };
        await turn("p110-native", "Sắp tới có sự kiện gì?");
        const assistant = seen[1]!.find((m) => m.role === "assistant" && "provider_content" in m) as Record<string, unknown> | undefined;
        expect(assistant?.provider_content).toEqual(native);
    });
});

describe("P0-4 — META ở vòng gọi tool", () => {
    it("câu trả lời thật ở vòng 2 tới được khách và được lưu", async () => {
        script = async (p) => {
            if (p.purpose !== "consultant") return result("{}");
            const round2 = p.messages.some((m) => m.role === "tool");
            const t = round2
                ? 'Sự kiện gần nhất là Open Day. Anh/chị muốn đăng ký không ạ?\n<<<META>>>\n{"answered":true,"suggest":["Học phí?"]}'
                : 'Dạ để em kiểm tra ạ.\n<<<META>>>\n{"answered":true,"suggest":["x"]}';
            streamOut(p, t);
            return round2 ? result(t) : result(t, [{ id: "c1", name: "get_events", arguments: "{}" }]);
        };
        const r = await turn("p04-meta-round1", "Sắp tới có sự kiện gì?");
        expect(r.text).toContain("Sự kiện gần nhất là Open Day");
        expect(r.text).not.toContain("<<<META");
        const hist = await repo.loadHistory("p04-meta-round1", 10);
        expect(hist[1]!.content).toContain("Open Day");
    });
});

describe("P0-1 — lượt bị Stop/superseded (SDK thật throw khi abort)", () => {
    it("abort trước token đầu → không lưu lượt, không tính credit, không giữ chỗ", async () => {
        let started!: () => void;
        const llmStarted = new Promise<void>((r) => (started = r));
        script = (p) => {
            started();
            return waitAbort(p);
        };
        const ac = new AbortController();
        const run = runTurn(
            { partnerId: 12, customerId: 555000111, chatId: "p01-abort-early", language: "vi", message: "Học phí Kids A?", mode: "live" },
            ac.signal,
            () => {},
        );
        await llmStarted;
        ac.abort();
        await run;
        expect(await ledger("p01-abort-early")).toEqual([]);
        expect(await repo.loadHistory("p01-abort-early", 10)).toEqual([]);
        expect(await repo.heldCredits(12, monthStart())).toBe(0);
    });

    it("abort sau khi đã stream một phần → lưu phần đã stream + tính credit nền (không phải 4)", async () => {
        script = async (p) => {
            streamOut(p, "Dạ học phí lớp Kids A là 2.400.000 VND cho 12 buổi, ngoài ra ");
            return waitAbort(p);
        };
        const r = await turn("p01-abort-mid", "Học phí Kids A?", { abortWhen: (fs) => fs.filter((f) => f.type === "chunk").length >= 3 });
        expect(r.text.length).toBeGreaterThan(0);
        const led = await ledger("p01-abort-mid");
        expect(led).toHaveLength(1);
        expect(led[0]!.credits).toBe(1);
        const hist = await repo.loadHistory("p01-abort-mid", 10);
        expect(hist.map((h) => h.role)).toEqual(["user", "assistant"]);
        expect(hist[1]!.content).toContain("2.400.000");
        expect(await repo.heldCredits(12, monthStart())).toBe(0);
    });

    it("SDK openai (Qwen): Stop GIỮA stream không throw, không có usage → tính 1 credit, không phải 4", async () => {
        // Đúng hành vi SDK openai đã kiểm 2026-09-25: abort sau khi có header → vòng for-await dừng
        // bình thường, trả phần text đã nhận, KHÔNG có chunk usage. Code cũ coi usage 0 = cache miss.
        const partial = "Dạ học phí lớp Kids A là 2.400.000 VND cho 12 buổi, ngoài ra ";
        script = async (p) => {
            streamOut(p, partial);
            await new Promise<void>((r) => (p.signal?.aborted ? r() : p.signal?.addEventListener("abort", () => r())));
            return { ...result(partial), usage: { promptTokens: 0, cachedTokens: 0, completionTokens: 0 }, finishReason: null };
        };
        await turn("p01-abort-openai-sdk", "Học phí Kids A?", { abortWhen: (fs) => fs.filter((f) => f.type === "chunk").length >= 3 });
        expect((await ledger("p01-abort-openai-sdk")).map((l) => l.credits)).toEqual([1]);
        const hist = await repo.loadHistory("p01-abort-openai-sdk", 10);
        expect(hist[1]!.content).toContain("2.400.000");
        expect(await repo.heldCredits(12, monthStart())).toBe(0);
    });

    it("đã xong 1 vòng tool rồi mới Stop giữa câu trả lời → tính theo hình dạng đã biết (2 vòng = 2 credit)", async () => {
        script = async (p) => {
            if (!p.messages.some((m) => m.role === "tool")) return result("", [{ id: "c1", name: "get_events", arguments: "{}" }]);
            streamOut(p, "Dạ sự kiện gần nhất của trung tâm là Mid-Autumn Moon Festival, diễn ra ");
            return waitAbort(p);
        };
        await turn("p01-abort-after-tool", "Sắp tới có sự kiện gì?", { abortWhen: (fs) => fs.filter((f) => f.type === "chunk").length >= 3 });
        const led = await ledger("p01-abort-after-tool");
        expect(led).toHaveLength(1);
        expect(led[0]!.credits).toBe(2);
    });

    it("đã xong vòng tool nhưng khách CHƯA nhận chữ nào → không tính (giống lượt LLM lỗi)", async () => {
        script = async (p) => {
            if (!p.messages.some((m) => m.role === "tool")) return result("", [{ id: "c1", name: "get_events", arguments: "{}" }]);
            return waitAbort(p);
        };
        const ac = new AbortController();
        const run = runTurn(
            { partnerId: 12, customerId: 555000111, chatId: "p01-abort-tool-nothing", language: "vi", message: "Sắp tới có sự kiện gì?", mode: "live" },
            ac.signal,
            () => {},
        );
        setTimeout(() => ac.abort(), 300);
        await run;
        expect(await ledger("p01-abort-tool-nothing")).toEqual([]);
        expect(await repo.heldCredits(12, monthStart())).toBe(0);
    });

    it("lỗi bất ngờ SAU khi giữ credit (DB từ chối ghi chat) → nhả chỗ ngay, không chờ TTL (P2-7)", async () => {
        script = async (p) => {
            streamOut(p, "không được tới đây");
            return result("không được tới đây");
        };
        const before = await repo.heldCredits(12, monthStart());
        // customer_id vượt bigint → getOrCreateChat throw lỗi DB (không phải ChatConflict) sau reserveSpend.
        await expect(runTurn(
            { partnerId: 12, customerId: 2 ** 70, chatId: "p27-throw-after-reserve", language: "vi", message: "Học phí bao nhiêu?", mode: "live" },
            new AbortController().signal,
            () => {},
        )).rejects.toThrow();
        expect(await repo.heldCredits(12, monthStart())).toBe(before);
        expect(await ledger("p27-throw-after-reserve")).toEqual([]);
    });
});
