import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import type { ImpactResult } from "../application/impact-answer";
import { askHttp, askMcp } from "../test-helpers/ask-server";
import { createRenameProject } from "../test-helpers/rename-project";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

installCodemapTestTeardown();

const LONG = "x".repeat(200);

const FILES: Record<string, string> = {
  "package.json": "{}",
  ".gitignore": ".codemap",

  "lib/save.ts": "export function save(value?: unknown) { return value; }",
  "lib/near.ts": `import { save } from "./save";
export function near() {
  save(1);
  save(2);
}`,
  "app/far.ts": `import { save } from "../lib/save";
export function far() {
  const text = "${LONG}"; save(text);
}
export function behindFar() { far(); }`,
  "lib/save.test.ts": `import { save } from "./save";
test("saves", () => { save(); });`,

  "hub/hub.ts": "export function hub() {}",
  ...Object.fromEntries(
    Array.from({ length: 400 }, (_, n) => [
      `${n < 300 ? "src/many" : "src/few"}/user${n}.ts`,
      `import { hub } from "../../hub/hub";\nexport function user${n}() { hub(); }`,
    ]),
  ),

  "types/shape.ts": `export interface Shape { area(): number; }
export interface Solid extends Shape { volume(): number; }
export abstract class Base { draw() {} }`,
  "types/shapes.ts": `import { Base, type Shape } from "./shape";
export class Square extends Base implements Shape { area() { return 1; } }
export class Tile extends Square {}`,
  "types/lost.ts": `import * as pkg from "some-package";
export class Lost extends pkg.Base {}`,
  "types/keep.ts": `import { Base } from "./shape";
export const kinds = [Base];`,

  "often/one.ts": `export function often() {}
export function uses() {
${"often();\n".repeat(7)}}`.replace("{}\n", "{} "),
  "often/two.ts": "export function often() {}",

  "fields/press.ts": "export function press() {}",
  "fields/keys.ts": `import { press } from "./press";
export class Keys {
  onKey = wrap(() => {
    press();
    press();
  });
  onPlain = () => press();
  static { press(); }
  onTurn = wrap(() => { this.onTurn(); });
}`,

  "again.ts": `export function again() { again(); }
export function starts() { again(); }`,
  "crowded.ts": `export class Crowd { target() {} }
export function first(crowd: Crowd) { crowd.target(); }
export function second() { first(); }
export function third() { second(); }
export function fourth() { third(); }
export const handlers = [first, second, third, fourth];`,
  "any.ts": `${Array.from({ length: 6 }, (_, n) => `export function other${n}(any) { any.target(); any.first(); any.second(); any.third(); any.fourth(); }`).join("\n")}`,

  "handed.ts": `export function tick() {}
export const timer = setInterval(tick, 5);`,
};

let project: ReturnType<typeof createRenameProject>;

const up = async (target: string, ...args: string[]) =>
  JSON.parse(
    (
      await project.run([
        "impact",
        target,
        "--direction",
        "up",
        "--json",
        ...args,
      ])
    ).out,
  ) as ImpactResult;

beforeAll(async () => {
  project = createRenameProject();
  await project.index(FILES);
}, 60_000);

afterAll(() => project.remove());

const SAVE = `\`save\` has 3 direct callers (4 calls) in 3 files, 1 of them a test file. codemap knows of no missing one. 1 more caller is behind these, up to 2 steps away.

Direct callers:
lib/near.ts
  3 near: save(1); (also line 4)
app/far.ts
  3 far: …${"x".repeat(86)}"; save(text);
lib/save.test.ts
  2 <module>: test("saves", () => { save(); });

Callers, step 2:
app/far.ts behindFar`;

