import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startFakeBe, type FakeBe } from "./fake-be.js";

/**
 * Tool học thử (docs/VONG_DOI_HOC_VIEN_PLAN.md L3): get_trial_slots / book_trial.
 * - execTool trực tiếp với fake BE: dữ liệu trả cho model, lỗi BE, sandbox.
 * - runTurn với LLM theo kịch bản: tool chỉ được đưa cho khách (không phải PH đăng nhập) và khi trung tâm không tắt học thử.
 */

type Params = {
    purpose: string;
    signal?: AbortSignal;
    onToken?: (t: string) => void;
    messages: { role: string; content?: unknown }[];
    toolChoice?: string;
    tools?: { type: string; function?: { name: string } }[];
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

let be: FakeBe;
let execTool: typeof import("../src/chat/tools.js").execTool;
let runTurn: typeof import("../src/chat/consultant.js").runTurn;
let repo: typeof import("../src/repo/chats.js");
let sqlClient: typeof import("../src/db/client.js").sql;

beforeAll(async () => {
    be = await startFakeBe();
    process.env.BE_BASE_URL = be.url;
    ({ execTool } = await import("../src/chat/tools.js"));
    ({ runTurn } = await import("../src/chat/consultant.js"));
    repo = await import("../src/repo/chats.js");
    ({ sql: sqlClient } = await import("../src/db/client.js"));
});
beforeEach(() => {
    be.profilePatch.aiMonthlyCredits = 1000;
    be.trials.length = 0;
    be.leads.length = 0;
});
afterAll(async () => {
    await be?.close();
    await sqlClient.end();
});

const ctx = (over: Record<string, unknown> = {}) => ({
    partnerId: 12, rootId: 12, chatId: "trial-chat", lang: "vi", mode: "live" as const,
    piiMap: new Map<string, string>([["<PHONE_1>", "0912345678"], ["<NAME_1>", "Lan"]]),
    today: "2026-10-13", ...over,
});
const payload = (content: string) => JSON.parse(/<data type="[^"]+">([\s\S]*)<\/data>/.exec(content)![1]!) as Record<string, unknown>;

describe("get_trial_slots", () => {
    it("trả các buổi còn nhận học thử với schedule_id, giờ dạng HH:MM-HH:MM, không có tên giáo viên / học viên", async () => {
        const out = await execTool("get_trial_slots", "{}", ctx());
        expect(out.content).toContain('<data type="trial_slots">');
        const items = payload(out.content).items as Record<string, unknown>[];
        expect(items.map((i) => i.schedule_id)).toEqual([9001, 9002]);
        expect(items[0]).toMatchObject({ class: "Kids A", time: "09:00-10:00", seats_left: 4 });
        expect(Object.keys(items[0]!)).not.toContain("teacher");
        // Thứ trong tuần do server tính (model tự suy từ ngày hay sai).
        const expectedWeekday = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][new Date(`${items[0]!.date}T00:00:00Z`).getUTCDay()];
        expect(items[0]!.weekday).toBe(expectedWeekday);
    });

    it("trung tâm chưa mở buổi học thử nào → rỗng kèm ghi chú không được hứa học thử", async () => {
        const out = await execTool("get_trial_slots", "{}", ctx({ partnerId: 13 }));
        const body = payload(out.content);
        expect(body.items).toEqual([]);
        expect(String(body.note)).toMatch(/never invent a session/i);
    });

    it("phụ huynh đăng nhập bị chặn (đã có đường create_lead)", async () => {
        const out = await execTool("get_trial_slots", "{}", ctx({ parentMode: true }));
        expect(out.content).toContain('<data type="error">');
    });
});

