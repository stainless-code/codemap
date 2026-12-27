import { Database } from "bun:sqlite";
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
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

const codemap = (state: string, ...args: string[]) =>
  run([
    process.execPath,
    join(src, "index.ts"),
    "--root",
    root,
    "--state-dir",
    state,
    ...args,
  ]);

const KILLED = "killed at the statement";
/** External: Windows reports no signal for a killed process. */
const expectKilled = (update: ReturnType<typeof run>) => {
  expect(update.stdout).toContain(KILLED);
  expect(update.exitCode).not.toBe(0);
};

const killedUpdate = (state: string, statement: string, options: object) =>
  run([
    process.execPath,
    "-e",
    `
    const { writeSync } = await import("node:fs");
    const { bootstrapCodemap } = await import(${JSON.stringify(join(src, "cli/bootstrap-codemap.ts"))});
    const { openDb } = await import(${JSON.stringify(join(src, "db.ts"))});
    const { runCodemapIndex } = await import(${JSON.stringify(join(src, "application/run-index.ts"))});
    await bootstrapCodemap(${JSON.stringify({ root, stateDir: state })});
    const db = openDb();
    const run = db.run.bind(db);
    db.run = (sql, params) => {
      if ([sql, ...(params ?? [])].join(" ").includes(${JSON.stringify(statement)})) {
        writeSync(1, ${JSON.stringify(KILLED)});
        process.kill(process.pid, "SIGKILL");
      }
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
const rowsOf = (stdout: string) => {
  const { target, matches, summary } = JSON.parse(stdout);
  return {
    target,
    nodes: summary.nodes,
    matches: matches.map(({ call: _call, ...row }: { call?: string }) => row),
  };
};
const answersOf = (state: string) =>
  ANSWERS.map((args) => {
    const { exitCode, stdout } = codemap(state, ...args);
    const answer = args[0] === "impact" ? rowsOf(stdout) : stdout;
    return { args, exitCode, answer };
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
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "commit",
      "-qm",
      "init",
    ],
  ]) {
    expect(run(["git", ...args]).exitCode).toBe(0);
  }
  expect(codemap(before, "--full").exitCode).toBe(0);
  writeFileSync(join(before, "config.json"), '{ "autoIndex": false }');
});

describe("an update that is killed", () => {
  const statements = [
    "DELETE FROM symbols",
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
          expectKilled(killedUpdate(state, statement, options));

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

function rows(state: string, sql: string): unknown[] {
  const db = new Database(join(state, "index.db"));
  try {
    return db.query(sql).all();
  } finally {
    db.close();
  }
}

describe("a killed run keeps rows and what the index says about them together", () => {
  it("for --files on a partial index", () => {
    const state = join(makeFolder("codemap-killed-state-"), "state");
    expect(codemap(state, "--files", "src/target.ts").exitCode).toBe(0);
    const paths = "SELECT path FROM files";
    const claim = "SELECT value FROM meta WHERE key = 'index_coverage_files'";
    expect(rows(state, paths)).toEqual([{ path: "src/target.ts" }]);
    const claimed = rows(state, claim);

    expectKilled(
      killedUpdate(state, "index_coverage_files", {
        mode: "files",
        files: ["src/caller.ts"],
        quiet: true,
      }),
    );

    expect(rows(state, paths)).toEqual([{ path: "src/target.ts" }]);
    expect(rows(state, claim)).toEqual(claimed);
    rmSync(join(root, ".codemap"), { recursive: true, force: true });
  }, 60_000);

  it("for a run that only reads the config and the Git history again", () => {
    const state = join(makeFolder("codemap-killed-state-"), "state");
    cpSync(before, state, { recursive: true });
    writeFileSync(
      join(state, "config.json"),
      JSON.stringify({
        autoIndex: false,
        churn: { halfLifeDays: 7 },
        boundaries: [{ name: "a", from_glob: "src/*", to_glob: "lib/*" }],
      }),
    );

    expectKilled(
      killedUpdate(state, "INTO file_churn", {
        mode: "incremental",
        quiet: true,
      }),
    );

    expect(rows(state, "SELECT name FROM boundary_rules")).toEqual([]);
    rmSync(join(root, ".codemap"), { recursive: true, force: true });
  }, 60_000);
});
