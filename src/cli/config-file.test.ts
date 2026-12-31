import { describe, expect, it } from "bun:test";
import { readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

import {
  commitProjectFiles,
  gitRun,
  initGitRepository,
} from "../test-helpers/git-repo";
import { tempDirs } from "../test-helpers/temp-dirs";

const makeDir = tempDirs();
const CLI = join(import.meta.dir, "..", "index.ts");
const JSON_FILE = ".codemap/config.json";
const TS_FILE = ".codemap/config.ts";
const JS_FILE = ".codemap/config.js";

function project(files: Record<string, string>): string {
  const root = realpathSync(makeDir("codemap-config-file-"));
  initGitRepository(root);
  commitProjectFiles(root, "base", {
    "src/a.ts": "export const used = 1;\n",
    "src/b.ts": 'import { used } from "./a";\nexport const b = used;\n',
    "src/b.test.ts": 'import { b } from "./b";\nb;\n',
    ...files,
  });
  return root;
}

function run(root: string, ...args: string[]) {
  const { exitCode, stdout, stderr } = Bun.spawnSync(
    [process.execPath, CLI, "--root", root, ...args],
    { cwd: root, env: { ...process.env } },
  );
  return {
    code: exitCode,
    out: stdout.toString().trimEnd(),
    err: stderr.toString().trimEnd(),
  };
}

it("is byte for byte the same after each command", () => {
  const text = `{"synthesis": {},\n\t"include":["src/**"],   "autoIndex": true,
  "gates": [ { "name": "None", "sql": "SELECT 1 AS n WHERE 0", "level": "error" } ]}`;
  const root = project({ [JSON_FILE]: text });
  const file = join(root, JSON_FILE);
  const { mtimeMs } = statSync(file);

  for (const args of [
    [],
    ["--full"],
    ["query", "SELECT 1 AS one"],
    ["query", "--recipe", "fan-in", "--print-plan"],
    ["query", "--recipe", "unused-imports"],
    ["show", "used"],
    ["show", "used", "--source"],
    ["impact", "used"],
    ["affected", "src/a.ts"],
    ["context"],
    ["changes"],
    ["query", "-r", "fan-in", "--base", "HEAD"],
    ["gate"],
    ["gate", "--base", "HEAD"],
    ["gate", "--init"],
  ]) {
    const { code, err } = run(root, ...args);
    expect({ args, code, err }).toMatchObject({ args, code: 0 });
    expect(readFileSync(file, "utf8")).toBe(text);
    expect(statSync(file).mtimeMs).toBe(mtimeMs);
  }
}, 120_000);

const MORE_IN_RUST = process.env["CODEMAP_IN_RUST"] ? " python, go," : "";
const SETTINGS = `The settings are gates, root, databasePath, include, excludeDirNames, skipBundledFiles, tsconfigPath, clones, autoIndex, watchSyncTimeoutMs, recipeRecency,${MORE_IN_RUST} testReads, entryFiles, churn, apply, boundaries, rules, $schema.`;

it("may name a JSON schema for the editor", () => {
  const root = project({ [JSON_FILE]: '{ "$schema": "./codemap.json" }' });
  expect(run(root, "query", "SELECT 1").code).toBe(0);
});

it("warns once about a removed setting that the base commit has too", () => {
  const root = project({ [JSON_FILE]: '{ "synthesis": {} }' });
  const { code, err } = run(root, "gate", "--base", "HEAD");
  expect(code).toBe(0);
  expect(err.match(/"synthesis" has no effect/g)).toHaveLength(1);
});

describe("a key that isn't a setting", () => {
  it.each([
    [JSON_FILE, (config: string) => config],
    [TS_FILE, (config: string) => `export default ${config};`],
    [JS_FILE, (config: string) => `module.exports = ${config};`],
  ])("stops each command and says what to do (%s)", (file, code) => {
    const root = project({ [file]: code('{ "gate": [], "owner": "me" }') });
    const message = `Codemap config ${join(root, file)}: "gate" is not a setting. Did you mean \`gates\`? Correct the name or delete it. "owner" is not a setting. Correct the name or delete it. ${SETTINGS}`;

    for (const args of [["gate"], ["query", "SELECT 1"], ["changes"]]) {
      const { code, out, err } = run(root, ...args);
      expect({ code, out, err }).toEqual({ code: 1, out: "", err: message });
    }
  });

  it("is named with its gate", () => {
    const gate = '{ "name": "A", "sql": "SELECT 1", "level": "note", "mx": 1 }';
    const root = project({ [JSON_FILE]: `{ "gates": [${gate}] }` });
    expect(run(root, "gate").err).toEndWith(
      '"gates.0.mx" (gate "A") is not a setting. Correct the name or delete it.',
    );
  });
});

describe("a key at the base commit that isn't a setting", () => {
  const gate = `{ "name": "None", "sql": "SELECT 1 AS n WHERE 0", "level": "error", "mx": 1 }`;
  const wrong = `{ "owner": "me", "gates": [${gate}] }`;
  const right = wrong.replace('"owner": "me", ', "").replace(', "mx": 1', "");

  it.each([
    [JSON_FILE, wrong],
    [TS_FILE, `export default ${wrong};`],
    [TS_FILE, `const config = ${wrong};\nexport default () => config;`],
  ])("doesn't stop the change that corrects it (%s, %s)", (file, base) => {
    const root = project({ [file]: base });
    gitRun(root, "switch", "-q", "-c", "change");
    rmSync(join(root, file));
    commitProjectFiles(root, "correct the config", { [JSON_FILE]: right });
    const where = `Codemap config ${file.slice(".codemap/".length)} at the base commit ${gitRun(root, "rev-parse", "main").slice(0, 10)}`;

    const gates = run(root, "gate", "--base", "main", "--json");
    expect(JSON.parse(gates.out)).toMatchObject({
      status: "pass",
      changes: { gates: [], settings: [] },
      gates: [{ name: "None", count: 0 }],
    });
    for (const key of ["gates.0.mx", "owner"]) {
      expect(gates.err).toContain(
        `${where}: "${key}" is not a setting, so it has no effect.`,
      );
    }
    for (const args of [["changes"], ["query", "-r", "fan-in"]]) {
      expect(run(root, ...args, "--base", "main")).toMatchObject({ code: 0 });
    }
  });

  it("still stops a change that keeps it", () => {
    const root = project({ [JSON_FILE]: wrong });
    const { code, err } = run(root, "gate", "--base", "HEAD");
    expect(code).toBe(1);
    expect(err).toContain(
      `Codemap config ${join(root, JSON_FILE)}: "gates.0.mx"`,
    );
  });
});
