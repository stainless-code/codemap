import { afterEach, beforeEach, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { gitRun } from "../test-helpers/git-repo";

let root: string;
let stateDir: string;

const sql = "SELECT name FROM symbols WHERE name = 'entry'";
const recipeGate = {
  name: "selected symbol",
  recipe: "by-name",
  params: { name: "entry" },
  scope: "all",
  level: "error",
  max: 1,
};
const sqlGate = { name: "entry review", sql, level: "warning" };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "codemap-gate-"));
  stateDir = join(root, ".codemap");
  const recipes = join(stateDir, "recipes");
  mkdirSync(recipes, { recursive: true });
  writeFileSync(
    join(root, "entry.ts"),
    "export function entry() { return 1; }\n",
  );
  writeFileSync(
    join(recipes, "by-name.sql"),
    "SELECT name FROM symbols WHERE name = ?",
  );
  writeFileSync(
    join(recipes, "by-name.md"),
    "---\nparams:\n  - name: name\n    type: string\n    required: true\n---\nFind a symbol by name.\n",
  );
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function run(...args: string[]) {
  const entry = join(import.meta.dir, "..", "index.ts");
  const result = Bun.spawnSync(
    [process.execPath, entry, "--root", root, ...args],
    { env: { ...process.env } },
  );
  return {
    code: result.exitCode,
    out: result.stdout.toString(),
    err: result.stderr.toString(),
  };
}

function setGates(...gates: unknown[]) {
  writeFileSync(join(stateDir, "config.json"), JSON.stringify({ gates }));
}

it("says on stderr and in JSON that no gates are configured", () => {
  const result = run("gate", "--json");
  expect(result.code).toBe(0);
  const payload = JSON.parse(result.out);
  expect(payload).toMatchObject({ status: "pass", gates: [] });
  expect(payload.generalWarning).toContain("No gates are configured");
  expect(payload.generalWarning).toContain("config.ts");
  expect(result.err).toContain("No gates are configured");
});

it("says on stderr in text output that no gates are configured", () => {
  const result = run("gate");
  expect(result.code).toBe(0);
  expect(result.out).toContain("Gates: pass");
  expect(result.err).toContain("No gates are configured");
});

it("evaluates a parameterized local recipe and inline SQL with a verdict envelope", () => {
  setGates(recipeGate, sqlGate);
  expect(run("--full").code).toBe(0);
  const result = run("gate", "--json");
  expect(result.code).toBe(0);
  const payload = JSON.parse(result.out);
  expect(payload.status).toBe("warn");
  expect(payload.gates).toHaveLength(2);
  expect(payload.gates[0]).toMatchObject({
    name: recipeGate.name,
    level: "error",
    status: "pass",
    count: 1,
    max: 1,
  });
  expect(payload.gates[1]).toMatchObject({
    name: sqlGate.name,
    level: "warning",
    status: "fail",
    count: 1,
    max: 0,
  });
  for (const gate of payload.gates) {
    expect(gate.rows).toHaveLength(1);
    expect(gate.rows[0]).toMatchObject({ name: "entry" });
    expect(gate.rows[0].signal_id).toMatch(/^sig_[0-9a-f]{32}$/);
    expect(gate.rows[0].evidence_hash).toMatch(/^[0-9a-f]{64}$/);
  }
});

it("blocks only when an error-level gate exceeds its max", () => {
  setGates({ ...recipeGate, max: 0 }, { ...sqlGate, level: "note" });
  expect(run("--full").code).toBe(0);
  const failed = run("gate", "--json");
  expect(failed.code).toBe(1);
  expect(JSON.parse(failed.out).status).toBe("fail");

  setGates({ ...recipeGate, max: 1 }, { ...sqlGate, level: "note" });
  const passed = run("gate", "--json");
  expect(passed.code).toBe(0);
  expect(JSON.parse(passed.out).status).toBe("warn");

  setGates(recipeGate);
  const allPassed = run("gate", "--json");
  expect(allPassed.code).toBe(0);
  expect(JSON.parse(allPassed.out).status).toBe("pass");
});

it.each([
  [{ ...recipeGate, max: -1 }, "max", ">=0"],
  [{ ...recipeGate, sql }, "recipe", "exactly one"],
  [{ name: recipeGate.name, level: "error" }, "recipe", "exactly one"],
  [{ ...recipeGate, scope: "future" }, "scope", "introduced"],
  [{ ...recipeGate, level: "fatal" }, "level", "warning"],
])(
  "rejects invalid gate config %# and names the gate and field",
  (gate, field, diagnostic) => {
    setGates(gate);
    const result = run("gate", "--json");
    expect(result.code).toBe(1);
    const error = JSON.parse(result.out).error;
    expect(error).toContain(`gates.0.${field}`);
    expect(error).toContain(recipeGate.name);
    expect(error).toContain(diagnostic);
    expect(existsSync(join(stateDir, "index.db"))).toBe(false);
  },
);

it("lists gate names and their recipe or SQL sources without querying the index", () => {
  setGates(recipeGate, sqlGate);
  const result = run("gate", "--list");
  expect(result.code).toBe(0);
  expect(result.out).toContain(
    `${recipeGate.name}: recipe ${recipeGate.recipe}`,
  );
  expect(result.out).toContain(`${sqlGate.name}: SQL ${sql}`);
  expect(existsSync(join(stateDir, "index.db"))).toBe(false);
});

