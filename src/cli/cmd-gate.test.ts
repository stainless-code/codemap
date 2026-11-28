import { afterEach, beforeEach, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
  const result = Bun.spawnSync([
    process.execPath,
    entry,
    "--root",
    root,
    ...args,
  ]);
  return {
    code: result.exitCode,
    out: result.stdout.toString(),
    err: result.stderr.toString(),
  };
}

function setGates(...gates: unknown[]) {
  writeFileSync(join(stateDir, "config.json"), JSON.stringify({ gates }));
}

it("evaluates a parameterized local recipe and inline SQL with a verdict envelope", () => {
  setGates(recipeGate, sqlGate);
  expect(run("--full").code).toBe(0);
  const result = run("gate", "--json");
  expect(result.code).toBe(0);
  expect(JSON.parse(result.out)).toEqual({
    status: "warn",
    gates: [
      {
        name: recipeGate.name,
        level: "error",
        status: "pass",
        count: 1,
        max: 1,
        rows: [{ name: "entry" }],
      },
      {
        name: sqlGate.name,
        level: "warning",
        status: "fail",
        count: 1,
        max: 0,
        rows: [{ name: "entry" }],
      },
    ],
  });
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
  expect(JSON.parse(result.out)).toEqual({ status: "pass", gates: [] });
});

it("rejects write SQL and leaves indexed rows intact", () => {
  expect(run("--full").code).toBe(0);
  setGates({ ...sqlGate, sql: "DELETE FROM symbols" });
  const result = run("gate", "--json");
  expect(result.code).toBe(1);
  expect(JSON.parse(result.out).error).toContain(`Gate "${sqlGate.name}" sql`);
  expect(
    JSON.parse(run("query", "--no-auto-index", "--json", sql).out),
  ).toEqual([{ name: "entry" }]);
});

const findingsSql =
  "SELECT file_path AS path, name, line_start FROM symbols WHERE name LIKE 'finding%' ORDER BY name";

function git(...args: string[]) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
  );
  const result = Bun.spawnSync(["git", ...args], { cwd: root, env });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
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

function history(
  headSource: string,
  {
    addFile = false,
    baseDatabasePath,
    baseSource = "export function findingA() {}\n",
  }: { addFile?: boolean; baseDatabasePath?: string; baseSource?: string } = {},
) {
  git("init");
  if (baseDatabasePath !== undefined) {
    const config = join(stateDir, "config.json");
    writeFileSync(config, JSON.stringify({ databasePath: baseDatabasePath }));
    git("add", "-f", "--", ".codemap/config.json");
  }
  writeFileSync(join(root, "entry.ts"), baseSource);
  writeFileSync(join(root, "other.ts"), "export function findingB() {}\n");
  const base = commit("base");
  writeFileSync(join(root, "entry.ts"), headSource);
  if (addFile)
    writeFileSync(join(root, "added.ts"), "export const added = 0;\n");
  commit("head");
  expect(run("--full").code).toBe(0);
  return base;
}

function scopedGate(scope: string, base: string, sql = findingsSql) {
  setGates({ name: "findings", sql, level: "error", scope });
  const result = run("gate", "--json", "--base", base);
  const payload = JSON.parse(result.out);
  expect(payload.error).toBeUndefined();
  return { code: result.code, status: payload.status, ...payload.gates[0] };
}

it("passes introduced scope for findings already at the base", () => {
  const base = history("export function findingA() { return 1; }\n");
  expect(scopedGate("introduced", base)).toMatchObject({
    code: 0,
    status: "pass",
    count: 0,
    rows: [],
  });
});

