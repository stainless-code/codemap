import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  createProjects,
  hasLinks,
  runCodemap as run,
} from "./test-helpers/project-steps";
import type { Answer, Step } from "./test-helpers/project-steps";

interface ProjectCase {
  name: string;
  projectFolder?: string;
  hasNoGit?: boolean;
  steps: Step[];
  args: string[];
  queries?: string[][];
  is?: Result;
}

interface Result {
  code: number | null;
  says: string[];
  rows: unknown;
  answers: Answer[];
}

// External: the words depend on the version of Git.
const REASON_OF_GIT = /git log failed \(fatal[^]*?\[<file>\.\.\.\]'\)/;

const FOLDER = join(import.meta.dir, "../rust/apps/codemap/tests");
const FILE = join(FOLDER, "projects.json");
const ROWS = readFileSync(join(FOLDER, "rows.sql"), "utf8");
const cases = JSON.parse(readFileSync(FILE, "utf8")) as ProjectCase[];
const { makeProject, applyStep } = createProjects();

function prepare({ name, projectFolder, hasNoGit, steps }: ProjectCase) {
  const top = makeProject(name, { hasNoGit });
  for (const step of steps) applyStep(top, step);
  return join(top, projectFolder ?? "");
}

function index(one: ProjectCase): Result {
  const root = prepare(one);
  const { code, out, err } = run(root, one.args);
  const beforeCounts = out.split("\n\n  Codemap (full")[0]!;
  const says = `${beforeCounts}\n${err}`
    .replaceAll(root, "<root>")
    .replace(REASON_OF_GIT, "git log failed")
    .split("\n")
    .filter((line) => line.trim() !== "");
  const answer = run(root, ["query", "--no-auto-index", "--json", ROWS]);
  const answers = (one.queries ?? []).map((query) =>
    run(root, ["query", "--no-auto-index", ...query]),
  );
  return { code, says, rows: JSON.parse(answer.out), answers };
}

if (process.env["UPDATE_CASES"]) {
  for (const one of cases) one.is = index(one);
  writeFileSync(FILE, `${JSON.stringify(cases, null, 2)}\n`);
}

test.each(cases)(
  "the Rust version has to index the same: $name",
  (one) => {
    if (process.platform === "win32" && hasLinks(one.steps)) {
      return;
    }
    expect(index(one)).toEqual(one.is!);
  },
  30_000,
);
