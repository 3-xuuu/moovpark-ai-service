import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as gateway from "../src/llm/gateway.js";
import { registerMoovAppRoutes } from "../src/http/moov-app.js";
import { withTypedForms } from "../src/evaluation/activity-generate.js";
import { applyTranslations, cachedTranslation, spellsWord, translateActivity, type TranslateRequestT } from "../src/evaluation/translate.js";

/** activities/translate và texts/translate sang zh, fr, es, id (hộp thư chung issue 22). LLM giả. */
type Activity = TranslateRequestT["activity"];
const reply = (translations: string[]) => ({ content: JSON.stringify({ translations }), usage: { promptTokens: 1, completionTokens: 1 }, model: "test" }) as never;
const sent = (spy: { mock: { calls: unknown[][] } }, i = -1) => String((spy.mock.calls.at(i)![0] as { messages: { content: string }[] }).messages.at(-1)!.content);
const headers = { "x-ai-service-key": process.env.AI_SERVICE_KEY ?? "" };
const mcq = (title: string): Activity => ({ type: "MCQ", title, content: { prompt: [{ type: "TEXT", markdown: "Cây hút nước bằng gì?" }], options: [{ id: "a", text: "Rễ", correct: true }, { id: "b", text: "Lá", correct: false }], explanation: "Rễ hút nước và muối khoáng từ đất lên nuôi cây." } });
const fill = (text: string, answers: string[][], explanation = "", title = "Bài điền"): Activity => ({ type: "FILL_BLANK", title, content: { text, blanks: answers.map((a, i) => ({ id: i + 1, answers: a, caseSensitive: false })), explanation } });
const answersOf = (a: Activity) => (a.content.blanks as { answers: string[] }[]).map((b) => b.answers);
afterEach(() => vi.restoreAllMocks());