it("returns pass with an empty gate list when no policy is configured", () => {
  const result = run("gate", "--json");
  expect(result.code).toBe(0);
  expect(JSON.parse(result.out)).toEqual({
    status: "pass",
    generalWarning: `No gates are configured (looked in ${join(realpathSync(stateDir), "config.ts")}, ${join(realpathSync(stateDir), "config.js")}, ${join(realpathSync(stateDir), "config.json")}). \`codemap gate --init\` shows gates to start with.`,
    gates: [],
  });
});

it("rejects write SQL and leaves indexed rows intact", () => {
  expect(run("--full").code).toBe(0);
  setGates({ ...sqlGate, sql: "DELETE FROM symbols" });
  const result = run("gate", "--json");
  expect(result.code).toBe(1);
  expect(JSON.parse(result.out)).toMatchObject({
    status: "fail",
    gates: [{ status: "fail", error: expect.stringMatching(/^sql: /) }],
  });
  expect(
    JSON.parse(run("query", "--no-auto-index", "--json", sql).out),
  ).toEqual([{ name: "entry" }]);
});

const findingsSql =
  "SELECT file_path AS path, name, line_start FROM symbols WHERE name LIKE 'finding%' ORDER BY name";

type Scope = "introduced" | "changed";

function git(...args: string[]) {
  return gitAt(root, ...args);
}

function commit(message: string) {
  git("add", "*.ts");
  git(
    "-c",
    "user.name=Gate Test",
    "-c",
    "user.email=gate@example.com",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-m",
    message,
  );
  return git("rev-parse", "HEAD");
}

function scopedConfig(scope: Scope, sql = findingsSql) {
  return { gates: [{ name: "findings", sql, level: "error", scope }] };
}

function history(
  headSource: string,
  {
    addFile = false,
    baseSource = "export function findingA() {}\n",
    config,
  }: { addFile?: boolean; baseSource?: string; config: object },
) {
  git("init");
  writeFileSync(join(stateDir, "config.json"), JSON.stringify(config));
  git("add", "-f", "--", ".codemap/config.json", ".codemap/recipes");
  writeFileSync(join(root, "entry.ts"), baseSource);
  writeFileSync(
    join(root, "other.ts"),
    'export function findingB() {}\nimport "./entry";\n',
  );
  const base = commit("base");
  writeFileSync(join(root, "entry.ts"), headSource);
  if (addFile)
    writeFileSync(join(root, "added.ts"), "export const added = 0;\n");
  commit("head");
  expect(run("--full").code).toBe(0);
  return base;
}

function scopedGate(base: string) {
  const result = run("gate", "--json", "--base", base);
  const payload = JSON.parse(result.out);
  expect(payload.error).toBeUndefined();
  return { code: result.code, status: payload.status, ...payload.gates[0] };
}

it("passes introduced scope for findings already at the base", () => {
  const base = history("export function findingA() { return 1; }\n", {
    config: scopedConfig("introduced"),
  });
  expect(scopedGate(base)).toMatchObject({
    code: 0,
    status: "pass",
    count: 0,
    rows: [],
  });
});

it("fails introduced scope only for the finding added at head", () => {
  const base = history(
    "export function findingA() {}\nexport function findingC() {}\n",
    { config: scopedConfig("introduced") },
  );
  expect(scopedGate(base)).toMatchObject({
    code: 1,
    status: "fail",
    count: 1,
    rows: [{ path: "entry.ts", name: "findingC", line_start: 2 }],
  });
});

const duplicateFindingsSql =
  "SELECT file_path AS path, name, kind, line_start FROM symbols WHERE name = 'findingA' ORDER BY line_start";
const duplicateFindings =
  "export function outerA() { function findingA() {} }\n" +
  "export function outerB() { function findingA() {} }\n";

it("counts one introduced occurrence when two head rows share one base key", () => {
  const base = history(duplicateFindings, {
    config: scopedConfig("introduced", duplicateFindingsSql),
  });
  expect(scopedGate(base)).toMatchObject({
    code: 1,
    status: "fail",
    count: 1,
    rows: [{ path: "entry.ts", name: "findingA", line_start: 2 }],
  });
});

it("passes introduced scope when both snapshots have two rows with the same key", () => {
  const base = history(`\n${duplicateFindings}`, {
    baseSource: duplicateFindings,
    config: scopedConfig("introduced", duplicateFindingsSql),
  });
  expect(scopedGate(base)).toMatchObject({
    code: 0,
    status: "pass",
    count: 0,
    rows: [],
  });
});

it("ignores a line shift in introduced scope", () => {
  const base = history("\n\nexport function findingA() {}\n", {
    config: scopedConfig("introduced"),
  });
  expect(scopedGate(base)).toMatchObject({ code: 0, count: 0 });
});

const nested = (name: string, depth: number) =>
  `export function ${name}(a: number) { ${"if (a) { ".repeat(depth)}${"} ".repeat(depth)}}\n`;
const twins = (count: number) =>
  `export function outer() { ${`{ ${nested("twin", 6).slice("export ".length)}} `.repeat(count)}}\n`;
const method = (owner: string, depth: number) =>
  `export class ${owner} { ${nested("run", depth).slice("export function ".length)}}\n`;
const complexityAtBase =
  nested("simpler", 10) + nested("worse", 6) + nested("crosses", 1) + twins(1);
const complexityAtHead =
  nested("simpler", 6) + nested("worse", 10) + nested("crosses", 6) + twins(2);
const complexityRecipe = "functions-by-cognitive-complexity";
const namesAndScores = (rows: Record<string, unknown>[]) =>
  rows.map((row) => [row.name, row.cognitive_complexity]);

