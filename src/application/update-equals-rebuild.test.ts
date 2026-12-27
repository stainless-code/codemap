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
import {
  seededRandom,
  WORKSPACE_VARIANTS,
} from "../test-helpers/workspace-variants";
import * as bindingsEngine from "./bindings-engine";
import * as callResolver from "./call-resolver";
import { runCodemapIndex } from "./run-index";

installCodemapTestTeardown();
const makeFolder = tempDirs();

const UI = "packages/ui/package.json";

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
  for (const [path, [text]] of Object.entries(WORKSPACE_VARIANTS))
    write(path, text!);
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
  it.each(Object.entries(WORKSPACE_VARIANTS))(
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
      const next = seededRandom(seed);
      const paths = Object.keys(WORKSPACE_VARIANTS);
      const steps: string[] = [];
      for (let step = 0; step < 60; step++) {
        const changed = new Set<string>();
        const deleted = new Set<string>();
        for (let edits = next(3) || 1; edits > 0; edits--) {
          const path = paths[next(paths.length)]!;
          const variants = WORKSPACE_VARIANTS[path]!;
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
      write(UI, WORKSPACE_VARIANTS[UI]![1]!);
      const files = Object.keys(WORKSPACE_VARIANTS).filter(
        (path) => path !== UI,
      );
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
    const text = WORKSPACE_VARIANTS[BASE]![0]!;
    for (const unseen of [
      `// a comment\n${text}`,
      `${text}\nfunction hidden() {}`,
      text.replace("save() {}", "save() { const a = () => 1; return a(); }"),
    ]) {
      expect(await boundAfter(BASE, unseen)).toEqual([BASE]);
      expect(await differences()).toEqual({});
    }
  });

  it("of a class reaches behind a barrel only the calls that go through it", async () => {
    const box = "export class Box { open() {} }\nexport function other() {}";
    write("lib/box.ts", box);
    write("lib/index.ts", 'export * from "./box";');
    write(
      "lib/uses-box.ts",
      'import { Box } from "./index";\nnew Box().shut();',
    );
    write("lib/uses-other.ts", 'import { other } from "./index";\nother();');
    await update(["lib/box.ts", "lib/index.ts"]);
    await update(["lib/uses-box.ts", "lib/uses-other.ts"]);
    const spy = spyOn(callResolver, "resolveCalls");
    try {
      write("lib/box.ts", box.replace("open() {}", "open() {} shut() {}"));
      await update(["lib/box.ts"]);
      expect([...(spy.mock.calls.at(-1)?.[1]?.filePaths ?? [])].sort()).toEqual(
        ["lib/box.ts", "lib/uses-box.ts"],
      );
    } finally {
      spy.mockRestore();
    }
    expect(await differences()).toEqual({});
  });

  it("of a name reaches the files that import the name", async () => {
    const text = WORKSPACE_VARIANTS[BASE]![0]!;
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
