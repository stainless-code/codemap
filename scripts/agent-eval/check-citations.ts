import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const REPO_ROOT = join(import.meta.dir, "../..");
const CLI = join(REPO_ROOT, "src/index.ts");
const REPORT = "REPORT.md";
const SURFACE = "surface.json";

interface VerifyOutput {
  ok?: boolean;
  counts?: { total: number; valid: number; stale: number; unknown: number };
  error?: string;
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function usage(): never {
  console.error("usage: check-citations.ts <project-dir>");
  process.exit(2);
}

const args = process.argv.slice(2);
if (args.length !== 1 || args[0] === "") usage();
const projectDir = resolve(args[0]!);
if (!existsSync(projectDir) || !statSync(projectDir).isDirectory()) usage();

const reportPath = join(projectDir, REPORT);
const surfacePath = join(projectDir, SURFACE);
if (!existsSync(reportPath))
  fail(`no report: ${REPORT} was not found in ${projectDir}.`);
if (!existsSync(surfacePath))
  fail(`no surface: ${SURFACE} was not found in ${projectDir}.`);
for (const name of ["config.ts", "config.js"]) {
  if (existsSync(join(projectDir, ".codemap", name)))
    fail(`verify was not run: .codemap/${name} could run code of the agent.`);
}

const result = spawnSync(
  process.execPath,
  [
    CLI,
    "--root",
    projectDir,
    "verify",
    "--surface",
    surfacePath,
    "--doc",
    reportPath,
    "--json",
  ],
  { encoding: "utf8" },
);
if (result.error !== undefined)
  fail(`verify could not run: ${result.error.message}.`);

const stdout = result.stdout.trim();
let output: VerifyOutput | undefined;
try {
  output = JSON.parse(stdout) as VerifyOutput;
} catch {
  output = undefined;
}

const counts = output?.counts;
if (
  result.status === 0 &&
  output?.ok === true &&
  counts !== undefined &&
  counts.total > 0
) {
  console.log(`ok: ${counts.total} citation(s) valid.`);
} else if (result.status === 1 && counts !== undefined) {
  fail(
    `${counts.stale + counts.unknown} of ${counts.total} citation(s) failed: ${counts.stale} stale, ${counts.unknown} unknown.`,
  );
} else if (
  result.status === 2 &&
  typeof output?.error === "string" &&
  output.error.includes("no citation tokens")
) {
  fail(`no citation in ${REPORT}.`);
} else {
  const detail = (
    [output?.error, result.stderr.trim(), stdout].find(
      (text) => text !== undefined && text !== "",
    ) ?? `exit ${result.status}`
  )
    .replace(/\s+/g, " ")
    .trim()
    .replace(/(?<=\.) [A-Z`].*$/, "");
  fail(`verify could not run: ${detail}`);
}
