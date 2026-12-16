import { afterEach, describe, expect, it } from "vitest";
import { config } from "../src/config.js";
import { defaultModel } from "../src/llm/gateway.js";
import { costUsd, type Usage } from "../src/llm/cost.js";

/** Routing model: purpose Moov App → moovAppModel, MoovPark giữ model cũ; costUsd chỉ dùng bảng giá moovApp cho moovAppModel. */

const usage: Usage = { promptTokens: 1_000_000, cachedTokens: 0, completionTokens: 1_000_000 };

const saved = { model: config.llm.moovAppModel, price: { ...config.moovAppPrice } };
const setModel = (v: string) => Object.assign(config.llm, { moovAppModel: v });
const setPrice = (inPerM: number, outPerM: number) => Object.assign(config.moovAppPrice, { inPerM, outPerM });
afterEach(() => {
    setModel(saved.model);
    setPrice(saved.price.inPerM, saved.price.outPerM);
});

describe("routing purpose → model", () => {
    it("purpose Moov App dùng moovAppModel, không phải evalModel", () => {
        setModel("moov-app-x");
        expect(defaultModel({ purpose: "hint" })).toBe("moov-app-x");
        expect(defaultModel({ purpose: "activity-generate" })).toBe("moov-app-x");
        expect(defaultModel({ purpose: "translate" })).toBe("moov-app-x");
        expect(defaultModel({ purpose: "course-outline" })).toBe("moov-app-x");
        expect(defaultModel({ purpose: "pronunciation" })).toBe("moov-app-x");
        expect(defaultModel({ purpose: "code-debug" })).toBe("moov-app-x");
        expect(defaultModel({ purpose: "buddy" })).toBe("moov-app-x");
        expect(defaultModel({ purpose: "source-check" })).toBe("moov-app-x");
        expect(defaultModel({ purpose: "parent-pulse" })).toBe("moov-app-x");
    });

    it("purpose MoovPark giữ model cũ (evaluation → evalModel, consultant → chatModel)", () => {
        setModel("moov-app-x");
        expect(defaultModel({ purpose: "evaluation" })).toBe(config.llm.evalModel);
        expect(defaultModel({ purpose: "consultant" })).toBe(config.llm.chatModel);
        expect(defaultModel({ purpose: "sales-message-draft" })).toBe(config.llm.evalModel);
    });

    it("content-translate (dịch nội dung moovOS) thuộc MoovPark: evalModel, không phải moovAppModel dù purpose translate của Moov App dùng nó", () => {
        setModel("moov-app-x");
        expect(defaultModel({ purpose: "content-translate" })).toBe(config.llm.evalModel);
        expect(defaultModel({ purpose: "translate" })).toBe("moov-app-x");
    });

    it("override model p.model thắng mọi purpose", () => {
        expect(defaultModel({ purpose: "hint", model: "override-x" })).toBe("override-x");
    });
});

describe("costUsd với bảng giá moovApp", () => {
    it("moovAppModel khác chat/eval → dùng moovAppPrice", () => {
        setModel("qwen3.8-flash");
        setPrice(0.15, 0.47);
        // 1M in + 1M out theo bảng moovApp = 0.62, theo bảng MoovPark (0.03/0.13) chỉ là 0.16.
        expect(costUsd(usage, "qwen3.8-flash")).toBe(0.62);
        // Không truyền model (caller cũ) vẫn dùng giá MoovPark.
        expect(costUsd(usage)).toBe(0.16);
    });

    it("moovAppModel trùng chat/eval → không tách bảng giá", () => {
        setModel(config.llm.chatModel);
        setPrice(0.15, 0.47);
        expect(costUsd(usage, config.llm.chatModel)).toBe(0.16);
    });

    it("cached token của moovApp tính theo giá input của bảng moovApp", () => {
        setModel("qwen3.8-flash");
        setPrice(0.15, 0);
        const cached: Usage = { promptTokens: 1_000_000, cachedTokens: 600_000, completionTokens: 0 };
        expect(costUsd(cached, "qwen3.8-flash")).toBeCloseTo(0.15, 6);
    });
});
