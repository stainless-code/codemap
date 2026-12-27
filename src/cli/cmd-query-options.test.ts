import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { deterministicGitEnv } from "../test-helpers/git-repo";
import { writeTextProject } from "../test-helpers/text-project";
import { parseQueryRest, printQueryCmdHelp } from "./cmd-query";

const CLI = join(import.meta.dir, "../index.ts");
const SQL = "SELECT path FROM files ORDER BY path";
const HITS = "SELECT file_path FROM hits ORDER BY file_path";

const OPTIONS: [options: string[], sql: string][] = [
  [["--json"], SQL],
  [["--ci"], SQL],
  [["--format", "sarif"], SQL],
  [["--format=json"], SQL],
  [["--format", "badge", "--badge-style", "json"], SQL],
  [["--summary"], SQL],
  [["--changed-since", "HEAD"], SQL],
  [["--group-by", "directory"], SQL],
  [["--with-row-keys", "--json"], SQL],
  [["--no-auto-index"], SQL],
  [["--ephemeral"], SQL],
  [["--surface", ".codemap/audit-cache/surface.json"], SQL],
  [["--save-baseline", "files"], SQL],
  [["--baseline=files"], SQL],
  [["--save-baseline"], SQL],
  [["--baseline"], SQL],
  [["--recipe", "fan-in", "--save-baseline"], SQL],
  [["--recipe", "fan-in", "--baseline"], SQL],
  [["--text", "localStorage"], HITS],
  [["--text", "LOCALSTORAGE", "-i"], HITS],
  [["--text", "local\\w+", "--regex", "-w"], HITS],
  [["--text", "localStorage", "--in", "src/data"], HITS],
  [["--position"], SQL],
  [["--base", "HEAD"], SQL],
  [["--params", "a=b"], SQL],
  [["--recipe", "fan-in"], SQL],
  [["-r", "fan-in"], SQL],
  [["--recipe", "fan-in", "--print-plan"], SQL],
  [["--print-sql", "fan-in"], SQL],
  [["--baselines"], SQL],
  [["--drop-baseline", "files"], SQL],
  [["--help"], SQL],
  [["-h"], SQL],
  [["--nonsense"], SQL],
  [["--json=yes"], SQL],
];

let root: string;

function query(...args: string[]) {
  const { stdout, stderr, status } = spawnSync(
    process.execPath,
    [CLI, "query", ...args],
    { cwd: root, encoding: "utf8", env: deterministicGitEnv() },
  );
  return { stdout, stderr: stderr.replace(/\d+(\.\d+)? ?ms/g, "N ms"), status };
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "codemap-query-options-"));
  writeTextProject(root);
  expect(query(SQL).status).toBe(0);
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("an option after the SQL is the same as before it", () => {
  test.each(OPTIONS)("%p", (options, sql) => {
    expect(parseQueryRest(["query", sql, ...options])).toEqual(
      parseQueryRest(["query", ...options, sql]),
    );
    expect(query(sql, ...options)).toEqual(query(...options, sql));
  });

  test("for every option in the help", () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    printQueryCmdHelp();
    const help = String(log.mock.calls[0]?.[0]);
    log.mockRestore();
    const flags = [...help.matchAll(/^ {2}(-.*?)(?: {2,}|$)/gm)].flatMap(
      ([, names = ""]) => names.match(/(?<![\w-])--?[a-z][a-z-]*/g) ?? [],
    );
    const tried = new Set(
      OPTIONS.flatMap(([options]) => options.map((o) => o.split("=")[0])),
    );
    expect(flags.length).toBeGreaterThan(25);
    expect(flags.filter((flag) => !tried.has(flag))).toEqual([]);
  });
});

test("--ci after the SQL fails when there are rows", () => {
  const { stdout, status } = query(SQL, "--ci");
  expect(status).toBe(1);
  expect(JSON.parse(stdout).version).toBe("2.1.0");
});

test.each([
  [["--nonsense"], 'unknown option "--nonsense"'],
  [["--json=yes"], 'unknown option "--json=yes"'],
  [["-x"], 'unknown option "-x"'],
  [["SELECT 2"], "Put the whole SQL in quotes"],
])("%p next to the SQL is an error", (extra, message) => {
  for (const args of [
    [SQL, ...extra],
    [...extra, SQL],
  ]) {
    const { stdout, stderr, status } = query(...args);
    expect(stderr).toContain(message);
    expect(stdout).toBe("");
    expect(status).toBe(1);
  }
});

test.each(["--save-baseline", "--baseline"])(
  "%s doesn't take the SQL for its name",
  (flag) => {
    expect(parseQueryRest(["query", flag, SQL])).toEqual({
      kind: "error",
      message: expect.stringContaining(`"${flag}" needs an explicit name`),
    });
    expect(parseQueryRest(["query", "-r", "fan-in", flag, SQL])).toEqual({
      kind: "error",
      message: `codemap: --recipe does not take a SQL string; remove "${SQL}".`,
    });
  },
);

test.each(["--save-baseline=a b", "--baseline=a b"])("refuses %p", (option) => {
  expect(parseQueryRest(["query", option, SQL])).toEqual({
    kind: "error",
    message: `codemap: "${option}" has a space in the name of the baseline. Use a name without spaces.`,
  });
});

test("an unknown option with a space in it says how to pass SQL", () => {
  expect(parseQueryRest(["query", "-- all files SELECT 1"])).toEqual({
    kind: "error",
    message:
      'codemap: unknown option "-- all files SELECT 1". To pass it as SQL: codemap query -- "<SQL>". The SQL after a "--" comment starts on a new line.',
  });
});

test("SQL without quotes names the first word that is too much", () => {
  expect(parseQueryRest(["query", "SELECT", "path", "FROM", "files"])).toEqual({
    kind: "error",
    message:
      'codemap: unexpected argument "path". Put the whole SQL in quotes: codemap query "<SQL>".',
  });
});

test("SQL can start with a comment", () => {
  const sql = `-- all files\n${SQL}`;
  const plain = query("--json", SQL);
  expect(query(sql, "--json")).toEqual(plain);
  expect(query("--json", sql)).toEqual(plain);
  expect(query("--json", "--", sql)).toEqual(plain);
});

test("nothing after -- is an option", () => {
  expect(query("--json", "--", SQL)).toEqual(query("--json", SQL));
  expect(parseQueryRest(["query", "--", SQL, "--ci"])).toEqual({
    kind: "error",
    message:
      'codemap: unexpected argument "--ci". Put the whole SQL in quotes: codemap query "<SQL>".',
  });
});
