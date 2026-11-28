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
  [{ ...recipeGate, scope: "introduced" }, "scope", "not yet supported"],
  [{ ...recipeGate, scope: "changed" }, "scope", "not yet supported"],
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
  expect(JSON.parse(run("query", "--json", sql).out)).toEqual([
    { name: "entry" },
  ]);
});
