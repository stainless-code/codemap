import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { fixtureGitEnv } from "../test-helpers/git-env";

const indexTs = join(import.meta.dir, "..", "index.ts");

interface Row {
  file_path: string;
  duplicate_count: number;
  name: string;
}

let root: string;
let shapes: string;
let many: string;

function run(cwd: string, ...args: string[]) {
  const proc = Bun.spawnSync([process.execPath, indexTs, ...args], {
    env: { ...process.env, CODEMAP_ROOT: cwd },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
  return { out: proc.stdout.toString(), err: proc.stderr.toString() };
}

function recipe(id: string, params?: string, cwd = root) {
  const flags = params ? ["--params", params] : [];
  const { out, err } = run(cwd, "query", "--json", "--recipe", id, ...flags);
  return Object.assign(JSON.parse(out) as Row[], { notice: err });
}

const write = (path: string, text: string, cwd = root) => {
  mkdirSync(dirname(join(cwd, path)), { recursive: true });
  writeFileSync(join(cwd, path), text);
};

/** A statement no other `id` shares a long token run with. */
const statements = (id: string, count: number) =>
  Array.from(
    { length: count },
    (_, i) => `send_${id}_${i}(load_${id}_${i}, ${i});\n`,
  ).join("");

/** `count` separate copies, each between lines of the file's own. */
const copies = (side: string, count: number) =>
  Array.from(
    { length: count },
    (_, i) => `${statements(`t${i}`, 14)}own_${side}_${i}();\n`,
  ).join("");

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "codemap-copied-")));
  write("package.json", "{}");
  write(".codemap/config.json", '{ "clones": { "enabled": true } }');

  write("src/a.test.ts", copies("a", 501));
  write("src/b.test.ts", copies("b", 501));
  write("src/one.ts", statements("source", 10));
  write("src/two.ts", statements("source", 10));

  const fn = (name: string, lines: number, shape: string) =>
    `export function ${name}(value: number) {\n${shape.repeat(lines - 2)}}\n`;
  run(root, "--full");

  shapes = realpathSync(mkdtempSync(join(tmpdir(), "codemap-shapes-")));
  write("package.json", "{}", shapes);
  write(
    "src/shapes.ts",
    [
      fn("twiceLong1", 20, "  if (value) value++;\n"),
      fn("twiceLong2", 20, "  if (value) value++;\n"),
      fn("often1", 8, "  while (value) value--;\n"),
      fn("often2", 8, "  while (value) value--;\n"),
      fn("often3", 8, "  while (value) value--;\n"),
      fn("often4", 8, "  while (value) value--;\n"),
      fn("often5", 8, "  while (value) value--;\n"),
      "export function short1() {\n  return 1;\n}\n",
      "export function short2() {\n  return 1;\n}\n",
    ].join(""),
    shapes,
  );
  run(shapes, "--full");

  many = realpathSync(mkdtempSync(join(tmpdir(), "codemap-many-")));
  write("package.json", "{}", many);
  // A different number of statements gives every group a body of its own shape.
  const shaped = (name: string, statements: number, loops: number) =>
    `export function ${name}(v: number) {\n${"  v++;\n".repeat(statements)}${"  while (v) v--;\n".repeat(loops)}}\n`;
  write(
    "src/big.ts",
    Array.from({ length: 12 }, (_, i) => shaped(`big${i}`, 30, 0)).join(""),
    many,
  );
  write(
    "src/pairs.ts",
    Array.from({ length: 25 }, (_, i) =>
      [shaped(`a${i}`, 6, i), shaped(`b${i}`, 6, i)].join(""),
    ).join(""),
    many,
  );
  run(many, "--full");
}, 60_000);

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(shapes, { recursive: true, force: true });
  rmSync(many, { recursive: true, force: true });
});

const files = (rows: Row[]) =>
  [...new Set(rows.map((r) => r.file_path))].sort();