describe("book_trial", () => {
    it("thiếu schedule_id hoặc thiếu liên hệ → lỗi, không gọi BE", async () => {
        const noSchedule = await execTool("book_trial", JSON.stringify({ phone_ref: "<PHONE_1>" }), ctx());
        expect(noSchedule.content).toContain("schedule_id is required");
        const noContact = await execTool("book_trial", JSON.stringify({ schedule_id: 9001 }), ctx());
        expect(noContact.content).toContain("phone_ref or email_ref is required");
        const fakeRef = await execTool("book_trial", JSON.stringify({ schedule_id: 9001, phone_ref: "<PHONE_9>" }), ctx());
        expect(fakeRef.content).toContain("phone_ref or email_ref is required");
        expect(be.trials).toHaveLength(0);
    });

    it("đặt thành công: gửi SĐT THẬT (đã giải mã ref), không gửi lead_id do model điền; trả lớp / ngày / giờ để xác nhận", async () => {
        const out = await execTool(
            "book_trial",
            JSON.stringify({ schedule_id: 9002, phone_ref: "<PHONE_1>", parent_name: "<NAME_1>", child_age: 6, interest: "robotics", lead_id: 1234 }),
            ctx(),
        );
        expect(be.trials).toHaveLength(1);
        expect(be.trials[0]).toMatchObject({
            partnerId: 12, chatId: "trial-chat", scheduleId: 9002, parentPhone: "0912345678", parentName: "Lan", childAge: 6,
            interests: "robotics", leadId: null,
        });
        expect(payload(out.content)).toMatchObject({ status: "booked", class: "Kids A", time: "15:30-16:30" });
        expect(out.leadId).toBe(601);
        expect(out.leadUpdated).toBe(false);
    });

    it("chat đã có lead thì đặt vào đúng lead đó (cập nhật, không tạo thêm)", async () => {
        const out = await execTool("book_trial", JSON.stringify({ schedule_id: 9001, phone_ref: "<PHONE_1>" }), ctx({ existingLeadId: 321 }));
        expect(be.trials[0]).toMatchObject({ leadId: 321 });
        expect(out.leadId).toBe(321);
        expect(out.leadUpdated).toBe(true);
    });

    it("BE từ chối (buổi vừa đầy) → báo KHÔNG đặt được kèm lý do, không có leadId", async () => {
        const out = await execTool("book_trial", JSON.stringify({ schedule_id: 9999, phone_ref: "<PHONE_1>" }), ctx());
        expect(out.content).toContain("NOT booked");
        expect(out.content).toContain("CLASS_FULL");
        expect(out.content).toMatch(/never say it is confirmed/i);
        expect(out.leadId).toBeUndefined();
    });

    it("buổi không tồn tại / của trung tâm khác (BE 404) → báo KHÔNG đặt được", async () => {
        const out = await execTool("book_trial", JSON.stringify({ schedule_id: 424242, phone_ref: "<PHONE_1>" }), ctx());
        expect(out.content).toContain("NOT booked");
        expect(out.leadId).toBeUndefined();
    });

    it("sandbox (thử chat trong trang quản trị): không đặt thật nhưng trả đúng lớp / giờ; buổi lạ → lỗi", async () => {
        const ok = await execTool("book_trial", JSON.stringify({ schedule_id: 9001, phone_ref: "<PHONE_1>" }), ctx({ mode: "sandbox" }));
        expect(payload(ok.content)).toMatchObject({ sandbox: true, status: "booked", class: "Kids A", time: "09:00-10:00" });
        const bad = await execTool("book_trial", JSON.stringify({ schedule_id: 31337, phone_ref: "<PHONE_1>" }), ctx({ mode: "sandbox" }));
        expect(bad.content).toContain("NOT booked");
        expect(be.trials).toHaveLength(0);
    });

    it("phụ huynh đăng nhập bị chặn", async () => {
        const out = await execTool("book_trial", JSON.stringify({ schedule_id: 9001, phone_ref: "<PHONE_1>" }), ctx({ parentMode: true }));
        expect(out.content).toContain('<data type="error">');
        expect(be.trials).toHaveLength(0);
    });
});

