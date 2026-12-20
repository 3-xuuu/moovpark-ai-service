import { config } from "../config.js";

export interface Usage {
    promptTokens: number;
    /** Phần prompt hit cache (DashScope: usage.prompt_tokens_details.cached_tokens). */
    cachedTokens: number;
    completionTokens: number;
}

/** USD cho 1 lượt — theo bảng giá env (plan §16.7). cached tính giá riêng, phần còn lại giá thường. */
export function costUsd(u: Usage, model?: string): number {
    // Moov App có bảng giá riêng; model trùng chat/eval thì không tách (env chưa set vẫn tính đúng).
    const moovApp =
        model === config.llm.moovAppModel && model !== config.llm.chatModel && model !== config.llm.evalModel;
    const vision = model === config.llm.visionModel && model !== config.llm.moovAppModel && model !== config.llm.chatModel && model !== config.llm.evalModel;
    const crossCheck = model === config.llm.crossCheckModel && !moovApp && !vision && model !== config.llm.chatModel && model !== config.llm.evalModel;
    const inPerM = crossCheck ? config.crossCheckPrice.inPerM : vision ? config.visionPrice.inPerM : moovApp ? config.moovAppPrice.inPerM : config.price.inPerM;
    const outPerM = crossCheck ? config.crossCheckPrice.outPerM : vision ? config.visionPrice.outPerM : moovApp ? config.moovAppPrice.outPerM : config.price.outPerM;
    // shortcut: qwen3.8 không công bố giá cache theo tỷ lệ chuẩn với giá input → cached tính theo giá input của bảng moovApp.
    const cachedPerM = vision || moovApp || crossCheck ? inPerM : config.price.cachedPerM;
    const fresh = Math.max(0, u.promptTokens - u.cachedTokens);
    const usd = (fresh * inPerM + u.cachedTokens * cachedPerM + u.completionTokens * outPerM) / 1_000_000;
    return Math.round(usd * 1e6) / 1e6;
}
