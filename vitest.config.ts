import { defineConfig } from "vitest/config";

export default defineConfig({
    test: {
        setupFiles: ["test/setup.ts"],
        // Chạy tuần tự 1 file 1 lúc: contract test dùng chung DB test (setup drop schema).
        fileParallelism: false,
        testTimeout: 15_000,
        hookTimeout: 30_000,
    },
});
