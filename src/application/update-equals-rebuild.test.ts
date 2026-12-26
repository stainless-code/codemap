import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { resolveCodemapConfig } from "../config";
import type { CodemapDatabase } from "../db";
import { configureResolver } from "../resolver";
import { initCodemap } from "../runtime";
import { openCodemapDatabase } from "../sqlite-db";
import { indexRows } from "../test-helpers/index-rows";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";
import { tempDirs } from "../test-helpers/temp-dirs";
import * as bindingsEngine from "./bindings-engine";
import { runCodemapIndex } from "./run-index";

installCodemapTestTeardown();
const makeFolder = tempDirs();

/**
 * Every file switches between these texts. Within one file they differ in what
 * others can see of it, or only in what they can't.
 */
const VARIANTS: Record<string, string[]> = {
  "package.json": [
    '{ "name": "@w/root", "workspaces": ["packages/*"] }',
    '{ "name": "@w/root" }',
  ],
  "packages/core/src/engine.ts": [
    "export class Part { turn() {} }\nexport class Engine { part = new Part(); start() {} }",
    "// a comment\nfunction hidden() {}\nexport class Part { turn() { hidden(); } }\nexport class Engine { part = new Part(); start() { const turn = 1; return turn; } }",
    "export class Part { turn() {} spin() {} }\nexport class Engine { part = new Part(); start() {} static start() {} }",
    "export class Part { spin() {} }\nexport class Engine { part: unknown; start() {} }",
    "class Part { turn() {} }\nexport class Engine { #start() {} start() { this.#start(); } part = new Part(); }",
    "export interface Part { turn(): void }\nexport class Engine { part!: Part; start() {} }",
    "class Part { turn() {} }\nexport class Engine { part = new Part(); start() {} }",
    "class Part { spin() {} }\nexport class Engine { part = new Part(); start() {} }",
    "class Part { turn() {} }\nexport class Engine { part: unknown; start() {} }",
    'import { Part } from "./part";\nexport class Engine { part = new Part(); start() {} }',
    'import { Other as Part } from "./part";\nexport class Engine { part = new Part(); start() {} }',
    "class Part { turn() {} }\nexport class Engine { part = new Part(); static start() {} }",
    "export class Part { turn() {} }\nexport class Engine { part = new Part(); #start() {} }",
    "export class Part { turn() {} }\nexport class Engine { part = new Part(); start() {} }",
  ],
  "packages/core/src/base.ts": [
    "export class Base { save() {} static make() {} }\nexport function helper() {}",
    "export class Base { save() { helper(); } static make() {} }\nexport function helper() { return () => { class Base {} return Base; }; }",
    "export function helper() {}\nexport class Base { save() {} static make() {} }",
    "export class Base { static make() {} }\nexport function helper() {}\nfunction save() {}",
    "export class Root { save() {} }\nexport class Base extends Root { static make() {} }\nexport const helper = () => {};",
    "class Hidden { save() {} }\nexport { Hidden as Base };\nexport function helper(): void;\nexport function helper(a: number): void;\nexport function helper(a?: number) {}",
    "class Root { save() {} }\nexport class Base extends Root { static make() {} }\nexport function helper() {}",
    "class Root { load() {} }\nexport class Base extends Root { static make() {} }\nexport function helper() {}",
    "class Root { save() {} }\nexport class Base { static make() {} }\nexport function helper() {}",
    "class Root { save() {} }\nclass Other { save() {} }\nexport class Base extends Root { static make() {} }\nexport function helper() {}",
    "class Root { save() {} }\nclass Other { save() {} }\nexport class Base extends Other { static make() {} }\nexport function helper() {}",
  ],
  "packages/core/src/part.ts": [
    "export class Part { turn() {} }\nexport class Other { turn() {} }",
    "class Part { turn() {} }\nexport class Other { turn() {} }",
  ],
  "packages/core/src/store.ts": [
    'import { Base } from "./base";\nimport { Engine } from "./engine";\nexport class Store extends Base { engine = new Engine(); load() { this.save(); this.engine.start(); } }',
    'import { Base } from "./base";\nimport { Engine } from "./engine";\nconst local = 1;\nexport class Store extends Base { engine = new Engine(); load() { const load = local; this.save(); this.engine.start(); return load; } }',
    'import { Base as Store0 } from "./base";\nimport * as parts from "./engine";\nexport class Store extends Store0 { engine = new parts.Engine(); load() {} }',
    'import type { Engine } from "./engine";\nexport class Store { constructor(readonly engine: Engine) {} load() { this.engine.part.turn(); } }',
    'import { Engine } from "./types";\nimport { Base } from "./base";\nexport class Store extends Base { engine!: Engine; load() {} save() { super.save(); } }',
  ],
  "packages/core/src/types.ts": [
    'export interface Reader { read(): void }\nexport interface Users extends Reader { find(id: number): void; find(id: string): void }\nexport type { Engine } from "./engine";',
    "export interface Reader { read(): void }\nexport interface Users extends Reader { find(id: number): void; find(id: string): void }\nexport interface Engine { start(): void }\ninterface Unseen { read(): void }",
    "export interface Users { find(id: number): void }\nexport interface Users { read(): void }",
    "export namespace Users { export function find() {} }\nexport interface Reader { read(): void }",
  ],
  "packages/core/src/main.ts": [
    "export default function main() {}\nexport const settings = { save() {} };",
    "function other() {}\nexport default function main() { other(); }\nexport const settings = { save() { other(); } };",
    "function main() {}\nclass Main {}\nexport default Main;\nexport const settings = 1;",
    "export default class Main { save() {} }",
  ],
  "packages/core/src/index.ts": [
    'export * from "./base";\nexport * from "./store";\nexport { Engine, Part as Piece } from "./engine";\nexport type { Users, Reader } from "./types";\nexport { default as main } from "./main";',
    '// a comment\nexport * from "./base";\nexport * from "./store";\nexport { Engine, Part as Piece } from "./engine";\nexport type { Users, Reader } from "./types";\nexport { default as main } from "./main";',
    'export * from "./store";\nexport * from "./engine";\nexport * from "./types";\nexport * as core from "./base";',
    'export { Base as Store, helper } from "./base";\nexport { Store as Base } from "./store";',
    'import { Store } from "./store";\nexport { Store };\nexport class Engine { start() {} }',
  ],
  "packages/core/package.json": [
    '{ "name": "@w/core", "main": "./src/index.ts" }',
    '{ "name": "@w/core", "exports": { ".": "./src/index.ts", "./*": "./src/*.ts" } }',
  ],
  "app/use.ts": [
    'import { Store, Engine, helper, main } from "@w/core";\nexport function use(store: Store, engine?: Engine) { store.save(); store.load(); store.engine.start(); store.engine.part.turn(); engine?.start(); helper(); main(); Store.make(); new Store().load(); }',
    'import * as lib from "../packages/core/src";\nexport function use() { const store = new lib.Store(); store.save(); store.engine.start(); lib.helper(); }',
    'import { use as again } from "./child";\nexport function use() { again(); }',
  ],
  "app/child.ts": [
    'import { Store } from "../packages/core/src/index";\nexport class Child extends Store { save() { super.save(); } run() { this.load(); this.save(); } }\nexport function use() { new Child().run(); }',
    'import { Base as Parent } from "../packages/core/src/base";\nexport class Child extends Parent { run() { this.save(); Child.make(); } }\nexport const use = () => {};',
    'import main, { settings } from "../packages/core/src/main";\nexport class Child extends main { run() { this.save(); settings.save(); } }\nexport function use() { main(); }',
  ],
  "app/service.ts": [
    'import type { Users } from "../packages/core/src/types";\nimport { Child } from "./child";\nexport class Service implements Users { constructor(private users: Users, private child: Child) {} find() { this.users.find(1); this.child.save(); } read() { this.users.read(); this.child.engine.part.turn(); } }',
    'import type { Users } from "@w/core";\nimport { late } from "./late";\nexport class Service { users!: Users; find() { this.users.find(1); this.users.read(); late(); } }',
  ],
  "app/late.ts": [
    'export function late() {}\nexport { helper } from "../packages/core/src/base";',
    'import { use } from "./use";\nexport function late() { use(); }',
  ],
  "app/legacy.js": [
    'const { helper } = require("../packages/core/src/base");\nconst late = require("./late");\nmodule.exports = function legacy() { helper(); late.late(); };',
    'exports.legacy = function () {};\nimport("./late");',
  ],
  // `Part` of both.ts is a class, or nothing while the constant hides it.
  "app/hide/left.ts": [
    "export const other = 1;",
    "export const other = 1;\nexport const Part = 1;",
  ],
  "app/hide/right.ts": ["export class Part { turn() {} }"],
  "app/hide/both.ts": [
    'export * from "./left";\nexport * from "./right";',
    'export * from "./left";\nexport * from "./right";\nexport const Part = 1;',
  ],
  "app/hide/holder.ts": [
    'import { Part } from "./both";\nexport class Holder { part!: Part; }',
  ],
  "app/hide/use.ts": [
    'import { other } from "./left";\nimport { Holder } from "./holder";\nexport function use(h: Holder) { h.part.turn(); return other; }',
  ],
  "app/blocks.ts": [
    "export namespace Blocks { export const g = 1; }\nexport namespace Blocks { export function f() {} }",
    "export namespace Blocks { export const g = 1; export function f() {} }\nexport namespace Blocks { export function f() {} }",
  ],
  "app/use-blocks.ts": [
    'import { Blocks } from "./blocks";\nimport * as base from "../packages/core/src/base";\nexport function use() { Blocks.f(); base.helper(); }',
  ],
  // The class hierarchy of great.ts leads through a barrel that it doesn't name.
  "app/named.ts": [
    'export { Child } from "./child";',
    "",
    'export { Base as Child } from "../packages/core/src/base";',
    'import { Child } from "./child";\nexport { Child };',
  ],
  "app/grand.ts": [
    'import { Child } from "./named";\nexport class Grand extends Child {}',
  ],
  "app/great.ts": [
    'import { Grand } from "./grand";\nexport class Great extends Grand { go() { this.save(); super.save(); } }\nexport function use(grand: Grand) { grand.save(); }',
  ],
  "app/page.tsx": [
    'import legacy = require("./legacy");\nimport { Service } from "./service";\nimport { Child } from "./child";\nexport const Page = (props: { service: Service }) => { props.service.find(); legacy(); return <Child />; };',
    'import { Page as Other } from "@w/core/main";\nexport function Page() { return <Other title="a" />; }',
  ],
  "packages/ui/package.json": [
    '{ "name": "@w/ui", "dependencies": { "eslint": "9" }, "scripts": { "lint": "eslint . && tsc" } }',
    '{ "name": "@w/ui", "devDependencies": { "eslint": "8", "typescript": "5", "eslint-plugin-react": "7" }, "scripts": { "lint": "tsc" } }',
    '{ "name": "@w/ui", "peerDependencies": { "typescript": "5" }, "eslintConfig": { "plugins": ["react"] } }',
    '{ "name": "@w/ui", "dependencies": {',
  ],
  "packages/ui/.eslintrc.json": [
    '{ "plugins": ["react"] }',
    '{\n  "extends": "typescript"\n}',
  ],
  "packages/ui/setup.ts": [
    'import "typescript";\nexport const plugins = ["eslint-plugin-react"];',
    'export const plugins = [\n  "eslint",\n];',
  ],
};
const UI = "packages/ui/package.json";