describe("lượt chat: tool học thử chỉ cho khách khi trung tâm không tắt học thử", () => {
    async function toolNamesSeen(chatId: string, opts: { authToken?: string; trialEnabled?: boolean } = {}) {
        if (opts.trialEnabled === false) {
            await sqlClient`INSERT INTO tenant_settings (partner_id, trial_enabled, scarcity_enabled, extra_instructions)
                VALUES (12, false, true, null)
                ON CONFLICT (partner_id) DO UPDATE SET trial_enabled = false`;
        }
        let seen: string[] = [];
        script = async (p) => {
            if (p.purpose !== "consultant") return result("{}");
            seen = (p.tools ?? []).map((t) => t.function?.name ?? "");
            const text = 'Dạ em hiểu rồi ạ. Anh/chị cần em hỗ trợ gì thêm không ạ?\n<<<META>>>\n{"answered":true}';
            streamOut(p, text);
            return result(text);
        };
        try {
            await runTurn(
                { partnerId: 12, customerId: 555000222, chatId, language: "vi", message: "Chào em", mode: "live", authToken: opts.authToken },
                new AbortController().signal,
                () => {},
            );
        } finally {
            if (opts.trialEnabled === false) await sqlClient`DELETE FROM tenant_settings WHERE partner_id = 12`;
        }
        return seen;
    }

    it("khách: có cả get_trial_slots và book_trial", async () => {
        const names = await toolNamesSeen("trial-gate-guest");
        expect(names).toEqual(expect.arrayContaining(["get_trial_slots", "book_trial", "create_lead"]));
    });

    it("phụ huynh đăng nhập: không có tool học thử", async () => {
        const names = await toolNamesSeen("trial-gate-parent", { authToken: "parent-token" });
        expect(names).toContain("create_lead");
        expect(names).not.toContain("get_trial_slots");
        expect(names).not.toContain("book_trial");
    });

    it("trung tâm tắt học thử: không có tool học thử", async () => {
        const names = await toolNamesSeen("trial-gate-off", { trialEnabled: false });
        expect(names).toContain("create_lead");
        expect(names).not.toContain("get_trial_slots");
        expect(names).not.toContain("book_trial");
    });

    it("luồng đủ: get_trial_slots → book_trial → xác nhận; chat gắn với lead do lượt đặt chỗ tạo", async () => {
        let round = 0;
        let sawSlots = "";
        script = async (p) => {
            if (p.purpose !== "consultant") return result("{}");
            round++;
            if (round === 1) return result("", [{ id: "c1", name: "get_trial_slots", arguments: "{}" }]);
            if (round === 2) {
                sawSlots = String(p.messages.filter((m) => m.role === "tool").at(-1)?.content ?? "");
                return result("", [{ id: "c2", name: "book_trial", arguments: JSON.stringify({ schedule_id: 9002, phone_ref: "<PHONE_1>", child_age: 6 }) }]);
            }
            const text = 'Em đã giữ chỗ học thử lớp Kids A cho bé. Anh/chị cần em hỗ trợ gì thêm không ạ?\n<<<META>>>\n{"answered":true,"lead_state":{"phone_ref":"<PHONE_1>"}}';
            streamOut(p, text);
            return result(text);
        };
        await runTurn(
            { partnerId: 12, customerId: 555000333, chatId: "trial-flow", language: "vi", message: "Cho bé 6 tuổi học thử buổi 15:30, số em 0912345678", mode: "live" },
            new AbortController().signal,
            () => {},
        );
        expect(sawSlots).toContain("9002");
        expect(be.trials).toHaveLength(1);
        expect(be.trials[0]).toMatchObject({ scheduleId: 9002, parentPhone: "0912345678", childAge: 6 });
        const chat = await repo.getChat("trial-flow");
        expect(chat?.leadId).toBe(601);
        // Đã có lead từ book_trial → lưới an toàn không tạo thêm lead thứ hai cho cùng SĐT.
        expect(be.leads).toHaveLength(0);
    });
});

