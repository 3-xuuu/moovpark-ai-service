/**
 * Bài Xưởng App (APP_BUILDER, hợp đồng V2 trang 14). `checkDesign` chép phần kiểm màn hình của AppProjects.java (BE gửi
 * 01/12/2026): loại thành phần, tên, cha là khối xếp khai trước, thành phần ẩn chỉ ở gốc, thuộc tính đúng kiểu và khoảng.
 * moov-app kiểm lại toàn bộ khi lưu; ở đây chặn trước để bài AI không bị từ chối.
 *
 * Chủ dự án chốt 01/12: rubric chỉ đòi thành phần học sinh phải TỰ THÊM (server đếm cả thành phần có sẵn trong màn hình khởi
 * đầu, nên đòi thành phần có sẵn là cho điểm không). moov-app chưa gửi media → không dùng Image, Sound.
 */

export const APP_TYPES = ["Button", "Label", "Image", "TextBox", "HorizontalArrangement", "VerticalArrangement", "Sound", "Timer", "ShakeSensor"] as const;
const CONTAINERS = new Set(["HorizontalArrangement", "VerticalArrangement"]);
const HIDDEN = new Set(["Sound", "Timer", "ShakeSensor"]);
/** Chưa có media của bài: ảnh và âm thanh không chọn được, nên AI không dùng 2 loại này. */
const NEEDS_MEDIA = new Set(["Image", "Sound"]);

type Kind = "text" | "bool" | "int" | "color";
const PROPS: Record<string, Record<string, { kind: Kind; min?: number; max?: number }>> = {
    Button: { Text: { kind: "text", max: 500 }, Enabled: { kind: "bool" }, BackgroundColor: { kind: "color" } },
    Label: { Text: { kind: "text", max: 500 }, FontSize: { kind: "int", min: 8, max: 48 }, TextColor: { kind: "color" } },
    Image: { Width: { kind: "int", min: 10, max: 400 }, Height: { kind: "int", min: 10, max: 400 } },
    TextBox: { Text: { kind: "text", max: 500 }, Hint: { kind: "text", max: 100 } },
    HorizontalArrangement: {},
    VerticalArrangement: {},
    Sound: {},
    Timer: { Interval: { kind: "int", min: 100, max: 60_000 }, Enabled: { kind: "bool" } },
    ShakeSensor: { Enabled: { kind: "bool" } },
};
/** Sự kiện theo loại thành phần ("Screen" là Screen1, luôn có). */
export const APP_EVENTS: Record<string, string[]> = { Button: ["Click"], Timer: ["Tick"], ShakeSensor: ["Shaking"], Screen: ["Initialize"], TextBox: ["TextChanged"] };
/** Ký tự điều khiển (trừ xuống dòng, tab) mà AppProjects.hasBadChars từ chối. */
const hasControl = (s: string) => [...s].some((ch) => { const c = ch.codePointAt(0)!; return (c < 0x20 && c !== 10 && c !== 9) || c === 0x7f; });

export interface AppComponent {
    id: string;
    type: string;
    parent: string | null;
    props: Record<string, string | number | boolean>;
}