describe("copied code", () => {
  it("in source is not hidden behind copies in tests", () => {
    const rows = recipe("clones");

    expect(files(rows)).toEqual(["src/one.ts", "src/two.ts"]);
    expect(rows.notice).not.toContain("groups");
    expect(Object.keys(rows[0]!)).not.toContain("total_groups");
  });

  it("includes tests on request and says how many groups there are", () => {
    const rows = recipe("clones", "include_tests=true");

    expect(files(rows)).toEqual(["src/a.test.ts", "src/b.test.ts"]);
    expect(rows).toHaveLength(100);
    expect(rows.notice).toContain("clones shows 50 of 502 groups");
    expect(rows.notice).toContain("group_limit");
    expect(recipe("clones", "include_tests=true,group_limit=-1")).toHaveLength(
      1004,
    );
  });

  it("ranks source files first, unless tests are included", () => {
    expect(files(recipe("clone-hotspots"))).toEqual([
      "src/one.ts",
      "src/two.ts",
    ]);
    expect(files(recipe("clone-hotspots", "include_tests=true"))).toContain(
      "src/a.test.ts",
    );
  });

  it("shows 20 groups of at most 10 places, with the real count", () => {
    const rows = recipe("duplicates", undefined, many);

    expect(rows).toHaveLength(10 + 19 * 2);
    expect(rows.slice(0, 10).map((r) => r.duplicate_count)).toEqual(
      Array(10).fill(12),
    );
    expect(rows.notice).toContain("duplicates shows 20 of 26 groups");
    expect(recipe("duplicates", "group_limit=-1", many)).toHaveLength(
      10 + 25 * 2,
    );
  });

  it("lists the functions with the most repeated lines first", () => {
    const rows = recipe("duplicates", undefined, shapes);

    expect(rows.map((r) => r.name)).toEqual([
      "often1",
      "often2",
      "often3",
      "often4",
      "often5",
      "twiceLong1",
      "twiceLong2",
    ]);
    expect(rows.notice).not.toContain("groups");
    expect(
      recipe("duplicates", "min_body_lines=2", shapes).map((r) => r.name),
    ).toContain("short1");
  });
});

describe("a gate on new copies", () => {
  it.each(["clones", "duplicates"])(
    "does not report old rows of %s when another group appears",
    (id) => {
      const cwd = realpathSync(mkdtempSync(join(tmpdir(), "codemap-gate-")));
      const git = (...args: string[]) =>
        Bun.spawnSync(
          ["git", "-c", "user.name=t", "-c", "user.email=t@t.test", ...args],
          { cwd, env: fixtureGitEnv() },
        );
      const pair = (name: string) => {
        const text = `export function ${name}() {\n${statements(name, 14)}}\n`;
        write(`src/${name}1.ts`, text, cwd);
        write(`src/${name}2.ts`, text, cwd);
      };
      try {
        write("package.json", "{}", cwd);
        write(".gitignore", ".codemap/index.db*\n", cwd);
        write(
          ".codemap/config.json",
          JSON.stringify({
            clones: { enabled: true },
            gates: [
              { name: "g", recipe: id, scope: "introduced", level: "error" },
            ],
          }),
          cwd,
        );
        pair("first");
        git("init", "-q");
        git("add", "-A");
        git("commit", "-q", "-m", "c");
        write(
          "src/other1.ts",
          `export function other(v: number) {\n${"  while (v) v--;\n".repeat(14)}}\n`,
          cwd,
        );
        write(
          "src/other2.ts",
          `export function another(v: number) {\n${"  while (v) v--;\n".repeat(14)}}\n`,
          cwd,
        );

        const proc = Bun.spawnSync(
          [process.execPath, indexTs, "gate", "--base", "HEAD", "--json"],
          { env: { ...fixtureGitEnv(), CODEMAP_ROOT: cwd }, stdout: "pipe" },
        );

        const found = proc.stdout.toString();
        expect(found).toContain("src/other1.ts");
        expect(found).not.toContain("src/first1.ts");
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
