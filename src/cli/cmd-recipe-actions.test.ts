import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { writeSymbolsByKindRecipe } from "../test-helpers/project-recipe";

const PREFIX = "@codemap/actions ";
const FIND = ["query", "--recipe", "symbols-by-kind"];
const TWO_ROWS = [...FIND, "--params", "kind=function,name_pattern=old%"];
const ACTIONS = [
  {
    type: "inspect-symbols",
    description:
      "Review matching symbols and narrow with kind / name_pattern if needed.",
  },
];

let root = "";

function write(relPath: string, text: string): void {
  const path = join(root, relPath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, "utf8");
}

function run(...args: string[]) {
  const entry = join(import.meta.dir, "..", "index.ts");
  const r = Bun.spawnSync([process.execPath, entry, "--root", root, ...args], {
    env: { ...process.env },
  });
  const err = r.stderr.toString();
  expect(r.exitCode, err).toBe(0);
  return {
    out: r.stdout.toString(),
    json: () => JSON.parse(r.stdout.toString()),
    actions: err
      .split("\n")
      .filter((line) => line.startsWith(PREFIX))
      .map((line) => JSON.parse(line.slice(PREFIX.length))),
  };
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "codemap-recipe-actions-"));
  write("package.json", '{"name":"shop"}\n');
  writeSymbolsByKindRecipe(root);
  write(
    "src/a.ts",
    "/** @deprecated use newOne */\nexport function oldOne() {}\n/** @deprecated use newTwo */\nexport function oldTwo() {}\n",
  );
  write(
    "test/a.test.ts",
    'import { oldOne } from "../src/a";\nimport { test } from "bun:test";\ntest("a", () => { oldOne(); });\n',
  );
  write(
    ".codemap/recipes/own-actions.sql",
    "SELECT name, file_path, 'mine' AS actions FROM symbols WHERE name LIKE 'old%'",
  );
  write(
    ".codemap/recipes/own-actions.md",
    "---\nactions:\n  - type: from-recipe\n---\nOwn actions.\n",
  );
  write(
    ".codemap/config.json",
    JSON.stringify({
      gates: [
        { name: "old", recipe: "deprecated-symbols", level: "warning", max: 0 },
        {
          name: "none",
          sql: "SELECT path FROM files",
          level: "warning",
          max: 9,
        },
      ],
    }),
  );
  run("--full");
}, 60_000);

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("recipe actions on the command line", () => {
  it("prints plain rows on stdout and the actions once on stderr", () => {
    const r = run(...TWO_ROWS, "--json");
    expect(r.json().map((row: { name: string }) => row.name)).toEqual([
      "oldOne",
      "oldTwo",
    ]);
    expect(r.out).not.toContain('"actions"');
    expect(r.actions).toEqual([ACTIONS]);
  });

  it("names the column that a command takes from the row", () => {
    const r = run("query", "--recipe", "deprecated-symbols", "--json");
    const commands = r.actions[0].map((a: { command?: string }) => a.command);
    expect(commands).toContain(
      "codemap apply migrate-deprecated --params symbol={{row.name}},replacement=REPLACEMENT --dry-run",
    );
    expect(r.json()[0]).toHaveProperty("name", "oldOne");
  });

  it("says nothing without rows, for ad-hoc SQL, and for text output", () => {
    const none = [...FIND, "--params", "kind=function,name_pattern=nope%"];
    expect(run(...none, "--json").actions).toEqual([]);
    expect(run("query", "--json", "SELECT 1 AS n").actions).toEqual([]);
    expect(run(...TWO_ROWS).actions).toEqual([]);
    expect(run(...TWO_ROWS, "--json", "--summary").actions).toEqual([]);
  });

  it("keeps the actions column of a row", () => {
    const r = run("query", "--recipe", "own-actions", "--json");
    expect(r.json()).toEqual([
      { name: "oldOne", file_path: "src/a.ts", actions: "mine" },
      { name: "oldTwo", file_path: "src/a.ts", actions: "mine" },
    ]);
    expect(r.actions).toEqual([]);
  });

  it("prints them once with --with-row-keys", () => {
    const r = run(...TWO_ROWS, "--json", "--with-row-keys");
    expect(r.json()[0]).toHaveProperty("row_key");
    expect(r.out).not.toContain('"actions"');
    expect(r.actions).toEqual([ACTIONS]);
  });

  it("has them as a key next to the groups", () => {
    const r = run(...TWO_ROWS, "--json", "--group-by", "directory");
    expect(r.json().actions).toEqual(ACTIONS);
    expect(r.out.split('"actions"')).toHaveLength(2);
    expect(r.actions).toEqual([]);
  });

  it("has them as a key next to the added rows of a baseline", () => {
    const narrow = [...FIND, "--params", "kind=function,name_pattern=oldO%"];
    run(...narrow, "--save-baseline=old");
    const r = run(...TWO_ROWS, "--json", "--baseline=old");
    expect(r.json().added).toHaveLength(1);
    expect(r.json().actions).toEqual(ACTIONS);
    expect(r.out.split('"actions"')).toHaveLength(2);

    const same = run(...narrow, "--json", "--baseline=old");
    expect(same.json()).not.toHaveProperty("actions");
  });

  it("has them once per gate", () => {
    const [old, none] = run("gate", "--json").json().gates;
    expect(old.actions[0].type).toBe("inspect-deprecated-uses");
    expect(old.rows).toHaveLength(2);
    expect(old.rows[0]).not.toHaveProperty("actions");
    expect(none).not.toHaveProperty("actions");
  });

  it("leaves them out of the messages of a gate", () => {
    for (const format of ["sarif", "annotations"]) {
      const { out } = run("gate", "--format", format);
      expect(out, format).toContain("signature=oldOne()");
      expect(out, format).not.toContain("actions=");
    }
  });

  it("sends them once for affected", () => {
    const list = run("affected", "src/a.ts", "--json");
    expect(list.json()).toEqual([
      { test_path: "test/a.test.ts", impact_depth: 1 },
    ]);
    expect(list.actions[0][0].type).toBe("run-affected-tests");

    const full = run("affected", "src/a.ts", "--json", "--with-summary");
    expect(full.json().matches).toEqual(list.json());
    expect(full.json().actions).toEqual(list.actions[0]);
    expect(full.actions).toEqual([]);
  });

  it("leaves them out of a decision surface", () => {
    const path = join(root, "surface.json");
    run(...TWO_ROWS, "--json", "--surface", path);
    expect(readFileSync(path, "utf8")).not.toContain('"actions"');
  });
});