/** Danh sách thành phần của màn hình khởi đầu → bản chuẩn hoá (chỉ trường hợp đồng). Lý do viết cho model đọc. */
export function checkDesign(components: unknown): AppComponent[] {
    if (!Array.isArray(components)) throw new Error("design.components must be a list");
    if (components.length > 100) throw new Error("design has more than 100 components");
    const seen = new Map<string, string>();
    return components.map((raw, i) => {
        const c = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
        const id = c.id;
        const type = c.type;
        if (typeof id !== "string" || !/^[A-Za-z][A-Za-z0-9]{0,24}$/.test(id) || id === "Screen1") {
            throw new Error(`components[${i}].id must start with a letter, use only letters and digits (max 25) and not be Screen1`);
        }
        if (typeof type !== "string" || !(APP_TYPES as readonly string[]).includes(type)) throw new Error(`components[${i}].type must be one of ${APP_TYPES.join(", ")}`);
        if (NEEDS_MEDIA.has(type)) throw new Error(`do not use ${type}: the activity has no pictures or sounds`);
        if (seen.has(id)) throw new Error(`two components are named ${id}`);
        const parent = c.parent ?? null;
        if (parent !== null && (typeof parent !== "string" || !CONTAINERS.has(seen.get(parent) ?? ""))) {
            throw new Error(`${id}.parent must be null or a HorizontalArrangement/VerticalArrangement listed before it`);
        }
        if (parent !== null && HIDDEN.has(type)) throw new Error(`${type} ${id} must stay at the root (parent null)`);
        const props: AppComponent["props"] = {};
        const given = c.props ?? {};
        if (typeof given !== "object" || Array.isArray(given)) throw new Error(`${id}.props must be an object`);
        for (const [name, value] of Object.entries(given as Record<string, unknown>)) {
            const def = PROPS[type]![name];
            if (!def) throw new Error(`${type} has no property ${name}; allowed: ${Object.keys(PROPS[type]!).join(", ") || "none"}`);
            const ok =
                def.kind === "text" ? typeof value === "string" && value.length <= def.max! && !hasControl(value)
                : def.kind === "bool" ? typeof value === "boolean"
                : def.kind === "int" ? Number.isInteger(value) && (value as number) >= def.min! && (value as number) <= def.max!
                : typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value);
            if (!ok) throw new Error(`${id}.${name} must be ${def.kind === "int" ? `an integer ${def.min}-${def.max}` : def.kind === "color" ? "a color #rrggbb" : def.kind === "bool" ? "true or false" : `text up to ${def.max} characters`}`);
            props[name] = def.kind === "color" ? (value as string).toLowerCase() : (value as string | number | boolean);
        }
        seen.set(id, type);
        return { id, type, parent, props };
    });
}

/**
 * Rubric: thành phần bắt buộc là loại học sinh phải TỰ THÊM (không có trong màn hình khởi đầu, không cần media), sự kiện dạng
 * "Button.Click" của loại có trong màn hình hay sẽ được thêm (hoặc Screen.Initialize), ít nhất 1 sự kiện, minBlocks 1–500.
 */
export function checkRubric(raw: unknown, design: readonly AppComponent[]) {
    const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    const components = Array.isArray(r.requiredComponents) ? r.requiredComponents : [];
    const events = Array.isArray(r.requiredEvents) ? r.requiredEvents : [];
    const start = new Set(design.map((c) => c.type));
    if (components.length > 9 || new Set(components).size !== components.length) throw new Error("rubric.requiredComponents must have at most 9 different types");
    for (const t of components) {
        if (typeof t !== "string" || !(APP_TYPES as readonly string[]).includes(t)) throw new Error(`rubric.requiredComponents: ${String(t)} is not a component type`);
        if (NEEDS_MEDIA.has(t)) throw new Error(`rubric.requiredComponents: do not require ${t}, the activity has no pictures or sounds`);
        if (start.has(t)) throw new Error(`rubric.requiredComponents: ${t} is already on the starting screen, so it gives free points; require only types the learner adds`);
    }
    if (events.length < 1 || events.length > 10 || new Set(events).size !== events.length) throw new Error("rubric.requiredEvents must have 1-10 different events");
    for (const e of events) {
        const [type, event] = typeof e === "string" ? e.split(".") : [];
        if (!type || !event || !APP_EVENTS[type]?.includes(event)) throw new Error(`rubric.requiredEvents: ${String(e)} is not an event; use for example Button.Click, Timer.Tick, ShakeSensor.Shaking, TextBox.TextChanged, Screen.Initialize`);
        if (type !== "Screen" && !start.has(type) && !components.includes(type)) throw new Error(`rubric.requiredEvents: ${e} needs a ${type}, which is neither on the starting screen nor in requiredComponents`);
    }
    const minBlocks = r.minBlocks;
    if (!Number.isInteger(minBlocks) || (minBlocks as number) < 1 || (minBlocks as number) > 500) throw new Error("rubric.minBlocks must be an integer 1-500");
    return { requiredComponents: components as string[], requiredEvents: events as string[], minBlocks: minBlocks as number };
}

/** Số khối của các khối lệnh, đếm như AppProjects (mọi khối cấp cao, lệnh và giá trị lồng nhau đều tính 1). */
export function countAppBlocks(v: unknown): number {
    if (Array.isArray(v)) return v.reduce((n: number, x) => n + countAppBlocks(x), 0);
    if (!v || typeof v !== "object") return 0;
    const o = v as Record<string, unknown>;
    return (typeof o.type === "string" ? 1 : 0) + Object.entries(o).reduce((n, [k, x]) => n + (k === "type" ? 0 : countAppBlocks(x)), 0);
}