describe("lượt chat: server lấy sẵn buổi học thử khi đang nói về học thử", () => {
    /** Chạy một lượt với LLM giả, trả về nội dung tin nhắn user mà model nhận được. */
    async function userMessageSeen(chatId: string, message: string, opts: { authToken?: string; trialEnabled?: boolean; customerId?: number } = {}) {
        if (opts.trialEnabled === false) {
            await sqlClient`INSERT INTO tenant_settings (partner_id, trial_enabled, scarcity_enabled, extra_instructions)
                VALUES (12, false, true, null)
                ON CONFLICT (partner_id) DO UPDATE SET trial_enabled = false`;
        }
        let seen = "";
        script = async (p) => {
            if (p.purpose !== "consultant") return result("{}");
            const lastUser = [...p.messages].reverse().find((m) => m.role === "user");
            seen = typeof lastUser?.content === "string" ? lastUser.content : JSON.stringify(lastUser?.content);
            const text = 'Dạ em hiểu rồi ạ. Anh/chị cần em hỗ trợ gì thêm không ạ?\n<<<META>>>\n{"answered":true}';
            streamOut(p, text);
            return result(text);
        };
        try {
            await runTurn(
                { partnerId: 12, customerId: opts.customerId ?? 555000444, chatId, language: "vi", message, mode: "live", authToken: opts.authToken },
                new AbortController().signal,
                () => {},
            );
        } finally {
            if (opts.trialEnabled === false) await sqlClient`DELETE FROM tenant_settings WHERE partner_id = 12`;
        }
        return seen;
    }

    it("khách nhắc học thử → tin nhắn gửi model có khối trial_slots (schedule_id) + hint phải gọi book_trial", async () => {
        const seen = await userMessageSeen("trial-pre-1", "Cho bé 6 tuổi học thử được không?");
        expect(seen).toContain('<data type="trial_slots">');
        expect(seen).toContain('"schedule_id":9001');
        expect(seen).toContain("CALL book_trial");
    });

    it("không nhắc học thử → không lấy sẵn (không tốn một lần gọi BE vô ích)", async () => {
        const before = be.calls.filter((c) => c.endsWith("/trial-slots")).length;
        const seen = await userMessageSeen("trial-pre-2", "Học phí lớp Kids A bao nhiêu?");
        expect(seen).not.toContain("trial_slots");
        expect(be.calls.filter((c) => c.endsWith("/trial-slots")).length).toBe(before);
    });

    it("tin sau không nhắc học thử nhưng vài tin trước có → vẫn lấy sẵn (khách chọn buổi, cho SĐT)", async () => {
        await userMessageSeen("trial-pre-3", "Cho bé học thử được không?");
        const seen = await userMessageSeen("trial-pre-3", "Chọn buổi chiều nhé, số em 0912345678");
        expect(seen).toContain('<data type="trial_slots">');
    });

    it("chat đã đặt học thử xong → thôi nhắc; lượt đặt lỗi thì chưa tính là đã đặt", async () => {
        expect(await repo.hasBookedTrial("trial-flow")).toBe(true);
        expect(await repo.hasBookedTrial("trial-pre-1")).toBe(false);
        const seen = await userMessageSeen("trial-flow", "Cảm ơn em, bé học thử buổi nào nhỉ?", { customerId: 555000333 });
        expect(seen).toContain("Cảm ơn em");
        expect(seen).not.toContain("trial_slots");
    });

    it("phụ huynh đăng nhập / trung tâm tắt học thử → không lấy sẵn", async () => {
        expect(await userMessageSeen("trial-pre-parent", "Cho bé học thử thêm lớp Kids A", { authToken: "parent-token" })).not.toContain("trial_slots");
        expect(await userMessageSeen("trial-pre-off", "Có được học thử không?", { trialEnabled: false })).not.toContain("trial_slots");
    });

    it("trung tâm chưa mở buổi nào (BE rỗng): vẫn có khối rỗng + hint để model không bịa buổi", async () => {
        let seen = "";
        script = async (p) => {
            if (p.purpose !== "consultant") return result("{}");
            const lastUser = [...p.messages].reverse().find((m) => m.role === "user");
            seen = String(lastUser?.content ?? "");
            const text = 'Dạ em sẽ nhờ nhân viên liên hệ ạ. Anh/chị cho em xin số điện thoại được không ạ?\n<<<META>>>\n{"answered":true}';
            streamOut(p, text);
            return result(text);
        };
        await runTurn(
            { partnerId: 13, customerId: 555000555, chatId: "trial-pre-empty", language: "vi", message: "Cho bé học thử được không?", mode: "live" },
            new AbortController().signal,
            () => {},
        );
        expect(seen).toContain('"items":[]');
        expect(seen).toContain("never invent a session or a time");
    });
});