const introducedGate = (recipe: string) => ({
  gates: [{ name: recipe, recipe, scope: "introduced", level: "error" }],
});
const newComplexFunctions = introducedGate(complexityRecipe);

it("counts a function that crosses the limit as introduced, not one whose number changed", () => {
  const base = history(complexityAtHead, {
    baseSource: complexityAtBase,
    config: newComplexFunctions,
  });
  const gate = scopedGate(base);
  expect(gate.count).toBe(2);
  expect(namesAndScores(gate.rows)).toEqual([
    ["crosses", 21],
    ["twin", 21],
  ]);
});

it("reports the method that crossed the limit, not its namesake in another class", () => {
  const base = history(method("Old", 6) + method("New", 10), {
    baseSource: method("Old", 6) + method("New", 1),
    config: newComplexFunctions,
  });
  expect(scopedGate(base)).toMatchObject({
    count: 1,
    rows: [{ parent_name: "New", name: "run", cognitive_complexity: 55 }],
  });
});

const oldExport = "export function old(a: number) { return a; }\n";

it("counts a new export without an importer, not an old one that its own file now uses", () => {
  const base = history(`${oldExport}old(1);\nexport const added = 1;\n`, {
    baseSource: oldExport,
    config: introducedGate("unimported-exports"),
  });
  const { rows } = scopedGate(base);
  expect(rows).toMatchObject([{ name: "added", why: "no_use_found" }]);
  expect(rows).toHaveLength(1);
});

it("counts a new function without a caller, not an old one whose coverage is now measured", () => {
  const base = history(`${oldExport}export function added() {}\n`, {
    baseSource: oldExport,
    config: introducedGate("exported-functions-without-callers"),
  });
  const report = join(root, "lcov.info");
  writeFileSync(report, "SF:entry.ts\nDA:1,0\nDA:2,0\nend_of_record\n");
  expect(run("ingest-coverage", report).code).toBe(0);
  const { rows } = scopedGate(base);
  expect(rows).toMatchObject([{ name: "added", coverage_pct: 0 }]);
  expect(rows).toHaveLength(1);
});

it("compares a baseline of a measuring recipe by the function, not by its number", () => {
  const file = join(root, "entry.ts");
  const query = (...args: string[]) =>
    run("query", "--json", "--recipe", complexityRecipe, ...args);
  writeFileSync(file, complexityAtBase);
  expect(query("--save-baseline").code).toBe(0);
  writeFileSync(file, complexityAtHead);
  const diff = JSON.parse(query("--baseline").out);
  expect(namesAndScores(diff.added)).toEqual([
    ["crosses", 21],
    ["twin", 21],
  ]);
  expect(diff.removed).toEqual([]);
});

it("gives methods of one name in two classes their own SARIF id, whatever their number", () => {
  setGates({ name: "complex", recipe: complexityRecipe, level: "error" });
  const readIds = (first: number, second: number) => {
    writeFileSync(
      join(root, "entry.ts"),
      method("First", first) + method("Second", second),
    );
    const sarif = JSON.parse(run("gate", "--format", "sarif").out);
    return sarif.runs[0].results.map(
      (result: { partialFingerprints: { signal_id: string } }) =>
        result.partialFingerprints.signal_id,
    );
  };
  const [first, second] = readIds(10, 6);
  expect(first).toStartWith("sig_");
  expect(second).toStartWith("sig_");
  expect(first).not.toBe(second);
  expect(readIds(6, 10)).toEqual([second, first]);
});

it("gives the calls of two methods with one name their own row key", () => {
  writeFileSync(
    join(root, "entry.ts"),
    "class A { run() { bar(1); } }\nclass B { run() { bar(2); } }\n",
  );
  const rows = JSON.parse(
    run(
      "query",
      "--json",
      "--with-row-keys",
      "--recipe",
      "find-call-sites",
      "--params",
      "callee=bar",
    ).out,
  ) as { row_key?: string }[];
  const keys = rows.flatMap(({ row_key }) => row_key ?? []);
  expect(new Set(keys).size).toBe(2);
});

it("counts only rows in changed files", () => {
  const base = history("\nexport function findingA() {}\n", {
    config: scopedConfig("changed"),
  });
  expect(scopedGate(base)).toMatchObject({
    code: 1,
    count: 1,
    rows: [{ path: "entry.ts", name: "findingA", line_start: 2 }],
  });
});

it("fails changed scope for a file in a new folder that is not in git yet", () => {
  const base = history("export function findingA() {}\n", {
    addFile: true,
    config: scopedConfig("changed"),
  });
  mkdirSync(join(root, "fresh"));
  writeFileSync(
    join(root, "fresh/new.ts"),
    "export function findingFresh() {}\n",
  );
  expect(scopedGate(base)).toMatchObject({
    code: 1,
    status: "fail",
    rows: [{ path: "fresh/new.ts", name: "findingFresh" }],
  });
});

it("ignores reassigned integer row IDs in introduced scope", () => {
  // Derive different surrogate IDs from each indexed snapshot deterministically.
  const sql = `SELECT path, name, (SELECT count(*) FROM files) AS file_id FROM (${findingsSql})`;
  const base = history("export function findingA() {}\n", {
    addFile: true,
    config: scopedConfig("introduced", sql),
  });
  expect(scopedGate(base)).toMatchObject({
    code: 0,
    count: 0,
  });
});

it.each(["introduced", "changed"])(
  "names the %s gate when --base is missing",
  (scope) => {
    setGates({ ...recipeGate, scope });
    const result = run("gate", "--json");
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out).error).toContain(
      `Gate "${recipeGate.name}" scope "${scope}" requires --base <ref>`,
    );
  },
);