/** The same steps for the same seed. */
function random(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 8) % below;
  };
}

let root: string;
let updated: CodemapDatabase;
let rebuilt: CodemapDatabase;

const write = (path: string, text: string): void => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};

const install = (name: string, bin: object): void =>
  write(`node_modules/${name}/package.json`, JSON.stringify({ name, bin }));

beforeEach(async () => {
  root = makeFolder("codemap-update-rebuild-");
  for (const [path, [text]] of Object.entries(VARIANTS)) write(path, text!);
  install("typescript", { tsc: "tsc.js" });
  initCodemap(resolveCodemapConfig(root, {}));
  configureResolver(root, null);
  updated = openCodemapDatabase(":memory:");
  rebuilt = openCodemapDatabase(":memory:");
  await runCodemapIndex(updated, { mode: "full", quiet: true });
});

afterEach(() => {
  updated.close();
  rebuilt.close();
});

type Rows = ReturnType<typeof indexRows>;

async function rebuild(): Promise<Rows> {
  await runCodemapIndex(rebuilt, { mode: "full", quiet: true });
  return indexRows(rebuilt);
}

/** Tables whose rows differ, with the first differing rows of each. */
async function differences(known?: Rows): Promise<Record<string, unknown>> {
  const wanted = known ?? (await rebuild());
  const ours = indexRows(updated);
  return Object.fromEntries(
    Object.keys(wanted).flatMap((table) => {
      const extra = ours[table]!.filter((row) => !wanted[table]!.includes(row));
      const missing = wanted[table]!.filter(
        (row) => !ours[table]!.includes(row),
      );
      const isEqual =
        ours[table]!.length === wanted[table]!.length &&
        ours[table]!.every((row, index) => row === wanted[table]![index]);
      return isEqual
        ? []
        : [[table, { extra: extra.slice(0, 3), missing: missing.slice(0, 3) }]];
    }),
  );
}

