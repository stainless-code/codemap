import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("untested-and-dead call attribution", () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "codemap-calls-"));
  const cli = join(import.meta.dir, "../index.ts");
  let dead: string[];
  let declared: Set<string>;

  function run(...args: string[]) {
    const result = spawnSync(process.execPath, [cli, "--root", root, ...args], {
      encoding: "utf8",
    });
    expect(result.status, result.stderr || result.stdout).toBe(0);
    return result.stdout;
  }

  beforeAll(() => {
    cpSync(
      join(
        import.meta.dir,
        "../../fixtures/minimal/src/bench/call-attribution",
      ),
      root,
      { recursive: true },
    );
    writeFileSync(
      join(root, "shadowed-exports.ts"),
      "export function usedAfterShadowing() {}",
    );
    writeFileSync(
      join(root, "shadowed-usage.ts"),
      `import * as NS from "./shadowed-exports";
for (const NS of [{ usedAfterShadowing() {} }]) {
  NS.usedAfterShadowing();
}
NS.usedAfterShadowing();`,
    );
    expect(run("--full")).not.toContain("parse failures");
    const rows: { name: string }[] = JSON.parse(
      run("query", "--recipe", "untested-and-dead", "--json"),
    );
    dead = rows.map(({ name }) => name);
    const symbols: { name: string }[] = JSON.parse(
      run("query", "--json", "SELECT DISTINCT name FROM symbols"),
    );
    declared = new Set(symbols.map(({ name }) => name));
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it.each([
    ["a test callback call", "usedInTestCallback"],
    ["a module-level call", "usedAtModuleScope"],
    ["a namespace-member call", "usedViaNamespace"],
    ["a namespace call after loop shadowing", "usedAfterShadowing"],
    ["an aliased import call", "usedViaAlias"],
    ["a function passed as a callback", "passedByValue"],
    ["a JSX component use", "UsedAsJsx"],
  ])("keeps an export used by %s", (_pattern, name) => {
    // A missing declaration would also be absent from the dead list.
    expect(declared.has(name)).toBe(true);
    expect(dead).not.toContain(name);
  });

  it("attributes only the namespace call outside the shadowing loop", () => {
    expect(
      JSON.parse(
        run(
          "query",
          "--json",
          `SELECT c.line_start AS line,
                  COALESCE(s.file_path = 'shadowed-exports.ts', 0) AS targets_export
           FROM calls c LEFT JOIN symbols s ON s.id = c.callee_symbol_id
           WHERE c.file_path = 'shadowed-usage.ts'
             AND c.callee_name = 'NS.usedAfterShadowing'
           ORDER BY c.line_start`,
        ),
      ),
    ).toEqual([
      { line: 3, targets_export: 0 },
      { line: 5, targets_export: 1 },
    ]);
  });

  it("reports an unused export even when imported", () => {
    expect(declared.has("unusedCallFixture")).toBe(true);
    expect(dead).toContain("unusedCallFixture");
  });
});

describe("namespace calls through a star barrel", () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "codemap-ns-barrel-"));
  const cli = join(import.meta.dir, "../index.ts");

  function run(...args: string[]) {
    const result = spawnSync(process.execPath, [cli, "--root", root, ...args], {
      encoding: "utf8",
    });
    expect(result.status, result.stderr || result.stdout).toBe(0);
    return result.stdout;
  }

  function callee() {
    const rows: { file: string | null; kind: string | null }[] = JSON.parse(
      run(
        "query",
        "--json",
        `SELECT s.file_path AS file, c.callee_resolution_kind AS kind
         FROM calls c LEFT JOIN symbols s ON s.id = c.callee_symbol_id
         WHERE c.callee_name = 'B.viaBarrel'`,
      ),
    );
    expect(rows).toHaveLength(1);
    return rows[0];
  }

  beforeAll(() => {
    writeFileSync(join(root, "impl.ts"), "export function viaBarrel() {}\n");
    writeFileSync(join(root, "other.ts"), "export function viaBarrel() {}\n");
    writeFileSync(join(root, "barrel.ts"), 'export * from "./impl";\n');
    writeFileSync(
      join(root, "consumer.ts"),
      'import * as B from "./barrel";\nB.viaBarrel();\n',
    );
    run("--full");
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("resolves a star export and clears the target after a conflict", () => {
    expect(callee()).toEqual({ file: "impl.ts", kind: "imported" });
    writeFileSync(
      join(root, "barrel.ts"),
      'export * from "./impl";\nexport * from "./other";\n',
    );
    run("--files", "barrel.ts");
    expect(callee()).toEqual({ file: null, kind: "unresolved" });
    run("--full");
    expect(callee()).toEqual({ file: null, kind: "unresolved" });
  });
});