describe("impact answers in words", () => {
  it("says how many, how sure and where, then the code of each call, code before tests", async () => {
    const { out } = await project.run(["impact", "save", "--direction", "up"]);
    expect(out.trimEnd()).toBe(SAVE);
  });

  it("says the same over MCP and HTTP, and gives rows as JSON", async () => {
    const args = { target: "save", direction: "up" };
    const [mcp] = await askMcp(project.root, "impact", args);
    expect(mcp).toBe(SAVE);
    expect((await askHttp(project.root, "impact", args)).body).toBe(SAVE);
    const [json] = await askMcp(project.root, "impact", {
      ...args,
      format: "json",
    });
    const { answer, matches } = JSON.parse(json!) as ImpactResult;
    expect(answer).toBe(SAVE.split("\n")[0]!);
    expect(matches[0]).toEqual({
      depth: 1,
      direction: "up",
      edge: "called_by",
      kind: "symbol",
      name: "near",
      file_path: "lib/near.ts",
      line_start: 2,
      call_lines: [3, 4],
      call: "save(1);",
    });
  });

  it("names the fact that could hide a caller", async () => {
    expect((await up("tick")).note).toBe(
      "No missing caller was found, but `tick` is used without a call in handed.ts:2 (`not_checked`).",
    );
  });

  it("starts with the count and the folders when there are 400 callers", async () => {
    const { out } = await project.run(["impact", "hub"]);
    expect(out.slice(0, 400)).toStartWith(
      `\`hub\` has 400 direct callers in 400 files. codemap knows of no missing one. Shown: the nearest 50 of 400 rows, \`limit\` 400 shows all.

By folder: src/many 300, src/few 100
`,
    );
    expect(out.length).toBeLessThan(5_000);
    expect((await up("hub", "--limit", "400")).matches).toHaveLength(400);
  });

  it("starts the same way for a file", async () => {
    const { out } = await project.run(["impact", "hub/hub.ts"]);
    expect(out).toStartWith(
      `\`hub/hub.ts\` has direct imports in 400 files. codemap knows of no missing one. Shown: the nearest 50 of 400 rows, \`limit\` 400 shows all.

By folder: src/many 300, src/few 100

Imported in:
src/few/ user300.ts, user301.ts`,
    );
  });

  it("doesn't take a file for unused that isn't in the index", async () => {
    expect((await up("lib/typo.ts")).answer).toBe(
      "`lib/typo.ts` is not in the index.",
    );
  });

  it("says why it followed nothing", async () => {
    expect((await up("save", "--via", "imports")).answer).toBe(
      "Nothing to follow: imports table is file-level; target resolved to a symbol.",
    );
  });

  it("names the first lines of many calls, and says when a name has several definitions", async () => {
    const { answer, matches } = await up("often");
    expect(answer).toStartWith(
      "2 files define `often`, and this covers all of them: `in` picks one, such as often/one.ts. `often` has 1 direct caller (7 calls) in 1 file.",
    );
    expect(matches[0]).toMatchObject({ call_lines: [2, 3, 4, 5, 6], calls: 7 });
    const { out } = await project.run(["impact", "often"]);
    expect(out).toContain(
      "  2 uses: often(); (also lines 3, 4, 5, 6 and 2 more)",
    );
  });
});

describe("a caller in a field of a class", () => {
  it("has the name of the field, not of the class, when a function wraps it", async () => {
    const { answer, matches } = await up("press");
    expect(answer).toBe(
      "`press` has 3 direct callers (4 calls) in 1 file. codemap knows of no missing one.",
    );
    expect(
      matches.map(
        ({ name, line_start, call_lines }) =>
          `${name} ${line_start}: ${call_lines?.join()}`,
      ),
    ).toEqual(["onKey 3: 4,5", "onPlain 7: 7", "Keys 2: 8"]);
  });

  it("isn't the function itself, but the answer says that it calls itself", async () => {
    const { answer, matches } = await up("onTurn");
    expect(matches).toEqual([]);
    expect(answer).toStartWith("`onTurn` has no direct caller. It also calls");
    expect((await up("again")).answer).toBe(
      "`again` has 1 direct caller in 1 file. It also calls itself. codemap knows of no missing one.",
    );
  });

  it("counts the first doubt about the function itself, also behind three others", async () => {
    const { note, not_checked } = await up("target", "--depth", "0");
    expect(not_checked?.more_same_name).toBeGreaterThan(0);
    expect(note).toContain("uses of the name `target` are on objects");
  });
});

describe("impact of a class or an interface", () => {
  it("lists what extends or implements it, also through others", async () => {
    const { answer, matches } = await up("Shape");
    expect(answer).toBe(
      "`Shape` has no direct caller. codemap knows of no place that may call it. Classes and interfaces: 1 extends it, 1 implements it, 1 more is below these.",
    );
    expect(
      matches.map(
        ({ depth, edge, name, file_path, line_start }) =>
          `${depth} ${edge} ${name} ${file_path}:${line_start}`,
      ),
    ).toEqual([
      "1 extended_by Solid types/shape.ts:2",
      "1 implemented_by Square types/shapes.ts:2",
      "2 extended_by Tile types/shapes.ts:3",
    ]);
    const { out } = await project.run(["impact", "Shape"]);
    expect(out).toContain(`Extended or implemented by:
types/shape.ts
  2 Solid
types/shapes.ts
  2 Square

Extended or implemented by, step 2:
types/shapes.ts
  3 Tile`);
  });

  it("names a base of the same name that it can't resolve", async () => {
    const { note, not_checked } = await up("Base");
    expect(note).toEndWith(
      "`Lost` in types/lost.ts:2 extends or implements a `Base` that codemap can't resolve.",
    );
    expect(not_checked?.passed_on).toEqual([
      { name: "Base", first_use: "types/keep.ts:2", uses: 1 },
    ]);
  });
});

describe("the code of a call", () => {
  it("is left out when the file changed after the last index", async () => {
    const changed = createRenameProject();
    try {
      await changed.index({
        "package.json": "{}",
        ".codemap/config.json": '{ "autoIndex": false }',
        "a.ts": `export function save() {}\nexport function one() { save(); }`,
        "b.ts": `import { save } from "./a";\nexport function two() { save(); }`,
      });
      changed.write({ "b.ts": `import { save } from "./a";\n\n\n// save()` });
      const { out } = await changed.run([
        "impact",
        "save",
        "--direction",
        "up",
      ]);
      expect(out).toContain(
        "The code of these calls is left out, because the file changed after the last index: b.ts.",
      );
      expect(out).toContain(`a.ts
  2 one: export function one() { save(); }
b.ts
  2 two
`);
    } finally {
      changed.remove();
    }
  });
});
