import { config } from "../config.js";

export interface Usage {
    promptTokens: number;
    /** Phần prompt hit cache (DashScope: usage.prompt_tokens_details.cached_tokens). */
    cachedTokens: number;
    completionTokens: number;
}

/** USD cho 1 lượt — theo bảng giá env (plan §16.7). cached tính giá riêng, phần còn lại giá thường. */
export function costUsd(u: Usage): number {
    const fresh = Math.max(0, u.promptTokens - u.cachedTokens);
    const usd =
        (fresh * config.price.inPerM +
            u.cachedTokens * config.price.cachedPerM +
            u.completionTokens * config.price.outPerM) /
        1_000_000;
    return Math.round(usd * 1e6) / 1e6;
}