function runAt(dir: string, ...args: string[]) {
  const entry = join(import.meta.dir, "..", "index.ts");
  const result = Bun.spawnSync(
    [process.execPath, entry, "--root", dir, ...args],
    { env: { ...process.env } },
  );
  return {
    code: result.exitCode,
    out: result.stdout.toString(),
    err: result.stderr.toString(),
  };
}

function gitAt(dir: string, ...args: string[]) {
  return gitRun(dir, ...args);
}

function commitAt(dir: string, message: string, paths: string[]) {
  gitAt(dir, "add", "-A", "--", ...paths);
  gitAt(
    dir,
    "-c",
    "user.name=Gate Test",
    "-c",
    "user.email=gate@example.com",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-q",
    "-m",
    message,
  );
  return gitAt(dir, "rev-parse", "HEAD");
}

function subfolderHistory(
  scope: Scope,
  headEntry: string | undefined,
  outsideChanged = false,
) {
  const project = join(root, "packages", "app");
  mkdirSync(join(project, ".codemap"), { recursive: true });
  gitAt(root, "init", "-q", "-b", "main");
  gitAt(root, "config", "user.email", "gate@example.com");
  gitAt(root, "config", "user.name", "Gate Test");
  gitAt(root, "config", "commit.gpgsign", "false");
  writeFileSync(
    join(project, ".codemap", "config.json"),
    JSON.stringify(scopedConfig(scope)),
  );
  writeFileSync(join(project, "entry.ts"), "export function findingA() {}\n");
  writeFileSync(join(root, "outside.ts"), "export const outside = 1;\n");
  const tracked = ["packages", "outside.ts"];
  const base = commitAt(root, "base", tracked);
  if (headEntry !== undefined)
    writeFileSync(join(project, "entry.ts"), headEntry);
  if (outsideChanged)
    writeFileSync(join(root, "outside.ts"), "export const outside = 2;\n");
  commitAt(root, "head", tracked);
  expect(runAt(project, "--full").code).toBe(0);
  return { project, base };
}

function scopedGateInProject(project: string, base: string) {
  const result = runAt(project, "gate", "--json", "--base", base);
  const payload = JSON.parse(result.out);
  expect(payload.error).toBeUndefined();
  return { code: result.code, status: payload.status, ...payload.gates[0] };
}

it("passes introduced scope in a subfolder project for findings already at the base", () => {
  const { project, base } = subfolderHistory(
    "introduced",
    "export function findingA() { return 1; }\n",
  );
  expect(scopedGateInProject(project, base)).toMatchObject({
    code: 0,
    status: "pass",
    count: 0,
    rows: [],
  });
});

it("fails introduced scope in a subfolder project for a finding added at head", () => {
  const { project, base } = subfolderHistory(
    "introduced",
    "export function findingA() {}\nexport function findingC() {}\n",
  );
  expect(scopedGateInProject(project, base)).toMatchObject({
    code: 1,
    status: "fail",
    count: 1,
    rows: [{ path: "entry.ts", name: "findingC" }],
  });
});

it("fails changed scope in a subfolder project for a finding in a changed file", () => {
  const { project, base } = subfolderHistory(
    "changed",
    "\nexport function findingA() {}\n",
  );
  expect(scopedGateInProject(project, base)).toMatchObject({
    code: 1,
    count: 1,
    rows: [{ path: "entry.ts", name: "findingA", line_start: 2 }],
  });
});

function aliasHistory(extraImport: boolean) {
  const project = join(root, "packages", "app");
  mkdirSync(join(project, ".codemap"), { recursive: true });
  gitAt(root, "init", "-q", "-b", "main");
  gitAt(root, "config", "user.email", "gate@example.com");
  gitAt(root, "config", "user.name", "Gate Test");
  gitAt(root, "config", "commit.gpgsign", "false");
  writeFileSync(
    join(root, "tsconfig.base.json"),
    JSON.stringify({
      compilerOptions: {
        baseUrl: ".",
        paths: { "@app/*": ["packages/app/src/*"] },
      },
    }),
  );
  writeFileSync(
    join(project, "tsconfig.json"),
    '{"extends":"../../tsconfig.base.json","compilerOptions":{}}\n',
  );
  mkdirSync(join(project, "src"), { recursive: true });
  writeFileSync(join(project, "src", "b.ts"), "export const b = 1;\n");
  writeFileSync(
    join(project, "src", "a.ts"),
    'import { b } from "@app/b";\nexport const a = b;\n',
  );
  writeFileSync(
    join(project, ".codemap", "config.json"),
    JSON.stringify(scopedConfig("introduced", depsSql)),
  );
  const base = commitAt(root, "base", ["packages", "tsconfig.base.json"]);
  if (extraImport) {
    writeFileSync(join(project, "src", "c.ts"), "export const c = 1;\n");
    writeFileSync(
      join(project, "src", "a.ts"),
      'import { b } from "@app/b";\nimport { c } from "@app/c";\nexport const a = b + c;\n',
    );
    commitAt(root, "head", ["packages"]);
  }
  expect(runAt(project, "--full").code).toBe(0);
  return { project, base };
}

const depsSql =
  "SELECT from_path AS path, to_path FROM dependencies ORDER BY to_path";

it("passes introduced scope when an alias import already existed at the base", () => {
  const { project, base } = aliasHistory(false);
  expect(scopedGateInProject(project, base)).toMatchObject({
    code: 0,
    status: "pass",
    count: 0,
    rows: [],
  });
});

