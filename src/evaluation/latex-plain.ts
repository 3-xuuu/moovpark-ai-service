/**
 * LaTeX → chữ thường đọc được. moov-app chỉ vẽ công thức (KaTeX) ở khối TEXT/STEP, lựa chọn và lời giải; câu điền, cặp nối, thẻ là chữ thuần nên công thức
 * ở đó hiện nguyên mã. Prod 27/12 (Toán, Lí lớp 10–12): "$\frac{\sqrt{3}}{6}a^3$", "$\log_{a^2}(a^5)$", "\int_0^1 x e^{2x} dx" ra thô, còn "q^{n-1}"
 * bỏ ngoặc thành "q^n-1" (sai nghĩa). Lệnh không có trong bảng → null, nơi gọi giữ nguyên chữ gốc.
 */
const SYMBOLS: Record<string, string> = {
    times: "×", div: "÷", cdot: "·", ast: "*", star: "⋆", pm: "±", mp: "∓", le: "≤", leq: "≤", leqslant: "≤", ge: "≥", geq: "≥", geqslant: "≥", ne: "≠", neq: "≠", approx: "≈", equiv: "≡", sim: "∼", backsim: "∽",
    cong: "≅", propto: "∝", ll: "≪", gg: "≫", degree: "°", circ: "°", infty: "∞", to: "→", rightarrow: "→", longrightarrow: "→", leftarrow: "←", leftrightarrow: "↔", rightleftharpoons: "⇌", uparrow: "↑",
    downarrow: "↓", Rightarrow: "⇒", implies: "⇒", Leftrightarrow: "⇔", iff: "⇔", angle: "∠", triangle: "△", Delta: "Δ", perp: "⊥", parallel: "∥", ldots: "…", dots: "…", cdots: "…", vdots: "⋮",
    in: "∈", notin: "∉", ni: "∋", cup: "∪", cap: "∩", subset: "⊂", supset: "⊃", subseteq: "⊆", supseteq: "⊇", setminus: "∖", emptyset: "∅", varnothing: "∅", forall: "∀", exists: "∃",
    neg: "¬", land: "∧", wedge: "∧", lor: "∨", vee: "∨", mid: "|", vert: "|", lvert: "|", rvert: "|", langle: "⟨", rangle: "⟩", partial: "∂", nabla: "∇", prime: "′", hbar: "ℏ", ell: "ℓ", square: "□",
    alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", varepsilon: "ε", zeta: "ζ", eta: "η", theta: "θ", iota: "ι", kappa: "κ", lambda: "λ", mu: "μ", nu: "ν", xi: "ξ", pi: "π", rho: "ρ",
    sigma: "σ", tau: "τ", phi: "φ", varphi: "φ", chi: "χ", psi: "ψ", omega: "ω", Gamma: "Γ", Theta: "Θ", Lambda: "Λ", Xi: "Ξ", Pi: "Π", Sigma: "Σ", Phi: "Φ", Psi: "Ψ", Omega: "Ω",
    quad: " ", qquad: " ", displaystyle: "", textstyle: "", limits: "", nolimits: "", left: "", right: "", big: "", Big: "", bigg: "", Bigg: "", bigl: "", bigr: "", Bigl: "", Bigr: "",
    textpercent: "%", textdegree: "°", textasciitilde: "~", lbrace: "{", rbrace: "}", lfloor: "⌊", rfloor: "⌋", lceil: "⌈", rceil: "⌉",
};
const FUNCTIONS = new Set(["sin", "cos", "tan", "cot", "sec", "csc", "arcsin", "arccos", "arctan", "sinh", "cosh", "tanh", "log", "ln", "lg", "exp", "lim", "max", "min", "gcd", "det", "dim", "bmod"]);
const BIG: Record<string, string> = { int: "∫", iint: "∬", oint: "∮", sum: "∑", prod: "∏" };
const PLAIN_ARG = new Set(["text", "mathrm", "mathbf", "mathit", "mathsf", "mathcal", "textbf", "textit", "textrm", "operatorname", "mbox", "boxed", "underline", "boldsymbol"]);
// Lệnh viết ngay sau phân số thì là một thừa số nữa: phân số phải có ngoặc.
const FACTORS = ["frac", "dfrac", "tfrac", "sqrt", "left", ...FUNCTIONS, ...Object.keys(SYMBOLS).filter((name) => /^\p{L}$/u.test(SYMBOLS[name]!))];
const SETS: Record<string, string> = { R: "ℝ", N: "ℕ", Z: "ℤ", Q: "ℚ", C: "ℂ" };
const ACCENTS: Record<string, string> = { bar: "\u0304", tilde: "\u0303", dot: "\u0307", ddot: "\u0308", vec: "\u20d7", overrightarrow: "\u20d7" };
const zip = (from: string, to: string) => Object.fromEntries([...from].map((ch, i) => [ch, [...to][i]!]));
export const SUPERSCRIPT = zip("0123456789-−+abcdefghijklmnoprstuvwxyzABDEGHIJKLMNOPRTUW", "⁰¹²³⁴⁵⁶⁷⁸⁹⁻⁻⁺ᵃᵇᶜᵈᵉᶠᵍʰⁱʲᵏˡᵐⁿᵒᵖʳˢᵗᵘᵛʷˣʸᶻᴬᴮᴰᴱᴳᴴᴵᴶᴷᴸᴹᴺᴼᴾᴿᵀᵁᵂ");
export const SUBSCRIPT = zip("0123456789-−+aehijklmnoprstuvx", "₀₁₂₃₄₅₆₇₈₉₋₋₊ₐₑₕᵢⱼₖₗₘₙₒₚᵣₛₜᵤᵥₓ");
const SMALL = [...Object.values(SUPERSCRIPT), ...Object.values(SUBSCRIPT), "′", "°"].join("");
// Ô trống "{{3}}" trong công thức được thay bằng một ký tự vùng riêng trước khi đổi, coi như một chữ.
const LETTER = "\\p{L}\\p{Co}";
// Tử số để trần được khi là một tích liền ("2x", "πr²", "√3"); mẫu số chỉ khi là một số, một chữ hay tên đoạn thẳng: "1/2a" đọc thành (1/2)a.
const PRODUCT = new RegExp(`^[${LETTER}\\p{N}.,√_'${SMALL}]+$`, "u");
const SINGLE = new RegExp(`^(?:\\p{N}+(?:[.,]\\p{N}+)?|[${LETTER}]|[A-Z]{2,3})(?:_[${LETTER}\\p{N}']+)?[${SMALL}]*$`, "u");
const paren = (s: string) => (/^\([^()]*\)$/.test(s) ? s : `(${s})`);
const script = (arg: string, map: Record<string, string>, mark: string) => {
    if (/^[°′]+$/.test(arg)) return arg;
    if (mark === "^" && /^[oO]$/.test(arg)) return "°"; // sách Việt gõ độ là "40^o"
    const small = [...arg.replace(/\s+/g, "")].map((ch) => map[ch]);
    return arg && small.every(Boolean) ? small.join("") : new RegExp(`^(?:[^${SMALL}]|[^${SMALL}(){}\\s+*/=<>·×^_|,;-]{2,})$`, "u").test(arg) && (mark === "_" || [...arg].length === 1) ? mark + arg : mark + paren(arg);
};

