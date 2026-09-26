// ESLint 10 flat config. `npm run lint` từng hỏng từ Phase 0 vì không có file này (và chưa cài eslint)
// — review AI 2026-09-25 P2-12. Chỉ bật bộ recommended (không type-checked) để lint nhanh; kiểu đã do
// `npm run typecheck` (tsc strict) lo.
import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
    { ignores: ["dist/**", "node_modules/**", "drizzle/**"] },
    js.configs.recommended,
    ...tseslint.configs.recommended,
    {
        languageOptions: { ecmaVersion: 2023, sourceType: "module" },
        rules: {
            // `_x` = cố ý bỏ qua (tham số callback, destructure).
            "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrors: "none" }],
        },
    },
);