it("fails introduced scope for an alias import added at head", () => {
  const { project, base } = aliasHistory(true);
  expect(scopedGateInProject(project, base)).toMatchObject({
    code: 1,
    status: "fail",
    count: 1,
    rows: [{ path: "src/a.ts", to_path: "src/c.ts" }],
  });
});

it("passes changed scope in a subfolder project when only a file outside it changed", () => {
  const { project, base } = subfolderHistory("changed", undefined, true);
  expect(scopedGateInProject(project, base)).toMatchObject({
    code: 0,
    status: "pass",
    count: 0,
    rows: [],
  });
});

it("excludes rows without a recognized path in changed scope", () => {
  const base = history("\nexport function findingA() {}\n", {
    config: scopedConfig("changed", "SELECT name FROM symbols"),
  });
  expect(scopedGate(base)).toMatchObject({
    code: 0,
    count: 0,
    rows: [],
  });
});

it("uses the common ancestor when the base branch has advanced", () => {
  const base = history("\nexport function findingA() {}\n", {
    config: scopedConfig("introduced"),
  });
  const head = git("branch", "--show-current");
  git("checkout", "-b", "target", base);
  writeFileSync(
    join(root, "entry.ts"),
    "export function removedOnTarget() {}\n",
  );
  commit("target");
  git("checkout", head);
  expect(scopedGate("target")).toMatchObject({
    code: 0,
    count: 0,
  });
});

it("uses the same local recipe, bindings and declared identity on both snapshots", () => {
  const recipeDir = join(stateDir, "recipes");
  writeFileSync(
    join(recipeDir, "by-name.sql"),
    "SELECT file_path, name, signature FROM symbols WHERE name = ?",
  );
  writeFileSync(
    join(recipeDir, "by-name.md"),
    "---\nidentity:\n  - file_path\n  - name\nactions:\n  - type: review-coupling\nparams:\n  - name: name\n    type: string\n    required: true\n---\nFind a symbol by name.\n",
  );
  const base = history("export function findingA() { return 1; }\n", {
    config: {
      gates: [
        {
          ...recipeGate,
          params: { name: "findingA" },
          scope: "introduced",
          max: 0,
        },
      ],
    },
  });
  const result = run("gate", "--json", "--base", base);
  expect(result.code).toBe(0);
  expect(JSON.parse(result.out).gates[0]).toMatchObject({ count: 0, rows: [] });
});

it("keeps the base reindex separate from the live database configured at the base", () => {
  const base = history(
    "export function findingA() {}\nexport function findingC() {}\n",
    {
      config: {
        ...scopedConfig("introduced"),
        databasePath: join(stateDir, "index.db"),
      },
    },
  );
  expect(scopedGate(base)).toMatchObject({
    code: 1,
    count: 1,
    rows: [{ name: "findingC" }],
  });
  expect(
    JSON.parse(run("query", "--no-auto-index", "--json", findingsSql).out),
  ).toEqual([
    { path: "entry.ts", name: "findingA", line_start: 1 },
    { path: "other.ts", name: "findingB", line_start: 1 },
    { path: "entry.ts", name: "findingC", line_start: 2 },
  ]);
});

function setOutputGates() {
  const sql =
    "SELECT file_path, name, line_start FROM symbols WHERE name = 'entry'";
  setGates(
    { name: "within limit", sql, level: "error", max: 1 },
    { name: "review entry", sql, level: "warning" },
    { name: "block entry", sql, level: "error" },
    { name: "mention entry", sql: "SELECT 1 AS total", level: "note" },
  );
  expect(run("--full").code).toBe(0);
}

it("accepts --format json as the --json envelope", () => {
  setOutputGates();
  const viaFormat = run("gate", "--format", "json");
  const viaFlag = run("gate", "--json");
  expect(viaFormat.code).toBe(1);
  expect(JSON.parse(viaFormat.out)).toEqual(JSON.parse(viaFlag.out));
});

it("reports each failed gate's name and level in SARIF", () => {
  setOutputGates();
  const result = run("gate", "--format", "sarif");
  expect(result.code).toBe(1);
  const sarif = JSON.parse(result.out);
  expect(sarif.version).toBe("2.1.0");
  expect(sarif.runs[0].results).toMatchObject([
    {
      ruleId: "codemap.gate.review entry",
      level: "warning",
      message: { text: "review entry: entry" },
    },
    {
      ruleId: "codemap.gate.block entry",
      level: "error",
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri: "entry.ts" },
            region: { startLine: 1 },
          },
        },
      ],
    },
    { ruleId: "codemap.gate.mention entry", level: "note" },
  ]);
});

it("annotates failed gates in config order and lists them first in markdown", () => {
  setOutputGates();
  const annotations = run("gate", "--format", "annotations");
  expect(annotations.code).toBe(1);
  const lines = annotations.out
    .trim()
    .replaceAll(/sig_[0-9a-f]{32}/g, "<id>")
    .split("\n");
  expect(lines).toEqual([
    "::warning::review entry: 1 found, your limit is 0",
    "::warning file=entry.ts,line=1::review entry: entry <id>",
    "::error::block entry: 1 found, your limit is 0",
    "::error file=entry.ts,line=1::block entry: entry <id>",
    "::notice::mention entry: 1 found, your limit is 0",
    "::notice::mention entry: total=1 <id>",
  ]);
  const markdown = run("gate", "--format", "markdown");
  expect(markdown.code).toBe(1);
  expect(markdown.out.match(/^### .+$/gm)).toEqual([
    "### `review entry`",
    "### `block entry`",
    "### `mention entry`",
    "### `within limit`",
  ]);
});