it("fails introduced scope only for the finding added at head", () => {
  const base = history(
    "export function findingA() {}\nexport function findingC() {}\n",
  );
  expect(scopedGate("introduced", base)).toMatchObject({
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
  const base = history(duplicateFindings);
  expect(scopedGate("introduced", base, duplicateFindingsSql)).toMatchObject({
    code: 1,
    status: "fail",
    count: 1,
    rows: [{ path: "entry.ts", name: "findingA", line_start: 2 }],
  });
});

it("passes introduced scope when both snapshots have two rows with the same key", () => {
  const base = history(`\n${duplicateFindings}`, {
    baseSource: duplicateFindings,
  });
  expect(scopedGate("introduced", base, duplicateFindingsSql)).toMatchObject({
    code: 0,
    status: "pass",
    count: 0,
    rows: [],
  });
});

it("ignores a line shift in introduced scope", () => {
  const base = history("\n\nexport function findingA() {}\n");
  expect(scopedGate("introduced", base)).toMatchObject({ code: 0, count: 0 });
});

it("counts only rows in changed files", () => {
  const base = history("\nexport function findingA() {}\n");
  expect(scopedGate("changed", base)).toMatchObject({
    code: 1,
    count: 1,
    rows: [{ path: "entry.ts", name: "findingA", line_start: 2 }],
  });
});

it("ignores reassigned integer row IDs in introduced scope", () => {
  const base = history("export function findingA() {}\n", { addFile: true });
  // Derive different surrogate IDs from each indexed snapshot deterministically.
  const sql = `SELECT path, name, (SELECT count(*) FROM files) AS file_id FROM (${findingsSql})`;
  expect(scopedGate("introduced", base, sql)).toMatchObject({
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

it("excludes rows without a recognized path in changed scope", () => {
  const base = history("\nexport function findingA() {}\n");
  expect(scopedGate("changed", base, "SELECT name FROM symbols")).toMatchObject(
    {
      code: 0,
      count: 0,
      rows: [],
    },
  );
});

it("uses the common ancestor when the base branch has advanced", () => {
  const base = history("\nexport function findingA() {}\n");
  const head = git("branch", "--show-current");
  git("checkout", "-b", "target", base);
  writeFileSync(
    join(root, "entry.ts"),
    "export function removedOnTarget() {}\n",
  );
  commit("target");
  git("checkout", head);
  expect(scopedGate("introduced", "target")).toMatchObject({
    code: 0,
    count: 0,
  });
});

it("uses the same local recipe, bindings and declared identity on both snapshots", () => {
  const base = history("export function findingA() { return 1; }\n");
  const recipeDir = join(stateDir, "recipes");
  writeFileSync(
    join(recipeDir, "by-name.sql"),
    "SELECT file_path, name, signature FROM symbols WHERE name = ?",
  );
  writeFileSync(
    join(recipeDir, "by-name.md"),
    "---\nidentity:\n  - file_path\n  - name\nactions:\n  - type: review-coupling\nparams:\n  - name: name\n    type: string\n    required: true\n---\nFind a symbol by name.\n",
  );
  setGates({
    ...recipeGate,
    params: { name: "findingA" },
    scope: "introduced",
    max: 0,
  });
  const result = run("gate", "--json", "--base", base);
  expect(result.code).toBe(0);
  expect(JSON.parse(result.out).gates[0]).toMatchObject({ count: 0, rows: [] });
});

it("keeps the base reindex separate from the live database configured at the base", () => {
  const base = history(
    "export function findingA() {}\nexport function findingC() {}\n",
    { baseDatabasePath: join(stateDir, "index.db") },
  );
  expect(scopedGate("introduced", base)).toMatchObject({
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
  expect(annotations.out.trim().split("\n")).toEqual([
    "::warning file=entry.ts,line=1::review entry: entry",
    "::error file=entry.ts,line=1::block entry: entry",
    "::notice::mention entry: total=1",
  ]);
  const markdown = run("gate", "--format", "markdown");
  expect(markdown.code).toBe(1);
  expect(markdown.out.match(/^### .+$/gm)).toEqual([
    "### review entry",
    "### block entry",
    "### mention entry",
    "### within limit",
  ]);
});