describe("dịch sang zh, fr, es, id", () => {
    it("400 khi thiếu source_language với tiếng mới, hay nguồn trùng đích; vi/en vẫn không cần gửi", async () => {
        const app = Fastify();
        registerMoovAppRoutes(app);
        const post = (path: string, payload: object) => app.inject({ method: "POST", url: `/api/moov-app/${path}/translate`, headers, payload });
        const activity = mcq("Rễ cây 400");
        for (const l of ["zh", "fr", "es", "id"]) {
            const bad = await post("activities", { activity, target_language: l });
            expect(bad.statusCode, l).toBe(400);
            expect(bad.json().error.message).toContain("source_language");
            expect((await post("texts", { texts: [{ key: "a", text: `Bài 1 ${l}` }], target_language: l })).statusCode, l).toBe(200);
        }
        expect((await post("activities", { activity, target_language: "vi", source_language: "vi" })).statusCode).toBe(400);
        expect((await post("texts", { texts: [{ key: "a", text: "Bài 1" }], target_language: "en", source_language: "en" })).statusCode).toBe(400);
        expect((await post("activities", { activity, target_language: "fr", source_language: "zh" })).statusCode).toBe(400);
        expect((await post("activities", { activity, target_language: "en" })).statusCode).toBe(200);
        await app.close();
    });
    it("vi/en giữ nguyên lượt user; tiếng mới thêm câu dặn; hai tiếng nguồn không dùng chung cache", async () => {
        const spy = vi.spyOn(gateway, "streamChat").mockResolvedValue(reply(["Les racines", "Avec quoi la plante boit-elle ?", "Racines", "Feuilles", "Les racines prennent l'eau et les sels minéraux dans le sol."]));
        const activity = mcq("Rễ cây");
        await translateActivity({ activity, target_language: "en" });
        expect(sent(spy)).toMatch(/<\/data>$/);
        await translateActivity({ activity, target_language: "fr", source_language: "vi" });
        expect(sent(spy)).toContain('"source_language":"Vietnamese","target_language":"French"');
        expect(sent(spy)).toMatch(/<\/data>\nAddress the student as "tu"/);
        await translateActivity({ activity, target_language: "fr", source_language: "en" });
        expect(sent(spy)).toContain('"source_language":"English"');
        expect(spy).toHaveBeenCalledTimes(3);
        expect(cachedTranslation({ activity, target_language: "fr", source_language: "en" })).toBeTruthy();
        expect(cachedTranslation({ activity: mcq("Rễ cây"), target_language: "es", source_language: "en" })).toBeUndefined();
        const roots = mcq("Rễ cây 5");
        await translateActivity({ activity: roots, target_language: "fr", source_language: "en" });
        expect(cachedTranslation({ activity: roots, target_language: "fr", source_language: "vi" })).toBeUndefined();
        // Bài tiếng Anh: bản lưu ra y như bản vừa dịch.
        spy.mockReset().mockResolvedValue(reply(["Nombres", "Il y en a {{1}}.", "1 000"]));
        const thousand = { activity: fill("There are {{1}}.", [["1,000", "1000"]]), target_language: "fr", source_language: "en" } as const;
        const fresh = await translateActivity(thousand);
        expect(answersOf(fresh.activity)).toEqual([["1 000", "1000"]]);
        expect(cachedTranslation(thousand)!.activity).toEqual(fresh.activity);
        expect(cachedTranslation({ ...thousand, source_language: "vi" })).toBeUndefined();
    });
    it("dặn cách viết số của tiếng đích, trừ bài lập trình; dặn riêng cho bài điền chữ", async () => {
        const spy = vi.spyOn(gateway, "streamChat").mockResolvedValue(reply(["Titre"]));
        const last = async (activity: Activity) => { await translateActivity({ activity, target_language: "fr", source_language: "vi" }).catch(() => null); return JSON.stringify(spy.mock.calls.at(-1)); };
        const plain = await last(mcq("Số"));
        expect(plain).toContain("French writes decimals with a comma");
        expect(plain).toContain("When the activity teaches English");
        expect(plain).not.toContain("practises spelling");
        for (const type of ["BLOCK_STAGE", "BLOCK_JR", "APP_BUILDER", "CODE_TEXT", "CODE_GRID"] as const) expect(await last({ type, title: "Chờ", content: { prompt: [{ type: "TEXT", markdown: "Mèo chờ 0.5 giây." }], explanation: "" } }), type).not.toContain("writes decimals");
        expect(await last(fill("Mẹ đi {{1}}ợ.", [["ch"]]))).toContain("practises spelling");
    });
    it("đơn vị, công thức, ẩn số dính ô không phải bài điền chữ cái; ô chia từ tiếng Anh thì giữ nguyên câu", () => {
        const kept = (text: string, answer: string) => spellsWord(fill(text, [[answer]]).content);
        for (const [text, answer] of [["Cạnh hình vuông dài {{1}}cm.", "5"], ["Diện tích là {{1}}m².", "25"], ["Bây giờ là {{1}}h30.", "7"], ["Giải: 2x{{1}} = 10", "5"], ["Công thức của nước là H{{1}}O.", "2"], ["She came {{1}}th in the race.", "4"],
            ["Trái Đất quay quanh{{1}}.", "Mặt Trời"], ["Bao gạo nặng {{1}} (kg).", "50"], ["Con vật kêu meo meo là {{1}} (màu vàng).", "mèo"], ["The fruit is an {{1}} (one word).", "orange"], ["Con {{1}} (con gì) kêu meo.", "cat"], ["Con {{1}} (mèo) kêu.", "mèo"], ["Đơn vị đo là {{1}} (kilogram).", "kg"], ["Công thức muối ăn là Na{{1}}.", "Cl"], ["{{1}}Cl là muối ăn.", "Na"], ["def {{1}}(num_a, num_b):", "add"], ["The {{1}} (cat) is black.", "cat"], ["Hoa {{1}} (sen) nở ở hồ.", "súng"]] as const) expect(kept(text, answer), text).toBe(false);
        for (const [text, answer] of [["d{{1}}ntist", "e"], ["{{1}}ƯỜNG HỌC", "TR"], ["play{{1}}", "ing"], ["Bà ngồi {{1}} (vong) ru em.", "võng"], ["My brother {{1}} (play) football.", "plays"], ["She {{1}} (be) happy.", "is"], ["He {{1}} (not like) tea.", "doesn't like"], ["Hương {{1}} (go) to school.", "goes"], ["Give it to {{1}} (I).", "me"], ["Your mother's brother is your {{1}} (u n c l _).", "uncle"], ["Tom didn't {{1}} (walk) to school.", "walk"], ["He {{1}} (put) it there yesterday.", "put"], ["I {{1}} (not / watch) TV.", "didn’t watch"], ["{{1}}ường em rất đẹp.", "Tr"]] as const) expect(kept(text, answer), text).toBe(true);
        expect(spellsWord(fill("Dài {{1}}cm.\nMẹ đi {{2}}ợ.", [["5"], ["ch"]]).content)).toBe(true);
    });
    it("bài chia từ: lời dặn trước ô đầu được dịch, câu và đáp án giữ nguyên", () => {
        const a = fill("Em chia động từ trong ngoặc.\nMy brother {{1}} (play) football.\nWe {{2}} (eat) pizza.", [["plays"], ["ate"]]);
        const out = applyTranslations(a, ["Titre", "Conjugue le verbe entre parenthèses."], "fr", "vi");
        expect(out.content.text).toBe("Conjugue le verbe entre parenthèses.\nMy brother {{1}} (play) football.\nWe {{2}} (eat) pizza.");
        expect(answersOf(out)).toEqual([["plays"], ["ate"]]);
        // Bản dịch viết liền đơn vị thì đáp án vẫn nhận đủ cách gõ.
        expect(answersOf(applyTranslations(fill("Dây dài {{1}} cm.", [["2,5", "2.5"]]), ["Corde", "La corde mesure {{1}}cm.", "2,5"], "fr", "vi"))).toEqual([["2,5", "2.5"]]);
        const gaps = fill("Write the whole word in each blank.\nYour mother's brother is your {{1}} (u n c l _).", [["uncle"]]);
        expect(applyTranslations(gaps, ["Orthographe", "Écris le mot entier."], "fr", "en").content.text).toBe("Écris le mot entier.\nYour mother's brother is your {{1}} (u n c l _).");
        // Đủ 10 đáp án thì không bỏ cái nào; "1000", "2000", "1000 m" vẫn đúng.
        const ten = "một,hai,ba,bốn,năm,sáu,bảy,tám,chín,mười".split(",");
        expect(answersOf(applyTranslations(fill("Số {{1}} nhỏ.", [ten]), ["Nombre", "Le nombre {{1}} est petit.", ..."un,deux,trois,quatre,cinq,six,sept,huit,neuf,dix".split(",")], "fr", "vi"))[0]).toHaveLength(10);
        const two = answersOf(applyTranslations(fill("It is {{1}}.", [["1,000 m", "2,000"]]), ["Nombre", "C'est {{1}}.", "1 000 m", "2 000"], "fr", "en"))[0];
        for (const x of ["1 000 m", "1000 m", "1000m", "2 000", "2000"]) expect(two).toContain(x);
        expect(() => applyTranslations(a, ["Titre", "x".repeat(1000)], "fr", "vi")).toThrow(/exceeds/);
    });
    it("bài nghe tiếng Anh giữ nguyên lời băng thì giữ file nghe", () => {
        const a: Activity = { type: "LISTENING", title: "Nghe", content: { script: [{ speaker: "Mai", text: "Hi Tom!" }], audioMediaId: "m1", questions: [], explanation: "" } };
        expect(applyTranslations(a, ["Écoute", "Hi Tom!"], "fr", "vi").content.audioMediaId).toBe("m1");
        expect(applyTranslations(a, ["Écoute", "Salut Tom !"], "fr", "vi").content.audioMediaId).toBeNull();
    });
    it("câu đã dịch mà đáp án còn chữ gốc, lời giải sai tiếng: làm lại một lần; vẫn vậy thì nhận", async () => {
        const cats = fill("I have {{1}} cats.", [["two"]], "", "Numbers");
        const spy = vi.spyOn(gateway, "streamChat").mockResolvedValueOnce(reply(["Nombres", "J'ai {{1}} chats.", "two"])).mockResolvedValueOnce(reply(["Nombres", "J'ai {{1}} chats.", "deux"]));
        const out = await translateActivity({ activity: cats, target_language: "fr", source_language: "en" });
        expect((out.activity.content.blanks as { answers: string[] }[])[0]!.answers).toEqual(["deux"]);
        expect(sent(spy)).toContain("still the original word");
        // Hỏng cả hai lượt: nhận bài nhưng không lưu.
        const dogs = { activity: fill("I have {{1}} dogs.", [["two"]], "", "Numbers"), target_language: "fr", source_language: "en" } as const;
        spy.mockReset().mockResolvedValue(reply(["Nombres", "J'ai {{1}} chiens.", "two"]));
        await translateActivity(dogs);
        expect(spy).toHaveBeenCalledTimes(2);
        expect(cachedTranslation(dogs)).toBeUndefined();
        // Bài dạy tiếng Anh: câu giữ nguyên thì đáp án giữ nguyên là đúng.
        spy.mockReset().mockResolvedValue(reply(["Les animaux", "I can see a big {{1}} in the garden.", "rabbit"]));
        await translateActivity({ activity: fill("I can see a big {{1}} in the garden.", [["rabbit"]]), target_language: "fr", source_language: "vi" });
        expect(spy).toHaveBeenCalledTimes(1);
        // Lời giải gọi em là "vous": làm lại.
        spy.mockReset().mockResolvedValue(reply(["Les racines", "Avec quoi la plante boit-elle ?", "Racines", "Feuilles", "Vous voyez que les racines prennent l'eau dans le sol."]));
        await translateActivity({ activity: mcq("Rễ cây 3"), target_language: "fr", source_language: "vi" });
        expect(spy).toHaveBeenCalledTimes(2);
        spy.mockReset().mockResolvedValue(reply(["根", "植物用什么喝水？", "根", "叶", "The roots take water and minerals from the soil."]));
        await translateActivity({ activity: mcq("Rễ cây 2"), target_language: "zh", source_language: "vi" });
        expect(spy).toHaveBeenCalledTimes(2);
    });
    it("bài điền chữ cái, điền dấu: câu và đáp án không gửi model, trả nguyên", async () => {
        const spy = vi.spyOn(gateway, "streamChat");
        for (const [text, answer] of [["Mẹ đi {{1}}ợ.", "ch"], ["Bé {{1}} (rưa) tay.", "rửa"]] as const) {
            const a: Activity = { type: "FILL_BLANK", title: "Chính tả", content: { text, blanks: [{ id: 1, answers: [answer], caseSensitive: false }], explanation: "" } };
            spy.mockResolvedValueOnce(reply(["Orthographe"]));
            const out = await translateActivity({ activity: a, target_language: "fr", source_language: "vi" });
            expect(out.activity).toMatchObject({ title: "Orthographe", content: { text, blanks: [{ answers: [answer] }] } });
        }
        // Đích vi/en vẫn dịch như trước.
        const a: Activity = { type: "FILL_BLANK", title: "Chính tả", content: { text: "Mẹ đi {{1}}ợ.", blanks: [{ id: 1, answers: ["ch"], caseSensitive: false }], explanation: "" } };
        expect(applyTranslations(a, ["Spelling", "Mum goes to the {{1}}.", "market"], "en").content.text).toBe("Mum goes to the {{1}}.");
    });
    it("thẻ từ có phiên âm giữ từ đang học; khung từ và dòng tên khối viết bằng tiếng đích", () => {
        const cards: Activity = { type: "FLASHCARD", title: "Zoo", content: { cards: [{ id: "1", front: "parrot", back: "a bird that can talk", phonetic: "/ˈpærət/" }], explanation: "" } };
        expect(applyTranslations(cards, ["Au zoo", "un oiseau qui parle"], "fr", "en").content.cards).toMatchObject([{ front: "parrot", back: "un oiseau qui parle" }]);
        const box: Activity = { type: "FILL_BLANK", title: "Đi chợ", content: { text: "Dùng mỗi từ một lần: cá · rau\n\nLan mua {{1}}. Mẹ mua {{2}}.", blanks: [{ id: 1, answers: ["rau"], caseSensitive: false }, { id: 2, answers: ["cá"], caseSensitive: false }], explanation: "" } };
        expect(applyTranslations(box, ["Au marché", "Lan achète {{1}}. Maman achète {{2}}.", "légumes", "poisson"], "fr", "vi").content.text).toBe("Utilise chaque mot une seule fois: légumes · poisson\n\nLan achète {{1}}. Maman achète {{2}}.");
        const stage: Activity = { type: "BLOCK_STAGE", title: "Bóng", content: { prompt: [{ type: "TEXT", markdown: 'Đặt tên nhân vật là "Bóng".\n\nEm cần dùng các khối: "Liên tục".' }], explanation: "", rubric: { requiredSprites: ["Bóng"], requiredOpcodes: ["control_forever"], requiredEvents: [] } } };
        const line = (l: "zh" | "fr", t: string) => (applyTranslations(stage, ["X", t], l, "vi").content.prompt as { markdown: string }[])[0]!.markdown;
        expect(line("fr", 'Appelle le sprite "Bóng".')).toBe('Appelle le sprite "Bóng".\n\nUtilise ces blocs : "Forever" ("Liên tục").');
        expect(line("zh", '把角色命名为"Bóng"。')).toBe('把角色命名为"Bóng"。\n\n请使用这些积木："Forever" ("Liên tục")。');
        expect(() => line("fr", 'Appelle le sprite "Balle".')).toThrow(/Bóng/);
    });
    it("chỉ gửi tên khối mà bài gọi đích danh", async () => {
        const spy = vi.spyOn(gateway, "streamChat").mockResolvedValue(reply(["Chat", "Le chat avance sans arrêt.", "Bien joué."]));
        const stage = (explanation: string): Activity => ({ type: "BLOCK_STAGE", title: "Mèo", content: { prompt: [{ type: "TEXT", markdown: "Mèo đi liên tục." }], explanation, rubric: { requiredSprites: [], requiredOpcodes: ["control_forever"], requiredEvents: [] } } });
        await translateActivity({ activity: stage("Mèo đi mãi."), target_language: "fr", source_language: "vi" });
        expect(sent(spy)).not.toContain("block_names");
        await translateActivity({ activity: stage('Em kéo khối "Liên tục".'), target_language: "fr", source_language: "vi" });
        expect(sent(spy, 1)).toContain('"block_names":[["Liên tục","Forever"]]');
        expect(sent(spy, 1)).toContain("never translate a block name");
        for (const t of ["Em kéo khối Liên tục vào vùng lập trình.", "Em kéo khối **Liên tục** vào."]) {
            await translateActivity({ activity: stage(t), target_language: "fr", source_language: "vi" });
            expect(sent(spy, spy.mock.calls.length > 2 ? -1 : 1), t).toContain('"block_names":[["Liên tục","Forever"]]');
        }
        await translateActivity({ activity: { ...stage("Put it in a forever block."), title: "Cat" }, target_language: "fr", source_language: "en" });
        expect(sent(spy)).toContain('"block_names":[["Forever","Forever"]]');
    });
    it("texts/translate: có source_language thì nói rõ tiếng nguồn và không dùng chung cache", async () => {
        const app = Fastify();
        registerMoovAppRoutes(app);
        const spy = vi.spyOn(gateway, "streamChat");
        const post = (extra: object) => app.inject({ method: "POST", url: "/api/moov-app/texts/translate", headers, payload: { target_language: "fr", texts: [{ key: "a", text: "Bài 9: Trái cây" }], ...extra } });
        expect((await post({})).json().translations[0].text).toContain("[French]");
        expect(sent(spy)).toContain("detect it from each text");
        await post({ source_language: "vi" });
        expect(sent(spy)).toContain('"source_language":"Vietnamese"');
        expect(spy).toHaveBeenCalledTimes(2);
        await app.close();
    });
    it("đáp án số thập phân nhận cả dấu phẩy và dấu chấm ở tiếng dùng dấu phẩy", () => {
        for (const l of ["fr", "es", "id", "vi"]) expect(withTypedForms(["2,5"], l), l).toContain("2.5");
        expect(withTypedForms(["2.5"], "zh")).toContain("2,5");
        expect(withTypedForms(["2,500"], "fr")).toEqual(["2,500"]);
    });
});