class Unknown extends Error {}
// Ngoặc lồng hàng nghìn tầng làm tràn ngăn xếp: coi như không đọc được.
const unreadable = (err: unknown) => err instanceof Unknown || err instanceof RangeError;

class Reader {
    i = 0;
    constructor(readonly src: string) {}
    private spaces() { while (/\s/.test(this.src[this.i] ?? "")) this.i++; }
    /** Đọc tới dấu đóng `until` (hay hết chuỗi). */
    seq(until?: string): string {
        let out = "";
        while (this.i < this.src.length) {
            if (until && this.src.startsWith(until, this.i)) { this.i += until.length; return out; }
            if (this.src[this.i] === "}") throw new Unknown("}");
            const fraction = /^\\[dtc]?frac(?![a-zA-Z])/.test(this.src.slice(this.i));
            out = this.join(out, this.atom(), fraction);
        }
        if (until) throw new Unknown(until);
        return out;
    }
    private join = (out: string, next: string, fraction: boolean) => {
        // "x\sin y" → "x sin y".
        if (/\p{L}$/u.test(out) && /^(?:sin|cos|tan|cot|sec|csc|arc|log|ln|lg|exp|lim|max|min|gcd|det|dim|mod)/.test(next) && next.length > 1) return `${out} ${next}`;
        // "2\frac{1}{2}" viết liền thành "21/2": số (hay ô trống) đứng trước phân số của hai số là hỗn số, cách một khoảng trắng; còn lại là phép nhân ("2.\frac{1}{3}" cũng vậy).
        if (fraction && /[\p{Nd}\p{Co}]$/u.test(out) && /^[\p{Nd}\p{Co}]+\/[\p{Nd}\p{Co}]+$/u.test(next)) return `${out} ${next}`;
        // "\sin\frac{x}{2}" → "sin(x/2)", không phải (sin x)/2.
        if (fraction && !/^\([^()]*\)$/.test(next) && new RegExp(`(?:sin|cos|tan|cot|log|ln|lg|exp)[${SMALL}]* $`, "u").test(out)) return `${out.trimEnd()}(${next})`;
        if (fraction && /[\p{L}\p{N}\p{Co})]\.$/u.test(out)) return `${out.slice(0, -1)}·${next}`;
        if (fraction && /^[\p{N}\p{Co}]/u.test(next) && new RegExp(`[${LETTER}\\p{N})${SMALL}]$`, "u").test(out)) return `${out}·${next}`;
        // "2\sqrt[4]{8}" viết liền thành "2⁴√8" (2 mũ 4).
        return new RegExp(`[\\p{L}\\p{N})${SMALL}]$`, "u").test(out) && new RegExp(`^(?:[${SMALL}]|\\([^()]*\\))+√`, "u").test(next) ? `${out}·${next}` : out + next;
    };
    private group(): string {
        this.spaces();
        // "10^-3" (quên ngoặc nhọn): số mũ là cả "-3".
        const signed = /^[-+]\p{N}+/u.exec(this.src.slice(this.i))?.[0];
        if (signed) { this.i += signed.length; return signed; }
        if (this.src[this.i] !== "{") return this.one();
        this.i++;
        return this.seq("}").trim();
    }
    /** Một ký hiệu, không kèm số mũ hay chỉ số. */
    private one(): string {
        const ch = this.src[this.i];
        if (ch === undefined) throw new Unknown("hết");
        if (ch === "{") { this.i++; return this.seq("}"); }
        if (ch === "\\") return this.command();
        this.i++;
        return ch === "~" || ch === "&" ? " " : ch;
    }
    /** Một ký hiệu kèm số mũ, chỉ số. */
    atom(): string {
        const op = /^\\([a-zA-Z]+)/.exec(this.src.slice(this.i))?.[1] ?? "";
        // "^{14}_{6}C": chỉ số đứng trước ký hiệu nguyên tố.
        const start = this.i;
        let out = /[\^_]/.test(this.src[this.i] ?? "") ? "" : this.one();
        // "{\frac{1}{2}}^n", "\sqrt{2}^3": số mũ áp vào cả phân số, cả căn.
        if ((/^(?:[dtc]?frac|sqrt)$/.test(op) || (this.src[start] === "{" && /[√+\-−·×]|\\[dtc]?frac/.test(out + this.src.slice(start, this.i)))) && /[\^_]/.test(this.src[this.i] ?? "")) out = paren(out);
        for (let ch; (ch = this.src[this.i]) === "^" || ch === "_"; ) {
            this.i++;
            const arg = this.group();
            out += ch === "_" && /^(?:lim|max|min)$/.test(op) ? `(${arg.replace(/\s+/g, "")})` : script(arg, ch === "^" ? SUPERSCRIPT : SUBSCRIPT, ch);
        }
        // "\log_2 8", "\int_0^1x": tên hàm và dấu tích phân cách phần sau một khoảng trắng; "sin(x)", "log₂(x)" thì không.
        if ((FUNCTIONS.has(op) && /^[^\s(,;.)\]}|=]/.test(this.src.slice(this.i))) || (Object.hasOwn(BIG, op) && /^\S/.test(this.src.slice(this.i)))) out += " ";
        return out;
    }
    private command(): string {
        const rest = this.src.slice(this.i + 1);
        const name = /^[a-zA-Z]+/.exec(rest)?.[0];
        if (!name) {
            this.i += 2;
            if (/^[%#$&_{}|]/.test(rest)) return rest[0] === "|" ? "‖" : rest[0]!;
            if (/^[,;:> ]/.test(rest)) return " ";
            if (rest[0] === "!") return "";
            if (rest[0] === "\\") return "; ";
            throw new Unknown(rest[0] ?? "");
        }
        this.i += 1 + name.length;
        if (/^(?:d|t|c)?frac$/.test(name)) {
            const [a, b] = [this.group(), this.group()];
            const text = `${PRODUCT.test(a) ? a : paren(a)}/${SINGLE.test(b) ? b : paren(b)}`;
            // "\frac{2}{3}a^3" viết liền "2/3a³" thì đọc thành 2/(3a³).
            return new RegExp(`^(?:[${LETTER}\\p{N}(]|\\\\(?:${FACTORS.join("|")})(?![a-zA-Z]))`, "u").test(this.src.slice(this.i)) ? `(${text})` : text;
        }
        if (name === "sqrt") {
            const degree = this.src[this.i] === "[" ? (this.i++, this.seq("]").trim()) : "";
            const x = this.group();
            return `${degree === "3" ? "∛" : degree ? `${script(degree, SUPERSCRIPT, "").replace(/^\((.*)\)$/, "$1")}√` : "√"}${/^(?:\p{N}+|\p{L})$/u.test(x) ? x : paren(x)}`;
        }
        if (Object.hasOwn(BIG, name)) return BIG[name]!;
        if (FUNCTIONS.has(name)) return name === "bmod" ? "mod" : name;
        if (PLAIN_ARG.has(name)) {
            if (this.src[this.i] !== "{") throw new Unknown(name);
            this.i++;
            return this.seq("}");
        }
        if (name === "mathbb") { const set = this.group(); return SETS[set] ?? set; }
        if (name === "binom") return `C(${this.group()}, ${this.group()})`;
        if (name === "overline") { const x = this.group(); return [...x].length === 1 ? `${x}\u0304` : [...x].map((ch) => `${ch}\u0305`).join(""); }
        if (name === "widehat" || name === "hat") { const x = this.group(); return /^[A-Z]/.test(x) ? `∠${x}` : `${x}\u0302`; }
        if (Object.hasOwn(ACCENTS, name)) return this.group() + ACCENTS[name]!;
        if (name === "xrightarrow") {
            if (this.src[this.i] === "[") { this.i++; this.seq("]"); }
            const label = this.group();
            return label ? ` —(${label})→ ` : "→";
        }
        if (name === "not") {
            const next = this.one();
            const no = ({ "=": "≠", "∈": "∉", "≤": "≰", "≥": "≱", "⊂": "⊄", "≡": "≢" } as Record<string, string>)[next];
            if (!no) throw new Unknown(name);
            return no;
        }
        if (name === "begin") {
            const env = this.group();
            if (!/^(?:cases|aligned|align|gathered)\*?$/.test(env)) throw new Unknown(env);
            return this.seq(`\\end{${env}}`).trim().replace(/(?:;\s*)+$/, "");
        }
        if (!Object.hasOwn(SYMBOLS, name)) throw new Unknown(name);
        const symbol = SYMBOLS[name]!;
        // "\left." chỉ là dấu ngoặc vô hình.
        if ((name === "left" || name === "right") && this.src[this.i] === ".") this.i++;
        // Khoảng trắng sau chữ Hy Lạp chỉ để ngăn tên lệnh ("\pi r" = πr); sau dấu quan hệ thì giữ ("x \le 3").
        if (/^\p{L}$/u.test(symbol) && /^\s+[\p{L}\p{N}]/u.test(this.src.slice(this.i))) this.spaces();
        return symbol;
    }
}

/** Đổi trọn một công thức; có lệnh lạ, ngoặc lệch hay ô trống {{n}} → null. */
export function latexToPlain(latex: string): string | null {
    if (/\{\{\d+\}\}/.test(latex)) return null;
    try {
        const text = new Reader(latex).seq().replace(/\s+/g, " ").replace(/ ;/g, ";").trim();
        return /\{\{\d+\}\}/.test(text) ? null : text;
    } catch (err) {
        if (unreadable(err)) return null;
        throw err;
    }
}

const KNOWN = [...Object.keys(SYMBOLS), ...FUNCTIONS, ...Object.keys(BIG), ...PLAIN_ARG, ...Object.keys(ACCENTS), "frac", "dfrac", "tfrac", "sqrt", "binom", "mathbb", "overline", "widehat", "hat", "xrightarrow", "begin"];
const BARE = new RegExp(`\\\\(?:${KNOWN.join("|")})(?![a-zA-Z])|(?<=[\\p{L}\\p{N})\\]])[\\^](?=\\{)`, "gu");
/** Lệnh LaTeX viết trần giữa câu, không có dấu $ ("\int_0^1 x e^{2x} dx"): đổi từng ký hiệu đổi được, còn lại giữ nguyên. */
export function bareLatexToPlain(raw: string): string {
    // Cận viết trần sau dấu tích phân, dấu ngoặc: "∫_0^1 e^x dx", "[xe^x]_0^1".
    const text = raw.replace(/(?<=[∫∑∏\]])_(?:\{[^{}\n]*\}|-?\p{N}+|\p{L})\^(?:\{[^{}\n]*\}|-?\p{N}+|[\p{L}∞])/gu, (m) => latexToPlain(`∫${m}`)?.slice(1) ?? m);
    let out = "", from = 0;
    BARE.lastIndex = 0;
    for (let m; (m = BARE.exec(text)); ) {
        const reader = new Reader(text);
        // "e^{2x}": đọc như số mũ của một ký hiệu rỗng.
        reader.i = m.index;
        let shown: string;
        try {
            if (m[0] === "^") {
                const inner = new Reader(text);
                inner.i = m.index + 2;
                shown = script(inner.seq("}").trim(), SUPERSCRIPT, "^");
                reader.i = inner.i;
            } else shown = reader.atom();
        } catch (err) {
            if (unreadable(err)) continue;
            throw err;
        }
        if (/\{\{\d+\}\}/.test(text.slice(m.index, reader.i))) continue;
        out += text.slice(from, m.index) + shown;
        from = BARE.lastIndex = reader.i;
    }
    return out + text.slice(from);
}