describe("export declarations in dead-code recipes", () => {
  const root = mkdtempSync(
    join(realpathSync(tmpdir()), "codemap-export-uses-"),
  );
  const cli = join(import.meta.dir, "../index.ts");
  const unused = [
    ["a.ts", "unusedA", "function unusedA() {}\nexport { unusedA };"],
    [
      "b.ts",
      "unusedB",
      "function unusedB() {}\nexport default /* local name */\n  (unusedB);",
    ],
    [
      "c.ts",
      "unusedC",
      "function unusedC() {}\nexport { unusedC as\n  publicC };",
    ],
    ["d.ts", "unusedD", "export default function unusedD() {}"],
  ] as const;

  function run(...args: string[]) {
    const result = spawnSync(process.execPath, [cli, "--root", root, ...args], {
      encoding: "utf8",
    });
    expect(result.status, result.stderr || result.stdout).toBe(0);
    return result.stdout;
  }

  beforeAll(() => {
    for (const [file, , source] of unused) {
      writeFileSync(join(root, file), source + "\n");
    }
    writeFileSync(
      join(root, "call.ts"),
      "export function argument() {}\nconst wrap = (value: unknown) => value;\nexport default wrap(argument);\n",
    );
    writeFileSync(
      join(root, "object.ts"),
      "export function handler() {}\nexport default { handler };\n",
    );
    writeFileSync(
      join(root, "array.ts"),
      "export function item() {}\nexport default [item];\n",
    );
    writeFileSync(
      join(root, "same-line.ts"),
      "function elsewhere() {}\nconst keep = elsewhere; export { elsewhere as publicElsewhere };\n",
    );
    writeFileSync(
      join(root, "target.ts"),
      "function defaultTarget() {}\nexport default defaultTarget;\n",
    );
    writeFileSync(
      join(root, "consumer.ts"),
      'import importedDefault from "./target";\nimport named from "./named.ts";\nimportedDefault();\nnamed();\n',
    );
    writeFileSync(
      join(root, "named.ts"),
      "export default function usedNamedDefault() {}\n",
    );
    writeFileSync(
      join(root, "lcov.info"),
      unused
        .map(
          ([file, name]) =>
            `SF:${file}\nFN:1,${name}\nFNDA:0,${name}\nFNF:1\nFNH:0\nDA:1,0\nLF:1\nLH:0\nend_of_record\n`,
        )
        .join(""),
    );
    expect(run("--full")).not.toContain("parse failures");
    run("ingest-coverage", "lcov.info");
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it.each(["untested-and-dead", "coverage-confirmed-dead"])(
    "reports only declaration-only exports in %s",
    (recipe) => {
      const rows: { name: string; confidence?: string }[] = JSON.parse(
        run("query", "--recipe", recipe, "--json"),
      );
      expect(rows.map(({ name }) => name)).toEqual(
        unused.map(([, name]) => name),
      );
      if (recipe === "coverage-confirmed-dead") {
        expect(rows.map(({ confidence }) => confidence)).toEqual([
          "high",
          "high",
          "high",
          "high",
        ]);
      }
    },
  );

  it("binds a default import to the exported local function", () => {
    expect(
      JSON.parse(
        run(
          "query",
          "--json",
          `SELECT s.name FROM calls c JOIN symbols s ON s.id = c.callee_symbol_id
       WHERE c.file_path = 'consumer.ts' AND c.callee_name = 'importedDefault'`,
        ),
      ),
    ).toEqual([{ name: "defaultTarget" }]);
  });

  it.each([
    ["a.ts", "unusedA", 2, 9],
    ["b.ts", "unusedB", 3, 3],
    ["c.ts", "unusedC", 2, 9],
  ])("keeps the export reference in %s", (file, name, line, column) => {
    expect(
      JSON.parse(
        run(
          "query",
          "--recipe",
          "find-references",
          "--params",
          `name=${name}`,
          "--json",
        ),
      ),
    ).toContainEqual(
      expect.objectContaining({
        file_path: file,
        line_start: line,
        column_start: column,
      }),
    );
    expect(
      JSON.parse(
        run(
          "query",
          "--recipe",
          "rename-preview",
          "--params",
          `old=${name},new=renamed`,
          "--json",
        ),
      ),
    ).toContainEqual(
      expect.objectContaining({
        file_path: file,
        line_start: line,
        location_kind: "reference",
      }),
    );
  });
});
