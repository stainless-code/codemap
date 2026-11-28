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

  it("resolves the member through the barrel's star re-export", () => {
    expect(callee()).toEqual({ file: "impl.ts", kind: "imported" });
  });

  it("clears the target when the barrel gains a conflicting star export", () => {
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