function readSurface(path: string): {
  rows: {
    signal_id: string;
    evidence_hash: string;
    row: Record<string, unknown>;
  }[];
  [k: string]: unknown;
} {
  return JSON.parse(readFileSync(path, "utf8"));
}

it("carries signal ids equal to query --surface in JSON (recipe, sql, defaults)", () => {
  const recipes = join(stateDir, "recipes");
  writeFileSync(
    join(recipes, "file-by-name.sql"),
    "SELECT file_path, name, kind, line_start FROM symbols WHERE name = ?",
  );
  writeFileSync(
    join(recipes, "file-by-name.md"),
    "---\nparams:\n  - name: name\n    type: string\n    required: true\n---\nFind by name.\n",
  );
  writeFileSync(
    join(recipes, "with-default.sql"),
    "SELECT file_path, name FROM symbols WHERE name = ?",
  );
  writeFileSync(
    join(recipes, "with-default.md"),
    "---\nparams:\n  - name: name\n    type: string\n    default: entry\n---\nFind by name.\n",
  );
  setGates(
    {
      name: "recipe gate",
      recipe: "by-name",
      params: { name: "entry" },
      level: "error",
      max: 1,
    },
    {
      name: "file gate",
      recipe: "file-by-name",
      params: { name: "entry" },
      level: "error",
      max: 1,
    },
    {
      name: "sql gate",
      sql: "SELECT file_path, name, kind, line_start FROM symbols WHERE name = 'entry'",
      level: "warning",
    },
    {
      name: "default gate",
      recipe: "with-default",
      level: "error",
      max: 1,
    },
  );
  expect(run("--full").code).toBe(0);

  // Recipe gate: same recipe + same params, default included surface-side.
  const recipeSurface = join(root, "recipe-surface.json");
  const rs = run(
    "query",
    "--json",
    "--recipe",
    "by-name",
    "--params",
    "name=entry",
    "--surface",
    recipeSurface,
  );
  expect(rs.code, rs.err).toBe(0);
  const recipeDoc = readSurface(recipeSurface);

  const fileSurface = join(root, "file-surface.json");
  const fsr = run(
    "query",
    "--json",
    "--recipe",
    "file-by-name",
    "--params",
    "name=entry",
    "--surface",
    fileSurface,
  );
  expect(fsr.code, fsr.err).toBe(0);
  const fileDoc = readSurface(fileSurface);

  const sqlSurface = join(root, "sql-surface.json");
  const qsql =
    "SELECT file_path, name, kind, line_start FROM symbols WHERE name = 'entry'";
  const ssr = run("query", "--json", "--surface", sqlSurface, qsql);
  expect(ssr.code, ssr.err).toBe(0);
  const sqlDoc = readSurface(sqlSurface);

  const defSurface = join(root, "def-surface.json");
  const dsr = run(
    "query",
    "--json",
    "--recipe",
    "with-default",
    "--surface",
    defSurface,
  );
  expect(dsr.code, dsr.err).toBe(0);
  const defDoc = readSurface(defSurface);

  const gate = run("gate", "--json");
  expect(gate.code).toBe(0);
  const payload = JSON.parse(gate.out);
  const byName = payload.gates.find(
    (g: { name: string }) => g.name === "recipe gate",
  );
  const byFile = payload.gates.find(
    (g: { name: string }) => g.name === "file gate",
  );
  const bySql = payload.gates.find(
    (g: { name: string }) => g.name === "sql gate",
  );
  const byDef = payload.gates.find(
    (g: { name: string }) => g.name === "default gate",
  );

  // Every row carries both ids, equal to what --surface gives for the same row.
  expect(byName.rows).toHaveLength(1);
  expect(byName.rows[0].signal_id).toBe(recipeDoc.rows[0]!.signal_id);
  expect(byName.rows[0].evidence_hash).toBe(recipeDoc.rows[0]!.evidence_hash);
  expect(byFile.rows[0].signal_id).toBe(fileDoc.rows[0]!.signal_id);
  expect(byFile.rows[0].evidence_hash).toBe(fileDoc.rows[0]!.evidence_hash);
  expect(bySql.rows[0].signal_id).toBe(sqlDoc.rows[0]!.signal_id);
  expect(bySql.rows[0].evidence_hash).toBe(sqlDoc.rows[0]!.evidence_hash);
  expect(byDef.rows[0].signal_id).toBe(defDoc.rows[0]!.signal_id);
  expect(byDef.rows[0].evidence_hash).toBe(defDoc.rows[0]!.evidence_hash);
  // Default was included on both sides.
  expect(defDoc.params).toEqual({ name: "entry" });
});

