import { expect, it } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { text } from "node:stream/consumers";

import { tempDirs } from "../test-helpers/temp-dirs";

const makeDir = tempDirs();
const GATES = JSON.stringify({
  status: "fail",
  gates: [
    {
      name: "New files",
      status: "fail",
      level: "error",
      max: 0,
      count: 1,
      rows: [{ path: "src/new.ts" }],
    },
  ],
});
const ERROR = JSON.stringify({ error: "no index" });

function prComment(args: string[], input = "") {
  const cwd = makeDir("codemap-pr-comment-");
  writeFileSync(join(cwd, "gates.json"), GATES);
  writeFileSync(join(cwd, "text.json"), "no JSON");
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [join(import.meta.dir, "../index.ts"), "pr-comment", ...args],
    { cwd, input, encoding: "utf8" },
  );
  return { status, stdout, stderr };
}

it("writes one comment from files and stdin", () => {
  const { status, stdout } = prComment(["gates.json", "-"], ERROR);
  expect(status).toBe(0);
  expect(stdout.match(/^## .+$/gm)).toEqual([
    "## codemap gates",
    "## codemap could not finish",
  ]);
  expect(stdout).toContain("- `src/new.ts`");
});

const DIST = join(import.meta.dir, "../../dist/index.mjs");

it.skipIf(!existsSync(DIST) || Bun.which("node") === null)(
  "waits in Node for a report that comes late",
  async () => {
    const child = spawn("node", [DIST, "pr-comment", "-"]);
    setTimeout(() => child.stdin.end(GATES), 1500);
    const [stdout, stderr] = await Promise.all([
      text(child.stdout),
      text(child.stderr),
    ]);
    expect(stderr).toBe("");
    expect(stdout).toContain("- `src/new.ts`");
  },
);

it("prints the comment and whether it is empty with --json", () => {
  const { stdout } = prComment(["--json", "gates.json"]);
  expect(JSON.parse(stdout)).toEqual({
    markdown: expect.stringContaining("## codemap gates"),
    is_empty: false,
  });
});

it.each([
  [[], "name at least one report"],
  [["missing.json"], "missing.json"],
  [["text.json"], "text.json isn't valid JSON"],
  [["-"], "stdin isn't valid JSON"],
  [["--shape", "sarif", "gates.json"], "--shape"],
])("says what is wrong with %p", (args, message) => {
  const { status, stdout, stderr } = prComment(args);
  expect(status).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).toStartWith("codemap pr-comment: ");
  expect(stderr).toContain(message);
});
