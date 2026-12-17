import { describe, expect, it } from "vitest";
import { createDocument } from "../src/kb/index.js";

describe("KB image ingest", () => {
    it("rejects image magic bytes before database writes", async () => {
        const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        await expect(createDocument({ partnerId: 1, title: "image", fileName: "image.png", bytes })).rejects.toThrow("unsupported file type");
    });
});
