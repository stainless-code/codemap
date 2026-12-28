import { describe, expect, it } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

import {
  commitProjectFiles,
  gitRun,
  initGitRepository,
  writeProjectFiles,
} from "../test-helpers/git-repo";
import { tempDirs } from "../test-helpers/temp-dirs";

const makeFolder = tempDirs();
const CLI = join(import.meta.dir, "..", "index.ts");

const gate = {
  name: "No new marks",
  recipe: "find-text",
  params: { text: "MARK" },
  scope: "introduced",
  level: "error",
  max: 0,
};

function project(): string {
  const root = makeFolder("codemap-state-dir-");
  initGitRepository(root);
  commitProjectFiles(root, "base", {
    "codemap.config.json": JSON.stringify({ gates: [gate] }),
    "src/a.ts": "// MARK\nexport const a = 1;\n",
    "src/b.ts": 'import { a } from "./a";\nexport const b = a;\n',
  });
  writeProjectFiles(root, {
    "src/a.ts": "// MARK\nexport const a = (n: number) => n;\n",
  });
  return root;
}

function run(root: string, stateDir: string, ...args: string[]) {
  const start = [CLI, "--root", root, "--state-dir", stateDir];
  const config = ["--config", join(root, "codemap.config.json")];
  const { exitCode, stdout, stderr } = Bun.spawnSync(
    [process.execPath, ...start, ...config, ...args],
    { cwd: root, env: { ...process.env } },
  );
  return { code: exitCode, out: stdout.toString(), err: stderr.toString() };
}

const COMMANDS = {
  changes: ["changes", "--base", "HEAD", "--json"],
  gate: ["gate", "--base", "HEAD", "--json"],
  query:
    "query --json -r large-functions --params min_lines=0 --base HEAD".split(
      " ",
    ),
};
type Command = keyof typeof COMMANDS;

const basesIn = (stateDir: string) =>
  readdirSync(join(stateDir, "audit-cache")).filter((name) =>
    /^v\d/.test(name),
  );

function filesWithMark(root: string, stateDir: string): string[] {
  const { out } = run(root, stateDir, "search", "MARK", "--json");
  const { hits } = JSON.parse(out) as { hits: { file_path: string }[] };
  return hits.map(({ file_path }) => file_path);
}

function expectNothingElseWritten(root: string, stateDir: string): void {
  expect(existsSync(join(root, ".codemap"))).toBe(false);
  expect(filesWithMark(root, stateDir)).toEqual([
    "src/a.ts",
    "codemap.config.json",
  ]);
}

const OUTSIDE =
  /The state directory must be inside the repository.* is outside of it/;

describe("the index of the base is in the folder of --state-dir", () => {
  it.each(Object.keys(COMMANDS) as Command[])("for %s", (command) => {
    const root = project();
    const usual = run(root, ".codemap", ...COMMANDS[command]);
    expect(usual.code, usual.err).toBe(0);
    gitRun(root, "clean", "-fdxq");

    const { code, out, err } = run(root, ".st", ...COMMANDS[command]);
    expect(code, err).toBe(0);
    expect(JSON.parse(out)).toEqual(JSON.parse(usual.out));
    expect(basesIn(join(root, ".st"))).toHaveLength(1);
    expectNothingElseWritten(root, ".st");
  });

  it("for a gate that needs more files than the base before it", () => {
    const root = project();
    writeProjectFiles(root, { "codemap.config.json": "{}" });
    run(root, ".st", ...COMMANDS.changes);
    gitRun(root, "checkout", "-q", "codemap.config.json");

    const { code, err } = run(root, ".st", ...COMMANDS.gate);
    expect(code, err).toBe(0);
    expect(basesIn(join(root, ".st"))).toHaveLength(1);
    expectNothingElseWritten(root, ".st");
  });

  it("also outside of the project", () => {
    const root = project();
    const outside = makeFolder("codemap-state-outside-");
    const usual = run(root, ".st", ...COMMANDS.changes);
    gitRun(root, "clean", "-fdxq");

    const { code, out, err } = run(root, outside, ...COMMANDS.changes);
    expect(code, err).toBe(0);
    const answer = JSON.parse(out);
    expect(answer.unknown.settings).toMatch(OUTSIDE);
    answer.unknown.settings = null;
    expect(answer).toEqual({
      ...JSON.parse(usual.out),
      changed_settings: null,
    });
    expect(basesIn(outside)).toHaveLength(1);
    expectNothingElseWritten(root, outside);
  });

  it.each(["gate", "query"] as const)(
    "but %s says that a folder outside of the repository has no base",
    (command) => {
      const root = project();
      const outside = makeFolder("codemap-state-outside-");
      const { code, out } = run(root, outside, ...COMMANDS[command]);
      expect(code).not.toBe(0);
      expect(JSON.parse(out).error).toMatch(OUTSIDE);
      expectNothingElseWritten(root, outside);
    },
  );
});

describe.each([".codemap", "tools/state"])(
  "a state folder %s that no .gitignore of the project names",
  (stateDir) => {
    const answers = (root: string) => {
      const args = ["affected", "--json", "--with-summary"];
      const { answer } = JSON.parse(run(root, stateDir, ...args).out);
      const { files } = JSON.parse(
        run(root, stateDir, ...COMMANDS.changes).out,
      );
      const query = ["query", "--json", "--changed-since", "HEAD"];
      const sql = "SELECT '.codemap/.gitignore' AS path";
      return {
        affected: answer,
        changes: files.changed,
        query: JSON.parse(run(root, stateDir, ...query, sql).out).length,
      };
    };

    it("is no change of the project, but an edited recipe in it is", () => {
      const root = makeFolder("codemap-own-files-");
      initGitRepository(root);
      commitProjectFiles(root, "base", {
        "codemap.config.json": "{}",
        "u.ts": "export const u = 1;\n",
        "u.test.ts": 'import { u } from "./u";\nu;\n',
      });
      run(root, stateDir);
      expect(existsSync(join(root, stateDir, ".gitignore"))).toBe(true);
      expect(answers(root)).toEqual({
        affected: "No file has changed, so there is no test file to list.",
        changes: 0,
        query: 0,
      });

      writeProjectFiles(root, { "u.ts": "export const u = 2;\n" });
      expect(answers(root)).toMatchObject({
        affected: expect.stringContaining("1 test file imports `u.ts`,"),
        changes: 1,
      });

      writeProjectFiles(root, {
        [`${stateDir}/recipes/one.sql`]: "SELECT 1\n",
      });
      expect(answers(root)).toMatchObject({
        affected: expect.stringContaining("one of the 2 changed files"),
        changes: 2,
      });
    });
  },
);