async function update(paths: readonly string[]): Promise<void> {
  await runCodemapIndex(updated, {
    mode: "files",
    files: [...paths],
    quiet: true,
  });
}

describe("an updated index", () => {
  it.each(Object.entries(VARIANTS))(
    "equals a rebuilt one after every single edit of %s",
    async (path, variants) => {
      const wanted: Rows[] = [];
      for (const text of variants) {
        write(path, text);
        wanted.push(await rebuild());
      }
      // 0 1 0 2 1 2 and back to 0: every pair in both directions, each once.
      const walk = variants.flatMap((_, one) =>
        variants.slice(one + 1).flatMap((_text, more) => [one, one + 1 + more]),
      );
      let from = 0;
      write(path, variants[from]!);
      for (const to of [...walk.slice(1), 0]) {
        write(path, variants[to]!);
        await update([path]);
        expect({
          from,
          to,
          different: await differences(wanted[to]),
        }).toEqual({ from, to, different: {} });
        from = to;
      }
    },
    120_000,
  );

  it.each([1, 2, 3])(
    "equals a rebuilt one after each of many random edits (seed %i)",
    async (seed) => {
      const next = random(seed);
      const paths = Object.keys(VARIANTS);
      const steps: string[] = [];
      for (let step = 0; step < 60; step++) {
        const changed = new Set<string>();
        const deleted = new Set<string>();
        for (let edits = next(3) || 1; edits > 0; edits--) {
          const path = paths[next(paths.length)]!;
          const variants = VARIANTS[path]!;
          const variant = next(variants.length);
          if (next(12) === 0) {
            rmSync(join(root, path), { force: true });
            changed.delete(path);
            deleted.add(path);
            steps.push(`delete ${path}`);
          } else {
            write(path, variants[variant]!);
            deleted.delete(path);
            changed.add(path);
            steps.push(`${path}: ${variant}`);
          }
        }
        await update([...changed, ...deleted]);
        expect({
          last: steps.slice(-3),
          different: await differences(),
        }).toEqual({ last: steps.slice(-3), different: {} });
      }
      expect(paths.some((path) => existsSync(join(root, path)))).toBe(true);
    },
    120_000,
  );
});

