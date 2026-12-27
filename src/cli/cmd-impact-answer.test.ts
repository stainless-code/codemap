import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";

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
  "fields/tap.ts": `export function tap() { return 1; }
export function count() { return 1; }`,
  "fields/pad.ts": `import { count, tap } from "./tap";
export class Pad {
  onTap = wrap(() => { tap(); });
  onHold = wrap(1, function hold() { [1].forEach(() => tap()); });
  taps = count();
  @logged(() => count()) label = "pad";
  @logged(() => count()) onDrop = wrap(() => { tap(); });
  handle() { this.onTap(); }
}
export function createsPad() { return new Pad(); }
export function taps(pad: Pad) { pad.onTap(); }`,

  "again.ts": `export function again() { again(); }
export function starts() { again(); }`,
  "crowded.ts": `export class Crowd { target() {} }
export function first(crowd: Crowd) { crowd.target(); }
export function second() { first(); }
export function third() { second(); }
export function fourth() { third(); }
export const handlers = [first, second, third, fourth];`,
  "any.ts": `${Array.from({ length: 6 }, (_, n) => `export function other${n}(any) { any.target(); any.first(); any.second(); any.third(); any.fourth(); }`).join("\n")}`,

  "wide/column.ts": `import { save } from "../lib/save";
export function wide() { const savepoint = "${"b".repeat(150)}é"; save(42); }`,
  ...Object.fromEntries(
    Array.from({ length: 12 }, (_, n) => [
      `spread/f${n}/user.ts`,
      `import { spread } from "../../spread";\nexport function use${n}() { spread(); }`,
    ]),
  ),
  "spread.ts": "export function spread() {}",
  "unsure/hooks.ts": "export function pick() {}",
  "unsure/sure.ts": `import { pick } from "./hooks";
${Array.from({ length: 9 }, (_, n) => `export function sure${n}() { pick(); }`).join("\n")}`,
  "unsure/guess.ts": `import { useHooks } from "some-package";
const { pick } = useHooks();
${Array.from({ length: 4 }, (_, n) => `export function guess${n}() { pick(); }`).join("\n")}`,

  ...Object.fromEntries(
    ["a", "b", "c", "d", "e", "f"].map((name) => [
      `same/${name}.ts`,
      `export function same() {}${name < "c" ? "\nexport function few() {}" : ""}`,
    ]),
  ),
  "same/use.ts": `import { same as a, few } from "./a";
import { same as b } from "./b";
import { same as e } from "./e";
export function one() { a(); few(); }
export function two() { a(); b(); }
export function three() { e(); }
export function four() { b(); }
export function five() { b(); }`,

  "plain/kinds.ts": `export const LIMIT = 5;
export const made = make();
export type Id = string;
export enum Color { Red }
export const unused = 1;`,
  "plain/read.ts": `import { type Id, Color, LIMIT, made } from "./kinds";
export const twice = LIMIT * 2;
export function read(id: Id) { return LIMIT + Color.Red; }
export const handlers = [made];`,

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

