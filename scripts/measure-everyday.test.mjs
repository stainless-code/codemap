import { afterEach, beforeEach, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dirname, "measure-full-index.ts");
const CODEMAP = join(import.meta.dirname, "../src/index.ts");
const DIST = join(import.meta.dirname, "../dist/index.mjs");

let folder = "";
let commit = "";

function git(cwd, ...args) {
  const result = spawnSync(
    "git",
    ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args],
    { cwd, encoding: "utf8" },
  );
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
}

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "codemap-everyday-test-"));
  const origin = join(folder, "origin");
  mkdirSync(join(origin, "src"), { recursive: true });
  const write = (name, text) => writeFileSync(join(origin, "src", name), text);
  write("greet.ts", "// one\nexport function greetPerson() {}\n");
  for (let i = 0; i < 5; i++) {
    write(
      `caller-${i}.ts`,
      `import { greetPerson } from "./greet";\nexport function caller${i}() {\n  greetPerson();\n}\n`,
    );
  }
  git(origin, "init", "-q");
  git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
  git(origin, "add", ".");
  git(origin, "commit", "-q", "-m", "first");
  commit = git(origin, "rev-parse", "HEAD");
});

afterEach(() => {
  rmSync(folder, { recursive: true, force: true });
});

function build(shortcut = "") {
  const file = join(folder, "codemap.mjs");
  writeFileSync(
    file,
    `import { spawnSync } from "node:child_process";
const args = process.argv.slice(2);
const command = args.slice(4);
${shortcut}
const { status } = spawnSync("bun", [${JSON.stringify(CODEMAP)}, ...args], { stdio: "inherit" });
process.exit(status ?? 1);
`,
  );
  return file;
}

function runTiny(args, answers = {}) {
  const set = join(folder, "repositories.json");
  writeFileSync(
    set,
    JSON.stringify({
      tiny: {
        url: join(folder, "origin"),
        commit,
        everyday: {
          symbol: "greetPerson",
          file: "src/greet.ts",
          line: 2,
          imported: { file: "src/greet.ts", by: 5 },
          edits: "src",
          ...answers,
        },
      },
    }),
  );
  const out = join(folder, "result.json");
  const result = spawnSync(
    "bun",
    [SCRIPT, "tiny", "--runs", "1", "--out", out, ...args],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        TMPDIR: folder,
        TEMP: folder,
        CODEMAP_MEASURE_REPOSITORIES: set,
      },
    },
  );
  const clone = join(folder, "codemap-measure/repositories/tiny");
  expect(git(clone, "status", "--porcelain")).toBe("");
  expect(git(clone, "rev-parse", "HEAD")).toBe(commit);
  return {
    ...result,
    runs: existsSync(out) ? JSON.parse(readFileSync(out, "utf8")).runs : [],
  };
}

function measure(entry, answers) {
  const result = runTiny(["--everyday", "--build", entry], answers);
  return { ...result, run: result.runs[0] };
}

it("measures every job and leaves the clone clean", () => {
  const { status, stderr, run } = measure(build());

  expect(stderr).toContain("ok");
  expect(status).toBe(0);
  expect(Object.keys(run.jobs)).toEqual([
    "First lookup without an index, recipe",
    "First lookup without an index, `show`",
    "Full index with clones",
    "Full index",
    "CLI: symbol lookup",
    "CLI: impact",
    "CLI: recipe over all files",
    "MCP: start to first answer, with an index",
    "MCP: symbol lookup",
    "MCP: impact",
    "MCP: recipe over all files",
    "Update after 1 edited file",
    "First query after a commit",
    "Update after 5 edited files",
    "First `gate --base`, 5 edited files",
    "Second `gate --base`, 5 edited files",
    "MCP: start to first answer, without an index",
  ]);
  for (const cost of Object.values(run.jobs)) {
    expect(cost.ms).toBeGreaterThan(0);
    if (process.platform !== "win32") {
      expect(cost.peak_memory_bytes).toBeGreaterThan(20 * 1024 * 1024);
    }
  }
}, 120_000);

it.each([
  ["a lookup", { line: 3 }, "First lookup without an index, `show`"],
  [
    "a recipe",
    { imported: { file: "src/greet.ts", by: 6 } },
    "CLI: recipe over all files",
  ],
])(
  "fails the run when the answer of %s is wrong",
  (_, answers, job) => {
    const { status, stdout, run } = measure(build(), answers);

    expect(status).toBe(1);
    expect(run.failure).toMatchObject({ reason: "wrong answer", job });
    expect(stdout).toContain(`wrong answer, job: ${job}`);
  },
  120_000,
);

it.each([
  [
    "an impact answer misses a caller",
    `if (command[0] === "impact") {
  console.log(JSON.stringify({ matches: [{ file_path: "src/caller-0.ts" }] }));
  process.exit(0);
}`,
    "CLI: impact",
  ],
  [
    "an update only says that it ran",
    `if (command.length === 0) {
  console.log("Incremental: 1 changed, 0 deleted");
  process.exit(0);
}`,
    "Update after 1 edited file",
  ],
])(
  "fails the run when %s",
  (_, shortcut, job) => {
    const { status, run } = measure(build(shortcut));

    expect(status).toBe(1);
    expect(run.failure).toMatchObject({ reason: "wrong answer", job });
  },
  120_000,
);

it("refuses a folder, because it knows no answers for it", () => {
  const result = spawnSync("bun", [SCRIPT, folder, "--everyday"], {
    encoding: "utf8",
  });

  expect(result.status).toBe(2);
  expect(result.stderr).toContain("need a repository of the set");
});

it.skipIf(!existsSync(DIST))(
  "measures again and then fails the check when a job got worse",
  () => {
    const head = git(import.meta.dirname, "rev-parse", "HEAD");
    const base = join(folder, "codemap-measure/builds", head, "dist");
    mkdirSync(base, { recursive: true });
    writeFileSync(
      join(base, "index.mjs"),
      `import { spawnSync } from "node:child_process";
const args = process.argv.slice(2);
if (args[4] === "show") {
  console.log(JSON.stringify([{ file_path: "src/greet.ts", line_start: 2 }]));
  process.exit(0);
}
const { status } = spawnSync("node", [${JSON.stringify(DIST)}, ...args], { stdio: "inherit" });
process.exit(status ?? 1);
`,
    );

    const { status, stdout, runs } = runTiny(["--check", "HEAD"]);

    expect(status).toBe(1);
    expect(stdout).toMatch(
      /tiny, CLI: symbol lookup: [\d.]+ % more CPU time than \w{8} \(limit 5 %\)\. If this is wanted/,
    );
    expect(runs).toHaveLength(4);
    expect(stdout).toContain("| Full index | peak memory |");
    expect(Object.keys(runs[0].jobs)).toEqual([
      "Full index",
      "CLI: symbol lookup",
      "CLI: impact",
      "CLI: recipe over all files",
      "Update after 1 edited file",
      "Update after 5 edited files",
      "First `gate --base`, 5 edited files",
      "Second `gate --base`, 5 edited files",
    ]);
  },
  120_000,
);