describe("the packages of an updated index", () => {
  it("get their commands from an install that changes no file", async () => {
    const commandsOf = (name: string) =>
      updated
        .query("SELECT commands FROM declared_packages WHERE package = ?")
        .get(name);
    expect(commandsOf("eslint")).toEqual({ commands: null });
    install("eslint", { eslint: "e.js", "eslint-init": "i.js" });
    await update([]);
    expect(commandsOf("eslint")).toEqual({
      commands: '["eslint","eslint-init"]',
    });
    expect(await differences()).toEqual({});

    install("@scope/tool", { one: "1.js" });
    write(UI, '{ "dependencies": { "@scope/tool": "1", "@scope/late": "1" } }');
    await update([UI]);
    expect(commandsOf("@scope/late")).toEqual({ commands: null });
    install("@scope/late", { late: "l.js" });
    await update([]);
    expect(commandsOf("@scope/late")).toEqual({ commands: '["late"]' });
    expect(await differences()).toEqual({});
  });

  it("find names in files that did not change", async () => {
    const SETUP = "packages/ui/setup.ts";
    const mentions = () =>
      updated
        .query<object>(
          "SELECT package, line_number, word FROM package_mentions WHERE file_path = ? ORDER BY 1",
        )
        .all(SETUP)
        .map((row) => Object.values(row).join(" "));
    const declare = async (...names: string[]) => {
      const dependencies = Object.fromEntries(names.map((name) => [name, "1"]));
      write(UI, JSON.stringify({ dependencies }));
      await update([UI]);
    };
    write(
      SETUP,
      'export const all = [\n  "run-late",\n  "late",\n  "new",\n];\n',
    );
    await update([SETUP]);
    expect(mentions()).toEqual([]);

    await declare("late", "new");
    expect(mentions()).toEqual(["late 3 late", "new 4 new"]);
    expect(await differences()).toEqual({});

    install("late", { "run-late": "l.js" });
    await update([]);
    expect(mentions()).toEqual(["late 2 run-late", "new 4 new"]);
    expect(await differences()).toEqual({});

    install("late", { other: "o.js" });
    await declare("late");
    expect(mentions()).toEqual(["late 3 late"]);
    expect(await differences()).toEqual({});
  });

  it("know the config files beside a package.json that comes later", async () => {
    const later = openCodemapDatabase(":memory:");
    try {
      write(UI, VARIANTS[UI]![1]!);
      const files = Object.keys(VARIANTS).filter((path) => path !== UI);
      await runCodemapIndex(later, { mode: "files", files, quiet: true });
      const mentionsIn = (db: CodemapDatabase) =>
        db
          .query(
            "SELECT word FROM package_mentions WHERE file_path = 'packages/ui/setup.ts' ORDER BY 1",
          )
          .all();
      expect(mentionsIn(later)).toEqual([]);
      await runCodemapIndex(later, { mode: "files", files: [UI], quiet: true });
      expect(mentionsIn(later)).toEqual([
        { word: "eslint-plugin-react" },
        { word: "typescript" },
      ]);
      expect(indexRows(later)).toEqual(await rebuild());
    } finally {
      later.close();
    }
  });
});