it("keeps signal ids describing the current index for introduced and changed scopes", () => {
  const base = history(
    "export function findingA() {}\nexport function findingC() {}\n",
    { config: scopedConfig("introduced") },
  );
  // Introduced: only findingC is added. Its id must equal the surface id for
  // the same unfiltered SQL on the current index (not the base snapshot).
  const surfacePath = join(root, "findings-surface.json");
  const sres = run("query", "--json", "--surface", surfacePath, findingsSql);
  expect(sres.code, sres.err).toBe(0);
  const doc = readSurface(surfacePath);
  const findingC = doc.rows.find(
    (r) => (r.row as { name: string }).name === "findingC",
  )!;
  expect(findingC).toBeDefined();

  // Re-run gate with base; rows are filtered to introduced subset.
  const gateRes = (() => {
    const r = run("gate", "--json", "--base", base);
    return { code: r.code, out: r.out };
  })();
  expect(gateRes.code).toBe(1);
  const g = JSON.parse(gateRes.out).gates[0];
  expect(g.count).toBe(1);
  expect(g.rows[0].signal_id).toBe(findingC.signal_id);
  expect(g.rows[0].evidence_hash).toBe(findingC.evidence_hash);

  // Changed scope: same check on a fresh history where entry.ts changed.
  const base2 = history("\nexport function findingA() {}\n", {
    config: scopedConfig("changed"),
  });
  const g2Res = run("gate", "--json", "--base", base2);
  expect(g2Res.code).toBe(1);
  const g2 = JSON.parse(g2Res.out).gates[0];
  expect(g2.count).toBe(1);
  // Surface on the current index for the same SQL must carry the same id.
  const surface2 = join(root, "findings-surface2.json");
  const s2 = run("query", "--json", "--surface", surface2, findingsSql);
  expect(s2.code, s2.err).toBe(0);
  const doc2 = readSurface(surface2);
  const row2 = doc2.rows.find(
    (r) => (r.row as { name: string }).name === "findingA",
  )!;
  expect(g2.rows[0].signal_id).toBe(row2.signal_id);
  expect(g2.rows[0].evidence_hash).toBe(row2.evidence_hash);
});

it("emits SARIF fingerprints with both ids and keeps rule ids, levels, locations and messages", () => {
  setOutputGates();
  const surfacePath = join(root, "sarif-surface.json");
  const ssql =
    "SELECT file_path, name, line_start FROM symbols WHERE name = 'entry'";
  const sres = run("query", "--json", "--surface", surfacePath, ssql);
  expect(sres.code, sres.err).toBe(0);
  const doc = readSurface(surfacePath);

  const gate = run("gate", "--json");
  const envelope = JSON.parse(gate.out);
  const jsonId = envelope.gates.find(
    (g: { name: string }) => g.name === "block entry",
  ).rows[0].signal_id as string;
  const jsonHash = envelope.gates.find(
    (g: { name: string }) => g.name === "block entry",
  ).rows[0].evidence_hash as string;
  // The ids are the surface's ids (no other source).
  expect(jsonId).toBe(doc.rows[0]!.signal_id);
  expect(jsonHash).toBe(doc.rows[0]!.evidence_hash);

  const sarifRes = run("gate", "--format", "sarif");
  expect(sarifRes.code).toBe(1);
  const sarif = JSON.parse(sarifRes.out);
  const res = sarif.runs[0].results.find(
    (r: { ruleId: string }) => r.ruleId === "codemap.gate.block entry",
  );
  expect(res).toBeDefined();
  const fp = res.partialFingerprints ?? res.properties;
  expect(fp).toBeDefined();
  expect(Object.values(fp as Record<string, unknown>)).toContain(jsonId);
  expect(Object.values(fp as Record<string, unknown>)).toContain(jsonHash);
  // Within gate SARIF, rule / level / location / message stay as before.
  expect(res.ruleId).toBe("codemap.gate.block entry");
  expect(res.level).toBe("error");
  expect(res.message.text).toBe("block entry: entry");
  expect(res.locations[0].physicalLocation.artifactLocation.uri).toBe(
    "entry.ts",
  );
});

it("shows the id in annotations and PR markdown, never cut by truncation", () => {
  const ssql =
    "SELECT file_path, name, line_start FROM symbols WHERE name = 'entry'";
  setGates({ name: "block entry", sql: ssql, level: "error" });
  expect(run("--full").code).toBe(0);
  const surfacePath = join(root, "ann-surface.json");
  const sres = run("query", "--json", "--surface", surfacePath, ssql);
  expect(sres.code, sres.err).toBe(0);
  const doc = readSurface(surfacePath);
  const id = doc.rows[0]!.signal_id;

  const gate = run("gate", "--json");
  const envelope = JSON.parse(gate.out);
  const blockId = envelope.gates.find(
    (g: { name: string }) => g.name === "block entry",
  ).rows[0].signal_id as string;
  expect(blockId).toBe(id);

  const ann = run("gate", "--format", "annotations");
  expect(ann.out).toContain(id);
  // Escaping keeps working: a % in the message must still escape, and the id stays whole.
  const md = run("gate", "--format", "markdown");
  expect(md.out).toContain(id);
  // verify --doc finds the id in both texts (scanner sees the whole token).
  const annDoc = join(root, "ann.txt");
  writeFileSync(annDoc, ann.out);
  const vAnn = run(
    "verify",
    "--surface",
    surfacePath,
    "--doc",
    annDoc,
    "--json",
  );
  expect(vAnn.code, vAnn.out).toBe(0);
  expect(JSON.parse(vAnn.out).citations[0].signal_id).toBe(id);
  expect(JSON.parse(vAnn.out).citations[0].status).toBe("valid");

  const mdDoc = join(root, "md.md");
  writeFileSync(mdDoc, md.out);
  const vMd = run("verify", "--surface", surfacePath, "--doc", mdDoc, "--json");
  expect(vMd.code, vMd.out).toBe(0);
  expect(JSON.parse(vMd.out).citations[0].signal_id).toBe(id);
  expect(JSON.parse(vMd.out).citations[0].status).toBe("valid");

  // Truncation: the comment slices rows, never cuts the id on a listed line.
  expect(md.out).not.toMatch(/sig_[0-9a-f]{1,31}[^0-9a-f]/);
});