const SAVE = `\`save\` has 4 direct callers (5 calls) in 4 files, 1 of them a test file. codemap knows of no missing one. 1 more caller is behind these, up to 2 steps away.

Direct callers:
lib/near.ts
  3 near: save(1); (also line 4)
app/far.ts
  3 far: …${"x".repeat(86)}"; save(text);
wide/column.ts
  2 wide: …${"b".repeat(85)}é"; save(42); }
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
      calls: 2,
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

  it("counts every folder, also the ones it doesn't name", async () => {
    const { folders, more_folders } = await up("spread");
    expect(folders).toHaveLength(8);
    expect(more_folders).toEqual({ folders: 4, direct: 4 });
    const { out } = await project.run(["impact", "spread"]);
    expect(out).toContain("spread/f5 1, and 4 more folders with 4\n");
  });

  it("counts uncertain callers of a folder on their own", async () => {
    const { answer, folders } = await up("pick", "--in", "unsure/hooks.ts");
    expect(answer).toContain("has 9 direct callers in 1 file. 4 more callers");
    expect(folders).toEqual([{ folder: "unsure", direct: 9, uncertain: 4 }]);
    const { out } = await project.run([
      "impact",
      "pick",
      "--in",
      "unsure/hooks.ts",
    ]);
    expect(out).toContain("By folder: unsure 9 (+4 uncertain)\n");
  });

  it("names the files that define the name, with the callers of each", async () => {
    expect((await up("few")).answer).toStartWith(
      "2 files define `few`: same/a.ts (1 caller), same/b.ts (0 callers). This covers all of them, `--in <file>` picks one (`in` over MCP and HTTP). `few` has 1 direct caller",
    );
    expect((await up("same")).answer).toStartWith(
      "6 files define `same`: same/b.ts (3 callers), same/a.ts (2 callers), same/e.ts (1 caller) and 3 more files. This covers",
    );
    expect((await up("same", "--in", "same/a.ts")).answer).toStartWith(
      "`same` has 2 direct callers in 1 file.",
    );
  });

  it("leaves the rows out with --summary, without a word about shown rows", async () => {
    const { answer, matches, summary } = await up("hub", "--summary");
    expect(answer).toBe(
      "`hub` has 400 direct callers in 400 files. codemap knows of no missing one.",
    );
    expect([matches, summary.nodes]).toEqual([[], 400]);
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

  it("names the first lines of many calls", async () => {
    const { matches } = await up("often");
    expect(matches[0]).toMatchObject({ call_lines: [2, 3, 4, 5, 6], calls: 7 });
    const { out } = await project.run(["impact", "often"]);
    expect(out).toContain(
      "  2 uses: often(); (also lines 3, 4, 5, 6; 7 calls in all)",
    );
  });
});

describe("a target that is no function", () => {
  it.each([
    [
      "LIMIT",
      "a constant, so nothing calls it. 2 lines in 1 file use it, first plain/read.ts:2.",
    ],
    [
      "Id",
      "a type, so nothing calls it. 1 line in 1 file uses it, first plain/read.ts:3.",
    ],
    [
      "Color",
      "an enum, so nothing calls it. 1 line in 1 file uses it, first plain/read.ts:3.",
    ],
    [
      "unused",
      "a constant, so nothing calls it. codemap knows of no use of it.",
    ],
  ])("%s is named as what it is, with its uses", async (name, answer) => {
    const result = await up(name);
    expect(result.answer).toBe(`\`${name}\` is ${answer}`);
    expect(result.summary.terminated_by).toBe("exhausted");
    expect(result).not.toHaveProperty("note");
    expect(result).not.toHaveProperty("not_checked");
  });

  it("can hold a function when its value isn't written out", async () => {
    const { answer, note, summary } = await up("made");
    expect(answer).toBe(
      "`made` is a constant, and codemap knows of no call of it. 1 line in 1 file uses it, first plain/read.ts:4.",
    );
    expect(note).toBe(
      "If it holds a function, such a line may lead to a call (`not_checked`).",
    );
    expect(summary.terminated_by).toBe("not_everything_checked");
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

  it("leads on to the callers of the field, not to who creates the class", async () => {
    const callersOf = async (target: string) =>
      (await up(target)).matches.map(
        ({ depth, edge, name }) => `${depth} ${edge} ${name}`,
      );
    expect(await callersOf("tap")).toEqual([
      "1 called_by onTap",
      "1 called_by onHold",
      "1 called_by onDrop",
      "2 called_by handle",
      "2 called_by taps",
      "2 created_by Pad",
    ]);
    expect(await callersOf("count")).toEqual([
      "1 called_by taps",
      "1 called_by label",
      "1 called_by onDrop",
      "2 called_by createsPad",
    ]);
  });

  it("isn't the function itself, but the answer says that it calls itself", async () => {
    const { answer, matches } = await up("onTurn");
    expect(matches.map(({ edge, name }) => `${edge} ${name}`)).toEqual([
      "created_by Keys",
    ]);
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
      "`Shape` is an interface, so nothing calls it. 2 lines in 2 files use it, first types/shape.ts:2. Classes and interfaces: 1 extends it, 1 implements it, 1 more extends or implements one of those.",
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
    expect(out).toContain(`Extend or implement it:
types/shape.ts
  2 Solid
types/shapes.ts
  2 Square

Extend or implement one of those, step 2:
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

describe("an index that is older than the files", () => {
  let changed: ReturnType<typeof createRenameProject>;

  beforeAll(async () => {
    changed = createRenameProject();
    await changed.index({
      "package.json": "{}",
      ".codemap/config.json": '{ "autoIndex": false }',
      "a.ts": `export function save() {}\nexport function one() { save(); }`,
      "b.ts": `import { save } from "./a";\nexport function two() { save(); }`,
      "c.ts": `import { save } from "./a";\nexport function three() { save(); }`,
    });
    changed.write({ "b.ts": `import { save } from "./a";\n\n\n// save()` });
    rmSync(join(changed.root, "c.ts"));
  });

  afterAll(() => changed.remove());

  const OUTDATED = `\`save\` has 3 direct callers in 3 files.
The index may be outdated, so something can be missing here. Working tree has 2 unindexed change(s); run \`codemap\` or enable watch before trusting structural queries. The code of some calls is left out, because the file changed after the last index: b.ts. The code of some calls is left out, because the file is gone or can't be read: c.ts.

Direct callers:
a.ts
  2 one: export function one() { save(); }
b.ts
  2 two
c.ts
  2 three`;

  it("is said in the text on every surface, once in the terminal", async () => {
    const terminal = await changed.run(["impact", "save", "--direction", "up"]);
    expect(terminal.out.trimEnd()).toBe(OUTDATED);
    expect(terminal.err).toBe("");
    const args = { target: "save", direction: "up" };
    expect((await askMcp(changed.root, "impact", args))[0]).toBe(OUTDATED);
    expect((await askHttp(changed.root, "impact", args)).body).toBe(OUTDATED);
  });

  it("is said for a file, too", async () => {
    const { out } = await changed.run(["impact", "a.ts", "--direction", "up"]);
    expect(out).toStartWith(
      "`a.ts` has direct imports in 2 files.\nThe index may be outdated",
    );
  });
});