describe("an edit", () => {
  const BASE = "packages/core/src/base.ts";

  /** The files whose references were bound again. */
  async function boundAfter(path: string, text: string): Promise<string[]> {
    const spy = spyOn(bindingsEngine, "resolveBindings");
    try {
      write(path, text);
      await update([path]);
      return [...(spy.mock.calls.at(-1)?.[1] ?? [])].sort();
    } finally {
      spy.mockRestore();
    }
  }

  it("that others can't see leaves the files that import it alone", async () => {
    const text = VARIANTS[BASE]![0]!;
    for (const unseen of [
      `// a comment\n${text}`,
      `${text}\nfunction hidden() {}`,
      text.replace("save() {}", "save() { const a = () => 1; return a(); }"),
    ]) {
      expect(await boundAfter(BASE, unseen)).toEqual([BASE]);
      expect(await differences()).toEqual({});
    }
  });

  it("of a name reaches the files that import the name", async () => {
    const text = VARIANTS[BASE]![0]!;
    // `require` and `import * as` may use any name.
    const wholeModule = ["app/legacy.js", "app/use-blocks.ts"];
    expect(
      await boundAfter(BASE, `${text}\nexport const isNew = true;`),
    ).toEqual([...wholeModule, BASE]);
    expect(
      await boundAfter(
        BASE,
        text.replace("function helper() {}", "const helper = 1;"),
      ),
    ).toEqual([...wholeModule, "app/use.ts", BASE]);
    expect(await differences()).toEqual({});
  });
});
