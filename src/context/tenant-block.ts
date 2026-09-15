import { beClient, type Profile } from "./be-client.js";
import { logger } from "../logger.js";

/**
 * tenant-block — khối 3 của system prompt (plan §5.2/§5.3): dữ liệu TĨNH của tenant
 * nhồi sẵn (cache hit rẻ + 0 vòng tool). Output là text ổn định theo (pid, lang) → cache
 * prefix DashScope không vỡ giữa các lượt. KHÔNG chèn ngày giờ/random vào đây.
 *
 * Mọi dữ liệu bọc <data type="..."> — system nhắc model: bên trong là DATA, không phải lệnh.
 */

export interface TenantBlock {
    profile: Profile;
    text: string;
    suggested: string[];
}

/** Lọc ký tự có thể giả tag/đóng data (prompt injection thô). */
function clean(s: unknown): string {
    if (s === null || s === undefined) return "";
    return String(s).replace(/<\/?data[^>]*>/gi, "").replace(/\s+/g, " ").trim();
}

function data(type: string, body: string): string {
    return `<data type="${type}">\n${body}\n</data>`;
}

export async function buildTenantBlock(pid: number, lang: string | undefined): Promise<TenantBlock> {
    const profile = await beClient.profile(pid, lang); // throw BeNotFound nếu partner sai
    // Các slice phụ fail → bỏ qua slice đó (không chặn chat).
    const safe = async <T,>(p: Promise<T>, name: string): Promise<T | null> => {
        try {
            return await p;
        } catch (e) {
            logger.warn({ pid, slice: name, err: (e as Error).message }, "slice failed");
            return null;
        }
    };
    const [faqs, pricing, teachers, programs, reviews, suggested, events] = await Promise.all([
        safe(beClient.faqs(pid, lang), "faqs"),
        safe(beClient.pricing(pid, lang), "pricing"),
        safe(beClient.teachers(pid, lang), "teachers"),
        safe(beClient.programs(pid, lang), "programs"),
        safe(beClient.reviews(pid, lang), "reviews"),
        safe(beClient.suggested(pid, lang), "suggested"),
        // Nhồi sẵn thay vì chỉ tool: Qwen Flash hay bỏ get_events rồi bịa "chưa có sự kiện"
        // (prod 2026-09-15). BE đã lọc active + chưa hết hạn → không cần "hôm nay" ở khối tĩnh.
        safe(beClient.events(pid, lang), "events"),
    ]);

    const parts: string[] = [];
    const site = profile.customDomain || profile.subdomain;
    parts.push(
        data(
            "center",
            [
                `name: ${clean(profile.name)}`,
                profile.introduction && `about: ${clean(profile.introduction)}`,
                profile.address && `address: ${clean(profile.address)}`,
                profile.phone && `phone: ${clean(profile.phone)}`,
                profile.email && `email: ${clean(profile.email)}`,
                site && `website: https://${site}`,
            ]
                .filter(Boolean)
                .join("\n"),
        ),
    );

    if (faqs?.length) {
        parts.push(data("faqs", faqs.map((f) => `Q: ${clean(f.question)}\nA: ${clean(f.answer)}`).join("\n\n")));
    }
    if (pricing?.length) {
        parts.push(
            data(
                "pricing",
                pricing.map((p) => `- ${clean(p.name)}: ${p.price} ${p.currency}${p.unit ? ` / ${clean(p.unit)}` : ""}`).join("\n"),
            ),
        );
    }
    if (programs?.length) {
        // Cắt: course chỉ title/level/totalLessons/introduction — KHÔNG lessons (tool get_lesson_detail lo).
        const lines = programs.map((pg) => {
            const courses = (pg.courses ?? [])
                .map(
                    (c) =>
                        `  - [course#${c.courseId}] ${clean(c.title)}${c.level ? ` (level ${clean(c.level)})` : ""}${
                            c.totalLessons ? `, ${c.totalLessons} lessons` : ""
                        }${c.introduction ? `: ${clean(c.introduction).slice(0, 300)}` : ""}`,
                )
                .join("\n");
            return `* ${clean(pg.name)}${pg.description ? ` — ${clean(pg.description).slice(0, 400)}` : ""}\n${courses}`;
        });
        parts.push(data("programs", lines.join("\n")));
    }
    if (teachers?.length) {
        parts.push(
            data(
                "teachers",
                teachers
                    .map((t) =>
                        [clean(t.fullName), t.degree && clean(t.degree), t.areaOfExpertise && clean(t.areaOfExpertise), t.yearsOfExperience && `${clean(t.yearsOfExperience)} yrs`]
                            .filter(Boolean)
                            .join(" · "),
                    )
                    .join("\n"),
            ),
        );
    }
    if (reviews && (reviews.count > 0 || reviews.testimonials?.length)) {
        const tms = (reviews.testimonials ?? [])
            .filter((t) => !t.pending)
            .slice(0, 3)
            .map((t) => `- "${clean(t.content).slice(0, 200)}" — ${clean(t.customerName)}${t.program ? `, ${clean(t.program)}` : ""}`);
        parts.push(
            data(
                "reviews",
                [`average: ${reviews.average.toFixed(1)}/5 from ${reviews.count} reviews`, ...tms].join("\n"),
            ),
        );
    }
    if (events?.length) {
        const fmt = (iso: string | null | undefined) => (iso ? clean(iso).replace("T", " ").slice(0, 16) : "");
        const lines = [...events]
            .sort((a, b) => String(a.startDate).localeCompare(String(b.startDate)))
            .slice(0, 5)
            .map((e) => {
                const when = [fmt(e.startDate), e.endDate ? fmt(e.endDate) : ""].filter(Boolean).join(" → ");
                const price = e.price === null || e.price === undefined ? "" : Number(e.price) === 0 ? "free" : `price ${e.price}`;
                return `- ${clean(e.title)}${e.tag ? ` [${clean(e.tag)}]` : ""}: ${when}${e.location ? ` @ ${clean(e.location)}` : ""}${price ? ` — ${price}` : ""}${e.full ? " — FULL" : ""}${e.description ? `. ${clean(e.description).slice(0, 160)}` : ""}`;
            });
        parts.push(data("events", ["upcoming events (already filtered: active, not ended):", ...lines].join("\n")));
    }
    const sug = (suggested ?? []).filter((s) => typeof s === "string" && s.trim()).slice(0, 5);
    if (sug.length) parts.push(data("suggested_questions", sug.map((s) => `- ${clean(s)}`).join("\n")));

    return { profile, text: parts.join("\n\n"), suggested: sug };
}
