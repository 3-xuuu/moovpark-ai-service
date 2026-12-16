import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Value } from "@sinclair/typebox/value";
import { checkCourse, collectNeedsReview, type Problem } from "../src/course-build/check.js";
import { buildCourse } from "../src/course-build/pipeline.js";
import { Course, CourseSpec, type Course as CourseT, type CourseSpec as CourseSpecT } from "../src/course-build/schema.js";
import { costUsd } from "../src/llm/cost.js";

const fail = (message: string): never => { throw new Error(message); };
const readJson = (file: string): unknown => JSON.parse(readFileSync(path.resolve(file), "utf8"));
const printProblems = (problems: Problem[]) => {
    if (!problems.length) return console.log("Problems: none");
    const groups = new Map<string, Problem[]>();
    for (const problem of problems) groups.set(problem.code, [...(groups.get(problem.code) ?? []), problem]);
    for (const [code, items] of groups) {
        console.log(`${code} (${items.length})`);
        for (const item of items) console.log(`  ${item.where}: ${item.message}`);
    }
};

async function main() {
    const [command, file, ...args] = process.argv.slice(2);
    if (command === "build" && file) {
        const raw = readJson(file);
        if (!Value.Check(CourseSpec, raw)) fail("Invalid CourseSpec JSON");
        const result = await buildCourse(raw as CourseSpecT);
        if (!Value.Check(Course, result.course)) fail("The assembled course does not match the Course schema");
        const outArg = args.indexOf("--out");
        const target = outArg >= 0 ? args[outArg + 1] : path.resolve(path.dirname(path.resolve(file)), "course.json");
        if (!target) fail("--out requires a file path");
        writeFileSync(path.resolve(target), `${JSON.stringify(result.course, null, 2)}\n`);
        console.log(`Wrote ${path.resolve(target)}`);
        printProblems(result.problems);
        console.log(`Needs review: ${result.course.needs_review.length ? result.course.needs_review.join("; ") : "none"}`);
        console.log(`Publishable: ${result.course.publishable ? "yes" : "no"}`);
        console.log(`Calls: ${result.usage.calls}; tokens: ${result.usage.promptTokens} prompt + ${result.usage.completionTokens} completion; cost: ${(costUsd({ promptTokens: result.usage.promptTokens, cachedTokens: 0, completionTokens: result.usage.completionTokens }, result.usage.model) * 26000).toFixed(2)} VND`);
        return;
    }
    if (command === "check" && file) {
        const course = readJson(file);
        if (!Value.Check(Course, course)) fail("Invalid Course JSON");
        const problems = checkCourse(course as CourseT);
        printProblems(problems);
        const review = collectNeedsReview(course);
        console.log(`Needs review: ${review.length ? review.join("; ") : "none"}`);
        if (problems.length) process.exitCode = 1;
        return;
    }
    fail("Usage: npx tsx evals/course-build.ts build <spec.json> [--out course.json] | check <course.json>");
}

main().catch((error: unknown) => {
    console.error((error as Error).message);
    process.exitCode = 1;
});
