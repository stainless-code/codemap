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
  line_start: number;
  path: string;
}

const BRINGS_ONLY_TYPES: Record<string, Record<string, string>> = {
  "an interface": {
    "use.ts": `import { Shape } from "./shape";`,
    "shape.ts": `export interface Shape {}`,
  },
  "a type alias under another name": {
    "use.tsx": `import { Shape as Form } from "./shape";`,
    "shape.ts": `type Local = 1; export { Local as Shape };`,
  },
  "one name with the word type and one without": {
    "use.ts": `import { type Shape, Size } from "./shape";`,
    "shape.ts": `export class Shape {} export type Size = 1;`,
  },
  "a re-export": {
    "use.ts": `export { Shape as Form } from "./shape";`,
    "shape.ts": `export interface Shape {} export interface Shape { size: 1 }`,
  },
  "names through export *": {
    "use.ts": `import { Shape } from "./barrel";`,
    "barrel.ts": `export * from "./shape";`,
    "shape.ts": `export interface Shape {}`,
  },
  "names through an import and an export": {
    "use.ts": `import { Form } from "./barrel";`,
    "barrel.ts": `import { Shape } from "./shape"; export { Shape as Form };`,
    "shape.ts": `export interface Shape {}`,
  },
};

const LOADS_THE_FILE: Record<string, Record<string, string>> = {
  "a class": {
    "use.ts": `import { Shape } from "./shape";`,
    "shape.ts": `export class Shape {}`,
  },
  "an enum": {
    "use.ts": `import { Shape } from "./shape";`,
    "shape.ts": `export enum Shape { Round }`,
  },
  "an interface and a constant with one name": {
    "use.ts": `import { Shape } from "./shape";`,
    "shape.ts": `export interface Shape {} export const Shape = 1;`,
  },
  "an interface and a class with one name": {
    "use.ts": `import { Shape } from "./shape";`,
    "shape.ts": `export class Shape {} export interface Shape { size: 1 }`,
  },
  "a type next to a function": {
    "use.ts": `import { Shape, draw } from "./shape";`,
    "shape.ts": `export interface Shape {} export function draw() {}`,
  },
  "a type, and a function in a second statement": {
    "use.ts": `import { Shape } from "./shape"; export { draw } from "./shape";`,
    "shape.ts": `export interface Shape {} export function draw() {}`,
  },
  "a name that isn't there": {
    "use.ts": `import { Form } from "./shape";`,
    "shape.ts": `export interface Shape {}`,
  },
  "a default import": {
    "use.ts": `import Shape from "./shape";`,
    "shape.ts": `export default interface Shape {}`,
  },
  "a namespace import": {
    "use.ts": `import * as shapes from "./shape";`,
    "shape.ts": `export interface Shape {}`,
  },
  "a namespace with the name of a type": {
    "use.ts": `import { Shape } from "./barrel";`,
    "barrel.ts": `export * as Shape from "./shape";`,
    "shape.ts": `export interface Shape {}`,
  },
  "a side effect": {
    "use.ts": `import { Shape } from "./shape"; import "./shape";`,
    "shape.ts": `export interface Shape {}`,
  },
  "export * of types": {
    "use.ts": `export * from "./shape";`,
    "shape.ts": `export interface Shape {}`,
  },
  "a JavaScript file": {
    "use.js": `import { Shape } from "./shape";`,
    "shape.ts": `export interface Shape {}`,
  },
  verbatimModuleSyntax: {
    "tsconfig.json": `{ "compilerOptions": { "verbatimModuleSyntax": true } }`,
    "use.ts": `import { Shape } from "./shape";`,
    "shape.ts": `export interface Shape {}`,
  },
  "verbatimModuleSyntax through extends": {
    "base.json": `{ "compilerOptions": { "verbatimModuleSyntax": true } }`,
    "tsconfig.json": `{ "extends": "./base.json" }`,
    "use.ts": `import { Shape } from "./shape";`,
    "shape.ts": `export interface Shape {}`,
  },
  "verbatimModuleSyntax in the referenced config that covers the file": {
    "tsconfig.json": `{ "files": [], "references": [{ "path": "./tsconfig.node.json" }, { "path": "./tsconfig.app.json" }] }`,
    "tsconfig.node.json": `{ "include": ["vite.config.ts"], "compilerOptions": { "verbatimModuleSyntax": false } }`,
    "tsconfig.app.json": `{ "compilerOptions": { "verbatimModuleSyntax": true } }`,
    "use.ts": `import { Shape } from "./shape";`,
    "shape.ts": `export interface Shape {}`,
  },
  importsNotUsedAsValues: {
    "tsconfig.json": `{ "compilerOptions": { "importsNotUsedAsValues": "preserve" } }`,
    "use.ts": `import { Shape } from "./shape";`,
    "shape.ts": `export interface Shape {}`,
  },
};

const folderOf = (name: string) => name.replaceAll(/\W+/g, "-");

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
  let found: CycleRow[];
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
      // Another line brings only types from the same file.
      "lines/again.ts": `import type { Way } from "./way";\nimport { way } from "./way";\nexport const again = () => way as Way;`,
      "lines/way.ts": `import { again } from "./again";\nexport type Way = 1;\nexport const way = () => again;`,
      "lines/late.ts": `import type { Part } from "./parts";\nexport const late = () => import("./parts") as Part;`,
      "lines/parts.ts": `// Several lines, and the first one counts.\nexport {\n  late,\n} from "./late";\nexport type Part = any;`,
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
    const cases = { ...BRINGS_ONLY_TYPES, ...LOADS_THE_FILE };
    for (const [name, files] of Object.entries(cases)) {
      const folder = folderOf(name);
      for (const [file, source] of Object.entries(files)) {
        const back = file === "shape.ts" ? `import "./use"; ` : "";
        write({ [`${folder}/${file}`]: back + source });
      }
    }
    write({
      "late/use.ts": `import { Shape } from "./shape"; import("./shape");`,
      "late/shape.ts": `import "./use"; export interface Shape {}`,
    });
    run("--full");
    found = cycles();
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("names the line of the import that a way begins with", () => {
    const lines = found
      .filter((row) => row.file_path.startsWith("lines/"))
      .map((row) => `${row.file_path}:${row.line_start} ${row.kind}`);
    expect(lines.toSorted()).toEqual([
      "lines/again.ts:2 static",
      "lines/late.ts:2 lazy",
      "lines/parts.ts:2 lazy",
      "lines/way.ts:1 static",
    ]);
  });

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

  it.each(Object.keys(BRINGS_ONLY_TYPES))(
    "leaves out an import without the word type: %s",
    (name) => {
      expect(pathsIn(found, folderOf(name))).toEqual([]);
    },
  );

  it.each(Object.keys(LOADS_THE_FILE))("counts %s", (name) => {
    const rows = pathsIn(found, folderOf(name));
    expect(rows).toHaveLength("barrel.ts" in LOADS_THE_FILE[name]! ? 3 : 2);
    expect(rows.every((row) => row.startsWith("static: "))).toBe(true);
  });

  it("shows an import that brings only types as a type link, or as lazy next to an import()", () => {
    expect(pathsIn(withTypes(), "an-interface")).toEqual([
      "type: shape.ts -> use.ts -type-> shape.ts",
      "type: use.ts -type-> shape.ts -> use.ts",
    ]);
    expect(pathsIn(found, "late")).toEqual([
      "lazy: shape.ts -> use.ts -lazy-> shape.ts",
      "lazy: use.ts -lazy-> shape.ts -> use.ts",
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
