import { beforeAll, describe, expect, it } from "bun:test";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { fixtureGitEnv } from "../test-helpers/git-env";
import { tempDirs } from "../test-helpers/temp-dirs";

const src = join(import.meta.dir, "..");
const makeFolder = tempDirs();

let root: string;
let before: string;

function run(command: string[]) {
  const result = Bun.spawnSync(command, {
    cwd: root,
    env: fixtureGitEnv(),
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode,
    signal: result.signalCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

const codemap = (state: string, ...args: string[]) =>
  run([
    process.execPath,
    join(src, "index.ts"),
    ...["--root", root, "--state-dir", state, ...args],
  ]);

/** An update that dies at its first statement with this text. */
const killedUpdate = (state: string, statement: string, options: object) =>
  run([
    process.execPath,
    "-e",
    `
    const { bootstrapCodemap } = await import(${JSON.stringify(join(src, "cli/bootstrap-codemap.ts"))});
    const { openDb } = await import(${JSON.stringify(join(src, "db.ts"))});
    const { runCodemapIndex } = await import(${JSON.stringify(join(src, "application/run-index.ts"))});
    await bootstrapCodemap(${JSON.stringify({ root, stateDir: state })});
    const db = openDb();
    const run = db.run.bind(db);
    db.run = (sql, params) => {
      if (sql.includes(${JSON.stringify(statement)})) process.kill(process.pid, "SIGKILL");
      run(sql, params);
    };
    await runCodemapIndex(db, ${JSON.stringify(options)});
    `,
  ]);

const write = (path: string, text: string) =>
  writeFileSync(join(root, path), text);

const ANSWERS = [
  ["show", "caller", "--json"],
  ["impact", "target", "--direction", "up", "--json"],
  ["query", "--json", "--no-auto-index", "--recipe", "fan-in"],
];
const answersOf = (state: string) =>
  ANSWERS.map((args) => {
    const { exitCode, stdout } = codemap(state, ...args);
    return { args, exitCode, stdout };
  });

beforeAll(() => {
  const folder = makeFolder("codemap-killed-update-");
  root = join(folder, "project");
  before = join(folder, "before");
  mkdirSync(join(root, "src"), { recursive: true });
  write("src/target.ts", "export function target() {}\n");
  write(
    "src/caller.ts",
    'import { target } from "./target";\nexport function caller() {\n  target();\n}\n',
  );
  for (const args of [
    ["init", "-q"],
    ["add", "-A"],
    [
      ...["-c", "user.name=t", "-c", "user.email=t@example.com"],
      ...["commit", "-qm", "init"],
    ],
  ]) {
    expect(run(["git", ...args]).exitCode).toBe(0);
  }
  expect(codemap(before, "--full").exitCode).toBe(0);
  writeFileSync(join(before, "config.json"), '{ "autoIndex": false }');
});

describe("an update that is killed", () => {
  const statements = [
    "DELETE FROM files",
    "INSERT INTO symbols",
    "INSERT INTO bindings",
    "UPDATE calls",
    "INTO file_churn",
  ];
  for (const options of [
    { mode: "incremental", quiet: true },
    { mode: "files", files: ["src/caller.ts"], quiet: true },
  ]) {
    it.each(statements)(
      `leaves the previous index (${options.mode}, at \`%s\`)`,
      (statement) => {
        const expected = answersOf(before);
        const state = join(makeFolder("codemap-killed-state-"), "state");
        cpSync(before, state, { recursive: true });
        write(
          "src/caller.ts",
          'import { target } from "./target";\n\nexport function caller() {\n  return target();\n}\nexport const added = target;\n',
        );
        try {
          expect(killedUpdate(state, statement, options).signal).toBe(
            "SIGKILL",
          );

          expect(answersOf(state)).toEqual(expected);

          const next = codemap(state);
          expect(next.stdout).toContain("Incremental: 1 changed, 0 deleted");
          const fresh = join(state, "..", "fresh");
          expect(codemap(fresh, "--full").exitCode).toBe(0);
          expect(answersOf(state)).toEqual(answersOf(fresh));
        } finally {
          run(["git", "checkout", "-q", "--", "."]);
          rmSync(join(root, ".codemap"), { recursive: true, force: true });
        }
      },
      60_000,
    );
  }
});
