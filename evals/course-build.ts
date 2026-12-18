import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Value } from "@sinclair/typebox/value";
import { checkCourse, collectNeedsReview, type Problem } from "../src/course-build/check.js";
import { auditCourse, formatAuditReport, loadImportDir, loadProdBackup, parseKhoi1 } from "../src/course-build/audit.js";
import { Course, CourseSpec, type Course as CourseT, type CourseSpec as CourseSpecT } from "../src/course-build/schema.js";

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
    if (command === "audit") {
        const option = (name: string) => {
            const index = process.argv.indexOf(name, 3);
            return index < 0 ? undefined : process.argv[index + 1];
        };
        const importDir = option("--import");
        const prodIndex = process.argv.indexOf("--prod", 3);
        const khoi1File = option("--khoi1");
        const outFile = option("--out");
        const toolOption = option("--tool");
        const tool = toolOption === "scratchjr" ? "SCRATCHJR" : toolOption === "scratch3" || toolOption === undefined ? "SCRATCH3" : fail("--tool must be scratch3 or scratchjr");
        if (!!importDir === (prodIndex >= 0)) fail("Use exactly one of --import <dir> or --prod <tree.json> <activities.json>");
        if (prodIndex >= 0 && tool !== "SCRATCH3") fail("--prod backups use the SCRATCH3 tool");
        const course = importDir
            ? loadImportDir(importDir, tool)
            : loadProdBackup(process.argv[prodIndex + 1] ?? fail("--prod requires a tree file"), process.argv[prodIndex + 2] ?? fail("--prod requires an activities file"));
        if (khoi1File) {
            const settings = parseKhoi1(readFileSync(path.resolve(khoi1File), "utf8"));
            course.ageMax = settings.ageMax;
            course.maxNewPerLesson = settings.maxNewPerLesson;
            course.desiredLessons = settings.desiredLessons;
            course.knownErrors = settings.knownErrors;
        }
        const problems = auditCourse(course);
        const report = formatAuditReport(course, problems);
        if (outFile) writeFileSync(path.resolve(outFile), report);
        else process.stdout.write(report);
        const warnings = problems.filter((problem) => problem.code === "UNTAUGHT_OPTION_WARNING").length;
        const errors = problems.length - warnings;
        console.log(`${errors} problem(s), ${warnings} warning(s)${outFile ? `; report: ${path.resolve(outFile)}` : ""}`);
        if (errors) process.exitCode = 1;
        return;
    }
    if (command === "build" && file) {
        const { buildCourse } = await import("../src/course-build/pipeline.js");
        const { costUsd } = await import("../src/llm/cost.js");
        const raw = readJson(file);
        const toolOption = args.indexOf("--tool");
        if (toolOption >= 0) {
            const value = args[toolOption + 1];
            if (value !== "scratch3" && value !== "scratchjr") fail("--tool must be scratch3 or scratchjr");
            if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("Invalid CourseSpec JSON");
            (raw as Record<string, unknown>).tool = value === "scratchjr" ? "SCRATCHJR" : "SCRATCH3";
        }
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
    fail("Usage: npx tsx evals/course-build.ts build <spec.json> [--tool scratch3|scratchjr] [--out course.json] | check <course.json> | audit (--import <dir> | --prod <tree.json> <activities.json>) [--tool scratch3|scratchjr] [--khoi1 <file>] [--out report.md]");
}

main().catch((error: unknown) => {
    console.error((error as Error).message);
    process.exitCode = 1;
});
