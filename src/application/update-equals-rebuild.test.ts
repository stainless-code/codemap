import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
  existsSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import * as fs from "node:fs";
import { dirname, join } from "node:path";

import { resolveCodemapConfig } from "../config";
import { NEAREST_TSCONFIG } from "../constants";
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

const VARIANTS: typeof WORKSPACE_VARIANTS = {
  ...WORKSPACE_VARIANTS,
  "app/jobs.ts": [
    "function run() {}\nexport const jobs = { run };",
    "export const run = () => 1;\nexport const jobs = { all: { run }, run: run };",
    "function run() {}\nexport const jobs = { run, stop() { this.run = null; } };",
    'export { again as jobs } from "./replace-jobs";',
  ],
  "app/run-jobs.ts": [
    'import { jobs } from "./jobs";\nexport function go() { jobs.run(); }',
    'import * as all from "./jobs";\nexport function go() { all.jobs.all.run(); all.jobs["run"](); }',
  ],
  "app/replace-jobs.ts": [
    'import { jobs } from "./jobs";\njobs.run();',
    'import { jobs } from "./jobs";\njobs.run = null;',
    'import * as all from "./jobs";\nall.jobs.all.run = null;',
    "function run() {}\nexport const again = { run };\nagain.run();",
  ],
};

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
      const next = seededRandom(seed);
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

type MovingImport = [
  source: string,
  files: Record<string, string>,
  ...steps: [go: () => void, target: string | null][],
];

describe.each(["files", "incremental"] as const)(
  "a file outside the index that comes and goes, with an update of mode %s,",
  (mode) => {
    beforeEach(() => configureResolver(root, NEAREST_TSCONFIG));
    const at = (path: string) => join(root, path);
    const remove = (path: string) => () =>
      rmSync(at(path), { recursive: true });
    const add =
      (path: string, text = "export const g = 1;") =>
      () =>
        write(path, text);
    const link = (folder: string) => () => {
      rmSync(at("src/link"), { recursive: true, force: true });
      symlinkSync(at(folder), at("src/link"), "junction");
    };
    const TSCONFIG = JSON.stringify({
      compilerOptions: { paths: { "@/*": ["./dist/*", "./stubs/*"] } },
    });

    it.each<MovingImport>([
      [
        "./x.scss",
        {},
        [add("src/x.scss", "a {}"), "src/x.scss"],
        [remove("src/x.scss"), null],
      ],
      [
        "./dist/g",
        {},
        [add("src/dist/g.ts"), "src/dist/g.ts"],
        [remove("src/dist"), null],
        [add("src/dist/g/index.ts"), "src/dist/g/index.ts"],
        [add("src/dist/g.js"), "src/dist/g.js"],
      ],
      [
        "./linked/g",
        {},
        [add("dist/g.ts"), null],
        [
          () => symlinkSync(at("dist"), at("src/linked"), "junction"),
          "dist/g.ts",
        ],
        [remove("dist/g.ts"), null],
      ],
      ...["g", "sub/g"].map((name): MovingImport => [
        `./link/${name}`,
        {},
        [add(`dist/one/${name}.ts`), null],
        [add(`dist/two/${name}.ts`), null],
        [link("dist/one"), `dist/one/${name}.ts`],
        [link("dist/two"), `dist/two/${name}.ts`],
        [link("dist/one"), `dist/one/${name}.ts`],
      ]),
      [
        "@/g",
        { "tsconfig.json": TSCONFIG, "stubs/g.ts": "export const g = 0;" },
        [add("dist/g.ts"), "dist/g.ts"],
        [remove("dist"), "stubs/g.ts"],
      ],
      [
        "@own/ui/g",
        {
          "package.json": '{"private":true,"workspaces":["own/*"]}',
          "own/ui/package.json":
            '{"name":"@own/ui","exports":{"./*":"./dist/*.js"}}',
        },
        [add("own/ui/dist/g.js"), "own/ui/dist/g.js"],
        [remove("own/ui/dist"), null],
      ],
      [
        "#g",
        { "package.json": '{"name":"app","imports":{"#g":"./dist/g.js"}}' },
        [add("dist/g.js"), "dist/g.js"],
        [remove("dist"), null],
      ],
      [
        "later",
        {},
        [
          () => {
            install("later", {});
            write("node_modules/later/index.js", "");
          },
          "node_modules/later/index.js",
        ],
        [remove("node_modules/later"), null],
      ],
    ])("moves the import of %s", async (source, files, ...steps) => {
      const run = () =>
        runCodemapIndex(updated, { mode, files: [], quiet: true });
      const use = { "src/use.ts": `import { g } from "${source}";\ng;` };
      for (const [path, text] of Object.entries({ ...files, ...use })) {
        write(path, text);
      }
      await update([...Object.keys(files), ...Object.keys(use)]);
      for (const [go, target] of steps) {
        go();
        await run();
        expect(
          updated
            .query(
              "SELECT resolved_path FROM imports WHERE file_path = 'src/use.ts'",
            )
            .get(),
        ).toEqual({ resolved_path: target });
        expect(await differences()).toEqual({});
      }
    });

    it("is noticed on a disk that stores times in steps of two seconds", async () => {
      const { statSync } = fs;
      const inSteps = (time: number) => Math.floor(time / 2_000) * 2_000;
      const coarse = (path: string, options: fs.StatSyncOptions) => {
        const stat = statSync(path, options);
        if (stat?.isDirectory() !== true) return stat;
        return Object.assign(stat, {
          size: 0,
          mtimeMs: inSteps(Number(stat.mtimeMs)),
          ctimeMs: inSteps(Number(stat.ctimeMs)),
        });
      };
      const spy = spyOn(fs, "statSync").mockImplementation(coarse as never);
      try {
        write("src/use.ts", 'import "./x.scss";');
        await update(["src/use.ts"]);
        for (const go of [add("src/x.scss"), remove("src/x.scss")]) {
          go();
          await runCodemapIndex(updated, { mode, files: [], quiet: true });
          expect(await differences()).toEqual({});
        }
      } finally {
        spy.mockRestore();
      }
    });

    it("does so for a re-export and a dynamic import, too", async () => {
      write("src/again.ts", 'export * from "./dist/g";');
      write("src/late.ts", 'export const late = () => import("./dist/g");');
      await update(["src/again.ts", "src/late.ts"]);
      for (const go of [add("src/dist/g.ts"), remove("src/dist")]) {
        go();
        await runCodemapIndex(updated, { mode, files: [], quiet: true });
        expect(await differences()).toEqual({});
      }
    });
  },
);

it("an update resolves nothing again for a swap file or `.DS_Store`", async () => {
  write("src/use.ts", 'import "./dist/g";');
  await update(["src/use.ts"]);
  await update([]);
  const looksAnew = async (name: string) => {
    write(`src/${name}`, "");
    const run = await runCodemapIndex(updated, {
      mode: "files",
      files: [],
      quiet: true,
    });
    return run.idle !== true;
  };
  for (const name of [".DS_Store", ".use.ts.swp", ".#use.ts", "use.ts~"]) {
    expect([name, await looksAnew(name)]).toEqual([name, false]);
  }
  expect(await looksAnew("dist.png")).toBe(true);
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
