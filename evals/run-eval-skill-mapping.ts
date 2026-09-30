/** Live golden eval for AI Insights A3. Run with live LLM credentials. */
import "dotenv/config";
import { readFileSync } from "node:fs";
import { suggestSkillMappings, type SkillMappingRequestT } from "../src/evaluation/skill-mapping.js";

interface Case {
    id: string;
    input: SkillMappingRequestT;
    expect: Record<string, string>;
}

const cases = readFileSync(new URL("./skill-mapping.golden.jsonl", import.meta.url), "utf8")
    .split("\n").filter(Boolean).map((line) => JSON.parse(line) as Case);
let passed = 0;
for (const c of cases) {
    const result = await suggestSkillMappings(c.input);
    const actual = Object.fromEntries(result.suggestions.map((s) => [String(s.section_id), s.skill_key]));
    const failures = Object.entries(c.expect)
        .filter(([id, key]) => actual[id] !== key)
        .map(([id, key]) => `${id}: expected ${key}, got ${actual[id]}`);
    if (!failures.length) passed++;
    console.log(`${failures.length ? "✗" : "✓"} ${c.id}${failures.length ? ` — ${failures.join("; ")}` : ""}`);
}
console.log(`\nPASS ${passed}/${cases.length}`);
process.exit(passed === cases.length ? 0 : 1);