describe("lượt chat: server tự đặt học thử khi khách đã chốt buổi và đã có liên hệ", () => {
    type Seen = { userMessage: string; pickCalls: number; toolsOffered: string[] };

    /**
     * LLM giả: call phụ trial-choice trả `choice`; lượt chính ghi lại tin nhắn user nhận được rồi trả lời một câu.
     * @param pick giá trị trial-choice trả (schedule_id) — null = chưa chọn
     */
    async function runWith(chatId: string, message: string, pick: number | null, opts: { customerId?: number } = {}): Promise<Seen> {
        const seen: Seen = { userMessage: "", pickCalls: 0, toolsOffered: [] };
        script = async (p) => {
            if (p.purpose === "trial-choice") {
                seen.pickCalls++;
                return result(JSON.stringify({ schedule_id: pick, child_age: 6 }));
            }
            if (p.purpose !== "consultant") return result("{}");
            const lastUser = [...p.messages].reverse().find((m) => m.role === "user");
            seen.userMessage = typeof lastUser?.content === "string" ? lastUser.content : JSON.stringify(lastUser?.content);
            seen.toolsOffered = (p.tools ?? []).map((t) => t.function?.name ?? "");
            const text = 'Dạ em đã ghi nhận ạ. Anh/chị cần em hỗ trợ gì thêm không ạ?\n<<<META>>>\n{"answered":true}';
            streamOut(p, text);
            return result(text);
        };
        await runTurn(
            { partnerId: 12, customerId: opts.customerId ?? 555000666, chatId, language: "vi", message, mode: "live" },
            new AbortController().signal,
            () => {},
        );
        return seen;
    }

    it("chọn rõ một buổi + có SĐT → server đặt chỗ, model nhận khối trial_booking + hint xác nhận; chat gắn với lead", async () => {
        const seen = await runWith("trial-auto-1", "Cho bé học thử buổi chiều 15:30 nhé, số em 0912345678", 9002);
        expect(seen.pickCalls).toBe(1);
        expect(be.trials).toHaveLength(1);
        expect(be.trials[0]).toMatchObject({ scheduleId: 9002, parentPhone: "0912345678", childAge: 6, leadId: null });
        expect(seen.userMessage).toContain('<data type="trial_booking">');
        expect(seen.userMessage).toContain("just booked the trial");
        expect(seen.userMessage).not.toContain('<data type="trial_slots">');
        expect((await repo.getChat("trial-auto-1"))?.leadId).toBe(601);
        expect(await repo.hasBookedTrial("trial-auto-1")).toBe(true);
        // Safety net create_lead không tạo lead thứ hai: chat đã có lead từ book_trial.
        expect(be.leads).toHaveLength(0);
    });

    it("chưa chọn buổi (model trả null) → không đặt, model nhận danh sách buổi + hint giới thiệu", async () => {
        const seen = await runWith("trial-auto-2", "Cho bé học thử được không, số em 0912345678", null);
        expect(seen.pickCalls).toBe(1);
        expect(be.trials).toHaveLength(0);
        expect(seen.userMessage).toContain('<data type="trial_slots">');
        expect(seen.userMessage).not.toContain("just booked");
    });

    it("model chép sai schedule_id ngoài danh sách đang mở → coi như chưa chọn, không đặt", async () => {
        const seen = await runWith("trial-auto-3", "Cho bé học thử buổi chiều nhé, số em 0912345678", 31337);
        expect(seen.pickCalls).toBe(1);
        expect(be.trials).toHaveLength(0);
        expect(seen.userMessage).toContain('<data type="trial_slots">');
    });

    it("chưa có liên hệ → không gọi call phụ (không tốn thêm) và không đặt", async () => {
        const seen = await runWith("trial-auto-4", "Cho bé học thử buổi chiều 15:30 nhé", 9002);
        expect(seen.pickCalls).toBe(0);
        expect(be.trials).toHaveLength(0);
        expect(seen.userMessage).toContain('<data type="trial_slots">');
    });

    it("BE từ chối (buổi vừa đầy) → model nhận lỗi + hint nói thẳng là chưa đặt được; không có lead_captured", async () => {
        be.trialRejects.add(9002);
        try {
            const seen = await runWith("trial-auto-5", "Cho bé học thử buổi chiều 15:30 nhé, số em 0912345678", 9002);
            expect(be.trials).toHaveLength(0);
            expect(seen.userMessage).toContain("NOT booked");
            expect(seen.userMessage).toContain("did NOT go through");
            expect(seen.userMessage).toContain('<data type="trial_slots">');
            expect(await repo.hasBookedTrial("trial-auto-5")).toBe(false);
        } finally {
            be.trialRejects.delete(9002);
        }
    });

    it("phụ huynh đăng nhập: không lấy sẵn, không call phụ, không đặt", async () => {
        script = async (p) => {
            if (p.purpose === "trial-choice") throw new Error("must not be called for a logged-in parent");
            if (p.purpose !== "consultant") return result("{}");
            const text = 'Dạ em đã ghi nhận ạ. Anh/chị cần em hỗ trợ gì thêm không ạ?\n<<<META>>>\n{"answered":true}';
            streamOut(p, text);
            return result(text);
        };
        await runTurn(
            { partnerId: 12, customerId: 555000777, chatId: "trial-auto-parent", language: "vi", message: "Cho bé học thử buổi chiều nhé, số em 0912345678", mode: "live", authToken: "parent-token" },
            new AbortController().signal,
            () => {},
        );
        expect(be.trials).toHaveLength(0);
    });

    it("book_trial của model sau khi server đã đặt trong lượt → không đặt lần hai", async () => {
        const out = await execTool("book_trial", JSON.stringify({ schedule_id: 9002, phone_ref: "<PHONE_1>" }), ctx({ trialBooked: true }));
        expect(out.content).toContain("already_booked");
        expect(out.leadId).toBeUndefined();
        expect(be.trials).toHaveLength(0);
    });
});
