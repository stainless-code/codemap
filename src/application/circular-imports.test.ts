import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const CLI = join(import.meta.dir, "../index.ts");

interface CycleRow {
  cycle_id: number;
  cycle_size: number;
  kind: string;
  file_path: string;
  path: string;
}

describe("circular-imports", () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "codemap-cycles-"));
  const write = (files: Record<string, string>) => {
    for (const [file, source] of Object.entries(files)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), `${source}\n`);
    }
  };
  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, [CLI, "--root", root, ...args], {
      encoding: "utf8",
    });
    expect(result.status, result.stderr || result.stdout).toBe(0);
    return result.stdout;
  };
  const cycles = (...args: string[]): CycleRow[] =>
    JSON.parse(run("query", "--recipe", "circular-imports", "--json", ...args));
  const withTypes = () => cycles("--params", "include_type_only=true");
  const pathsIn = (rows: CycleRow[], folder: string) =>
    rows
      .filter((row) => row.file_path.startsWith(`${folder}/`))
      .map((row) => `${row.kind}: ${row.path.replaceAll(`${folder}/`, "")}`);

  beforeAll(() => {
    write({
      "static/a.ts": `import { b } from "./b"; export const a = () => b;`,
      "static/b.ts": `export * from "./c"; export const b = 1;`,
      "static/c.ts": `import { a } from "./a"; import "./d"; export const c = () => a;`,
      "static/d.ts": `import { c } from "./c"; export const d = () => c;`,
      "types/a.ts": `import type { B } from "./b"; export type A = B;`,
      "types/b.ts": `import { type A } from "./a"; export type B = A;`,
      "retype/a.ts": `export type { B } from "./b"; export type A = 1;`,
      "retype/b.ts": `export type * from "./a"; export type B = 2;`,
      "half/a.ts": `import type { b } from "./b"; export const a = 1;`,
      "half/b.ts": `import { a } from "./a"; export const b = a;`,
      "mixed/a.ts": `import type { B } from "./b"; import { b } from "./b"; export const a = () => b as B;`,
      "mixed/b.ts": `import { type A, a } from "./a"; export type B = A; export const b = () => a;`,
      "lazy/a.ts": `import type { B } from "./b"; export const a = () => import("./b") as B;`,
      "lazy/b.ts": `import { a } from "./a"; export type B = 1; export const b = a;`,
      "nested/a.ts": `import { b } from "./b"; export const a = () => b;`,
      "nested/b.ts": `import { a } from "./a"; export const b = () => [a, import("./c")];`,
      "nested/c.ts": `import { a } from "./a"; import type { D } from "./d"; export const c = (d: D) => a;`,
      "nested/d.ts": `import { c } from "./c"; export type D = typeof c;`,
    });
    run("--full");
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("gives every file its shortest way back to itself", () => {
    expect(pathsIn(cycles(), "static")).toEqual([
      "static: a.ts -> b.ts -> c.ts -> a.ts",
      "static: b.ts -> c.ts -> a.ts -> b.ts",
      "static: c.ts -> d.ts -> c.ts",
      "static: d.ts -> c.ts -> d.ts",
    ]);
    expect(pathsIn(cycles(), "mixed")).toEqual([
      "static: a.ts -> b.ts -> a.ts",
      "static: b.ts -> a.ts -> b.ts",
    ]);
  });

  it("leaves type-only imports and re-exports out by default", () => {
    for (const folder of ["types", "retype", "half"]) {
      expect(pathsIn(cycles(), folder)).toEqual([]);
    }
    expect(pathsIn(withTypes(), "types")).toEqual([
      "type: a.ts -type-> b.ts -type-> a.ts",
      "type: b.ts -type-> a.ts -type-> b.ts",
    ]);
    expect(pathsIn(withTypes(), "retype")).toEqual([
      "type: a.ts -type-> b.ts -type-> a.ts",
      "type: b.ts -type-> a.ts -type-> b.ts",
    ]);
    expect(pathsIn(withTypes(), "half")).toEqual([
      "type: a.ts -type-> b.ts -> a.ts",
      "type: b.ts -> a.ts -type-> b.ts",
    ]);
  });

  it("marks a cycle that needs a lazy import", () => {
    expect(pathsIn(cycles(), "lazy")).toEqual([
      "lazy: a.ts -lazy-> b.ts -> a.ts",
      "lazy: b.ts -> a.ts -lazy-> b.ts",
    ]);
  });

  it("lists a file with its strongest cycle", () => {
    const runtime = [
      "static: a.ts -> b.ts -> a.ts",
      "static: b.ts -> a.ts -> b.ts",
      "lazy: c.ts -> a.ts -> b.ts -lazy-> c.ts",
    ];
    expect(pathsIn(cycles(), "nested")).toEqual(runtime);
    expect(pathsIn(withTypes(), "nested")).toEqual([
      ...runtime,
      "type: d.ts -> c.ts -type-> d.ts",
    ]);
  });

  it("orders static before lazy before type-only cycles, large ones first", () => {
    const rows = withTypes();
    const ranks = rows.map(({ kind }) =>
      ["static", "lazy", "type"].indexOf(kind),
    );
    expect(ranks).toEqual(ranks.toSorted());
    expect(rows[0]).toMatchObject({ cycle_size: 4, kind: "static" });
  });

  it("gives the same rows after an update as after a full index", () => {
    write({
      "static/c.ts": `import type { a } from "./a"; import "./d"; export const c = 1;`,
      "types/a.ts": `import { B } from "./b"; export type A = B; export const a = B;`,
      "types/b.ts": `import { a } from "./a"; export const B = () => a;`,
    });
    run("--files", "static/c.ts", "types/a.ts", "types/b.ts");
    const updated = withTypes();
    expect(pathsIn(updated, "static")).toEqual([
      "static: c.ts -> d.ts -> c.ts",
      "static: d.ts -> c.ts -> d.ts",
      "type: a.ts -> b.ts -> c.ts -type-> a.ts",
      "type: b.ts -> c.ts -type-> a.ts -> b.ts",
    ]);
    expect(pathsIn(updated, "types")[0]).toBe("static: a.ts -> b.ts -> a.ts");
    run("--full");
    expect(withTypes()).toEqual(updated);
  });
});