it("overwrites clashing signal_id and evidence_hash columns with the surface ids", () => {
  const recipes = join(stateDir, "recipes");
  writeFileSync(
    join(recipes, "clash.sql"),
    "SELECT 'spoofed' AS signal_id, 'spoofed-hash' AS evidence_hash, name FROM symbols WHERE name = 'entry'",
  );
  writeFileSync(join(recipes, "clash.md"), "---\n---\nClash recipe.\n");
  setGates({ name: "clash", recipe: "clash", level: "error", max: 0 });
  expect(run("--full").code).toBe(0);
  const surfacePath = join(root, "clash-surface.json");
  const sres = run(
    "query",
    "--json",
    "--recipe",
    "clash",
    "--surface",
    surfacePath,
  );
  expect(sres.code, sres.err).toBe(0);
  const doc = readSurface(surfacePath);
  const gate = run("gate", "--json");
  const g = JSON.parse(gate.out).gates[0];
  expect(g.count).toBe(1);
  // The surface's computed id wins; the spoofed recipe values are never the answer (wrong fact worse).
  expect(g.rows[0].signal_id).toBe(doc.rows[0]!.signal_id);
  expect(g.rows[0].evidence_hash).toBe(doc.rows[0]!.evidence_hash);
  expect(g.rows[0].signal_id).not.toBe("spoofed");
  expect(g.rows[0].evidence_hash).not.toBe("spoofed-hash");
  // The inner surface row keeps the recipe values; the gate flattens, so it overwrites.
  expect(doc.rows[0]!.row.signal_id).toBe("spoofed");
});

it("keeps actions out of the ids, so a recipe with actions still matches the surface", () => {
  const recipes = join(stateDir, "recipes");
  writeFileSync(
    join(recipes, "with-actions.sql"),
    "SELECT file_path, name FROM symbols WHERE name = 'entry'",
  );
  writeFileSync(
    join(recipes, "with-actions.md"),
    "---\nactions:\n  - type: review-coupling\n---\nWith actions.\n",
  );
  setGates({ name: "actions", recipe: "with-actions", level: "error", max: 0 });
  expect(run("--full").code).toBe(0);
  const surfacePath = join(root, "actions-surface.json");
  const sres = run(
    "query",
    "--json",
    "--recipe",
    "with-actions",
    "--surface",
    surfacePath,
  );
  expect(sres.code, sres.err).toBe(0);
  const doc = readSurface(surfacePath);
  const gate = run("gate", "--json");
  const g = JSON.parse(gate.out).gates[0];
  expect(g.count).toBe(1);
  expect(g.actions).toEqual([{ type: "review-coupling" }]);
  expect(g.rows[0]).not.toHaveProperty("actions");
  expect(g.rows[0].signal_id).toBe(doc.rows[0]!.signal_id);
  expect(g.rows[0].evidence_hash).toBe(doc.rows[0]!.evidence_hash);
});

it("verifies ids taken from every gate format as valid, then stale after an edit, and unknown for an invented id", () => {
  const sqlText =
    "SELECT file_path, name, line_start FROM symbols WHERE name = 'entry'";
  setGates({ name: "block entry", sql: sqlText, level: "error" });
  expect(run("--full").code).toBe(0);
  const surfacePath = join(root, "verify-surface.json");
  const sres = run("query", "--json", "--surface", surfacePath, sqlText);
  expect(sres.code, sres.err).toBe(0);
  const doc = readSurface(surfacePath);
  const id = doc.rows[0]!.signal_id;

  // JSON: the signal_id field itself.
  const j = run("gate", "--json");
  expect(JSON.parse(j.out).gates[0].rows[0].signal_id).toBe(id);
  // SARIF: the token in partialFingerprints / properties.
  const s = run("gate", "--format", "sarif");
  expect(s.out).toContain(id);
  // Annotations and markdown: the token in the text.
  const a = run("gate", "--format", "annotations");
  expect(a.out).toContain(id);
  const m = run("gate", "--format", "markdown");
  expect(m.out).toContain(id);

  for (const [label, text] of [
    ["json", id],
    ["sarif", s.out],
    ["annotations", a.out],
    ["markdown", m.out],
  ] as const) {
    const docPath = join(root, `${label}.txt`);
    writeFileSync(docPath, text);
    const v = run(
      "verify",
      "--surface",
      surfacePath,
      "--doc",
      docPath,
      "--json",
    );
    expect(v.code, `${label}: ${v.out}`).toBe(0);
    expect(JSON.parse(v.out).citations[0].status, label).toBe("valid");
    expect(JSON.parse(v.out).citations[0].signal_id, label).toBe(id);
  }

  // Editing the cited file and reindexing makes the same id stale.
  writeFileSync(
    join(root, "entry.ts"),
    "export function entry() { return 2; }\n",
  );
  expect(run("--full").code).toBe(0);
  const vStale = run(
    "verify",
    "--surface",
    surfacePath,
    "--cite",
    id,
    "--json",
  );
  expect(vStale.code, vStale.out).toBe(1);
  expect(JSON.parse(vStale.out).citations[0].status).toBe("stale");

  // An invented id is unknown (not-in-surface).
  const invented = `sig_${"f".repeat(32)}`;
  const vUnknown = run(
    "verify",
    "--surface",
    surfacePath,
    "--cite",
    invented,
    "--json",
  );
  expect(vUnknown.code).toBe(1);
  expect(JSON.parse(vUnknown.out).citations[0].status).toBe("unknown");
  expect(JSON.parse(vUnknown.out).citations[0].reason).toBe("not-in-surface");
});
