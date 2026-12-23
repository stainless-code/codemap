/** Imports of own packages by name, with and without an install (#625). */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { createRenameProject } from "../test-helpers/rename-project";

const LIMIT_MS = 60_000;
const X = "export const x = 1;\n";
let project: ReturnType<typeof createRenameProject>;

beforeEach(() => {
  project = createRenameProject();
});

afterEach(() => {
  project.remove();
});

type Files = Record<string, string | object>;

function write(files: Files): void {
  for (const [name, body] of Object.entries(files)) {
    const path = join(project.root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body));
  }
}

const remove = (path: string) =>
  rmSync(join(project.root, path), { recursive: true });

function link(name: string, folder: string): void {
  const target = join(project.root, "node_modules", name);
  mkdirSync(dirname(target), { recursive: true });
  symlinkSync(join(project.root, folder), target, "junction");
}

async function full(): Promise<string> {
  const run = await project.run(["--full"]);
  expect(run.exitCode, run.out + run.err).toBe(0);
  return run.out;
}

async function json(command: string, ...args: string[]) {
  const run = await project.run([command, "--json", ...args]);
  expect(run.exitCode, run.out + run.err).toBe(0);
  return JSON.parse(run.out);
}

/** Where the import in a file leads; the index is updated first. */
async function targetOf(file = "app/use.ts"): Promise<string | null> {
  const [row] = await json(
    "query",
    `SELECT resolved_path FROM imports WHERE file_path = '${file}'`,
  );
  return row.resolved_path;
}

const importing = (specifier: string) =>
  `import { x } from "${specifier}";\nexport const y = x;\n`;
const WORKSPACE = {
  "package.json": { private: true, workspaces: ["packages/*", "app"] },
  "app/package.json": { name: "app" },
};
const lib = (manifest: object) => ({
  "packages/lib/package.json": { name: "@me/lib", ...manifest },
});
const SOURCE = "packages/lib/src/index.ts";
const BUILD = { main: "./dist/index.js", types: "./dist/index.d.ts" };

/** Name, specifier, target, manifest, source files, built files. */
const CASES: [
  string,
  string,
  string | null,
  object,
  Files | string[],
  string[]?,
][] = [
  ["a source as `main`", "@me/lib", SOURCE, { main: "src/index.ts" }, [SOURCE]],
  ["an index file", "@me/lib", "packages/lib/index.ts", {}, ["index.ts"]],
  ["a file", "@me/lib/a/b", "packages/lib/a/b.tsx", {}, ["a/b.tsx"]],
  ["a folder", "@me/lib/a", "packages/lib/a/index.ts", {}, ["a/index.ts"]],
  [
    "a hand-written declaration",
    "@me/lib/Calendar",
    "packages/lib/Calendar.d.ts",
    {},
    ["Calendar.d.ts"],
  ],
  [
    "a hand-written declaration in `exports`",
    "@me/lib/a",
    "packages/lib/types/a.d.ts",
    { exports: { "./*": { types: "./types/*.d.ts" } } },
    ["types/a.d.ts"],
  ],
  [
    "`exports` with a pattern",
    "@me/lib/a/b",
    "packages/lib/src/a/b.ts",
    { exports: { "./*": "./src/*.ts", "./a/c": "./no.ts" } },
    ["src/a/b.ts"],
  ],
  [
    "a path that `exports` leaves out",
    "@me/lib/src/index",
    null,
    { exports: { ".": "./src/index.ts" } },
    [SOURCE],
  ],
  ["a build", "@me/lib", SOURCE, BUILD, [SOURCE], ["index.js", "index.d.ts"]],
  [
    "a build in `exports`",
    "@me/lib/sub",
    "packages/lib/src/sub/index.ts",
    {
      exports: {
        "./sub": {
          types: "./dist/sub/index.d.ts",
          import: "./dist/sub/index.mjs",
          require: "./dist/other.cjs",
        },
      },
    },
    ["src/sub/index.ts", "src/other.ts"],
    ["sub/index.d.ts", "sub/index.mjs", "other.cjs"],
  ],
  [
    "a build per format",
    "@me/lib",
    SOURCE,
    { main: "dist/cjs/index.js", module: "dist/esm/index.js" },
    [SOURCE],
    ["cjs/index.js", "esm/index.js"],
  ],
  [
    "a bundle whose types name the source",
    "@me/lib",
    SOURCE,
    { module: "dist/lib.js", types: "dist/index.d.ts" },
    [SOURCE],
    ["lib.js", "index.d.ts"],
  ],
  [
    "a build that a tsconfig describes",
    "@me/lib/util",
    "packages/lib/code/util.ts",
    { exports: { "./*": "./dist/*.js" } },
    {
      "tsconfig.json": { references: [{ path: "./tsconfig.build.json" }] },
      "tsconfig.build.json":
        '{ "compilerOptions": { "outDir": "${configDir}/dist", "rootDir": "code" } }',
      "code/util.ts": X,
      "src/util.ts": X,
    },
    ["util.js"],
  ],
  [
    "the code, when the types come from another file",
    "@me/lib",
    "packages/lib/src/b.ts",
    {
      exports: {
        ".": { types: "./dist/a.d.ts", default: "./dist/b.js" },
      },
    },
    {
      "tsconfig.json": { compilerOptions: { outDir: "dist", rootDir: "src" } },
      "src/a.ts": X,
      "src/b.ts": X,
    },
    ["a.d.ts", "b.js"],
  ],
  [
    "types that a tsconfig puts below the repository's folders",
    "@me/lib/util",
    "packages/lib/src/util.ts",
    {
      exports: {
        "./*": { types: "./dist/lib/src/*.d.ts", default: "./dist/index.js" },
      },
    },
    {
      "tsconfig.json": {
        compilerOptions: { outDir: "dist", rootDir: ".." },
      },
      "src/util.ts": X,
      "src/index.ts": X,
    },
    ["lib/src/util.d.ts", "index.js"],
  ],
];

describe("an own package leads to its source by name", () => {
  for (const [name, specifier, target, manifest, sources, built = []] of CASES)
    it(
      `${name}, not installed, linked, and built`,
      async () => {
        const files = Array.isArray(sources)
          ? Object.fromEntries(
              sources.map((path) => [path.replace("packages/lib/", ""), X]),
            )
          : sources;
        write({
          ...WORKSPACE,
          ...lib(manifest),
          ...Object.fromEntries(
            Object.entries(files).map(([path, body]) => [
              `packages/lib/${path}`,
              body,
            ]),
          ),
          "app/use.ts": importing(specifier),
        });
        await full();
        expect(await targetOf()).toBe(target);

        link("@me/lib", "packages/lib");
        await full();
        expect(await targetOf()).toBe(target);

        for (const path of built) write({ [`packages/lib/dist/${path}`]: X });
        await full();
        expect(await targetOf()).toBe(target);
      },
      LIMIT_MS,
    );

  it(
    "by its own name, for a file inside",
    async () => {
      write({
        "package.json": { name: "me", exports: { "./*": "./dist/*.js" } },
        "src/internal.ts": X,
        "test/use.ts": importing("me/internal"),
      });
      await full();
      expect(await targetOf("test/use.ts")).toBe("src/internal.ts");
    },
    LIMIT_MS,
  );

  it(
    "from a pnpm workspace with nested and excluded folders",
    async () => {
      write({
        "pnpm-workspace.yaml":
          "packages:\n  - ./libs/**\n  - '!**/fixtures/**'\n",
        "libs/a/b/package.json": { name: "b" },
        "libs/a/b/index.ts": X,
        "libs/a/fixtures/c/package.json": { name: "c" },
        "libs/a/fixtures/c/index.ts": X,
        "b.ts": importing("b"),
        "c.ts": importing("c"),
      });
      await full();
      expect(await targetOf("b.ts")).toBe("libs/a/b/index.ts");
      expect(await targetOf("c.ts")).toBeNull();
    },
    LIMIT_MS,
  );

  it(
    "for `affected`, `require`, `import()` and `export … from`",
    async () => {
      write({
        ...WORKSPACE,
        ...lib(BUILD),
        [SOURCE]: 'export * from "./deep";\n',
        "packages/lib/src/deep.ts": X,
        "packages/lib/src/alone.ts": X,
        "app/a.test.ts": importing("@me/lib"),
        "app/b.test.ts": 'export const l = () => import("@me/lib");\n',
        "app/c.test.ts": 'export * from "@me/lib";\n',
        "app/d.test.js": 'const { x } = require("@me/lib");\nx;\n',
      });
      const tests = ["a.test.ts", "b.test.ts", "c.test.ts", "d.test.js"];
      const rows = tests.map((name) => ({
        test_path: `app/${name}`,
        impact_depth: 2,
      }));
      for (let run = 0; run < 2; run++) {
        const found = await json("affected", "packages/lib/src/deep.ts");
        expect(found).toMatchObject(rows);
        expect(JSON.stringify(found)).not.toContain("package_fallback");
        expect(await json("affected", "packages/lib/src/alone.ts")).toEqual([]);
        await full();
      }
    },
    LIMIT_MS,
  );

  it(
    "for `affected` when the source is deleted",
    async () => {
      write({ ...WORKSPACE, ...lib(BUILD), [SOURCE]: X });
      write({ "app/a.test.ts": importing("@me/lib") });
      for (const built of [false, true]) {
        if (built) write({ "packages/lib/dist/index.js": X, [SOURCE]: X });
        await full();
        remove(SOURCE);
        expect(await json("affected", SOURCE)).toMatchObject([
          { test_path: "app/a.test.ts", impact_depth: 1 },
        ]);
      }
    },
    LIMIT_MS,
  );

  it(
    "for `rename`",
    async () => {
      write({
        ...WORKSPACE,
        ...lib(BUILD),
        [SOURCE]: "export const fn = () => 1;\n",
        "app/use.ts": 'import { fn } from "@me/lib";\nfn();\n',
        "app/all.ts": 'import * as lib from "@me/lib";\nlib.fn();\n',
      });
      await full();
      const run = await project.run(["rename", "fn", "go", "--yes"]);
      expect(run.exitCode, run.out + run.err).toBe(0);
      expect(project.read([SOURCE, "app/use.ts", "app/all.ts"])).toEqual({
        [SOURCE]: "export const go = () => 1;\n",
        "app/use.ts": 'import { go } from "@me/lib";\ngo();\n',
        "app/all.ts": 'import * as lib from "@me/lib";\nlib.go();\n',
      });
    },
    LIMIT_MS,
  );
});

describe("a package from npm stays external", () => {
  const files = {
    ...WORKSPACE,
    ...lib({ version: "2.0.0", main: "src/index.ts" }),
    [SOURCE]: X,
    "app/use.ts": importing("@me/lib"),
  };

  it(
    "when a copy is installed, also one without the file",
    async () => {
      const copy = "app/node_modules/@me/lib";
      write({
        ...files,
        [`${copy}/package.json`]: { name: "@me/lib", main: "index.js" },
        [`${copy}/index.js`]: X,
        "app/missing.ts": importing("@me/lib/src/index"),
      });
      const out = await full();
      expect(await targetOf()).toBe(`${copy}/index.js`);
      expect(await targetOf("app/missing.ts")).toBeNull();
      expect(out).toMatch(/external:\s+2/);
    },
    LIMIT_MS,
  );

  it(
    "when the workspace asks for another version",
    async () => {
      write(files);
      for (const [range, target] of [
        ["workspace:*", SOURCE],
        ["^2.0.0", SOURCE],
        ["1.0.0", null],
        ["*", SOURCE],
        ["npm:other@2.0.0", null],
      ] as const) {
        write({
          "app/package.json": {
            name: "app",
            dependencies: { "@me/lib": range },
          },
        });
        expect(await targetOf(), range).toBe(target);
        expect(await full()).toMatch(
          target ? /external:\s+0/ : /external:\s+1/,
        );
        expect(await targetOf(), range).toBe(target);
      }
    },
    LIMIT_MS,
  );

  it(
    "when only a folder outside the workspace has its name",
    async () => {
      write({
        ...WORKSPACE,
        "integration/fastify/package.json": { name: "fastify" },
        "integration/fastify/index.ts": X,
        "app/use.ts": importing("fastify"),
      });
      expect(await full()).toMatch(/external:\s+1/);
      expect(await targetOf()).toBeNull();
    },
    LIMIT_MS,
  );
});

describe("an import whose source is not certain", () => {
  for (const [name, manifest, sources] of [
    ["is missing", { main: "src/gone.ts" }, []],
    ["has another name", { main: "dist/bundle.js" }, [SOURCE]],
    ["has two files", BUILD, [SOURCE, "packages/lib/src/index.tsx"]],
    ["has a folder too much", { main: "dist/cli/index.js" }, [SOURCE]],
    [
      "differs between the types and the code",
      { main: "dist/index.js", types: "dist/other.d.ts" },
      [SOURCE, "packages/lib/src/other.ts"],
    ],
    [
      "has types that name another place",
      { main: "dist/index.js", types: "dist/far/away.d.ts" },
      [SOURCE],
    ],
  ] as const)
    it(
      `counts as unresolved when it ${name}`,
      async () => {
        write({
          ...WORKSPACE,
          ...lib(manifest),
          ...Object.fromEntries(sources.map((path) => [path, X])),
          "app/use.ts": importing("@me/lib"),
        });
        const out = await full();
        expect(await targetOf()).toBeNull();
        expect(out).toMatch(/unresolved:\s+1/);
        expect(out).toMatch(/@me\/lib\s+1/);
        expect(out).toContain("0.0% of local imports resolved");
      },
      LIMIT_MS,
    );
});

it(
  "counts as unresolved when only the types have a certain source",
  async () => {
    write({
      ...WORKSPACE,
      ...lib({ main: "dist/b.js", types: "dist/types/a.d.ts" }),
      "packages/lib/tsconfig.json": {
        compilerOptions: { declarationDir: "dist/types", rootDir: "src" },
      },
      "packages/lib/src/a.ts": X,
      "packages/lib/src/b.ts": X,
      "app/use.ts": importing("@me/lib"),
    });
    expect(await full()).toMatch(/unresolved:\s+1/);
    expect(await targetOf()).toBeNull();
  },
  LIMIT_MS,
);

describe("an update after an install", () => {
  const copy = "app/node_modules/@me/lib";
  const install = () =>
    write({
      [`${copy}/package.json`]: { name: "@me/lib", main: "index.js" },
      [`${copy}/index.js`]: X,
    });
  const targetAfter = async (change: () => void) => {
    change();
    const target = await targetOf();
    await full();
    expect(target).toBe(await targetOf());
    return target;
  };

  beforeEach(() =>
    write({
      ".gitignore": "node_modules\n",
      ...WORKSPACE,
      ...lib({ version: "2.0.0", main: "src/index.ts" }),
      [SOURCE]: X,
      "app/use.ts": importing("@me/lib"),
    }),
  );

  it(
    "finds a copy that came or went",
    async () => {
      await full();
      expect(await targetAfter(install)).toBe(`${copy}/index.js`);
      const update = { name: "@me/lib", main: "new.js", version: "1.1.0" };
      const updated = () =>
        write({ [`${copy}/package.json`]: update, [`${copy}/new.js`]: X });
      expect(await targetAfter(updated)).toBe(`${copy}/new.js`);
      expect(await targetAfter(() => remove(copy))).toBe(SOURCE);
      const other = "node_modules/.store/lib";
      write({ [`${other}/index.js`]: X });
      expect(await targetAfter(() => link("@me/lib", other))).toBe(
        `${other}/index.js`,
      );
      expect(await targetAfter(() => remove("node_modules"))).toBe(SOURCE);
    },
    LIMIT_MS,
  );

  it(
    "finds links, and rebuilds only when they lead elsewhere",
    async () => {
      await full();
      link("@me/lib", "packages/lib");
      expect((await project.run([])).out).not.toContain("full rebuild");
      expect(await targetAfter(() => {})).toBe(SOURCE);

      remove("node_modules");
      const twin = { "packages/twin/package.json": { name: "@me/lib" } };
      expect(await targetAfter(() => write(twin))).toBeNull();
      expect(await targetAfter(() => link("@me/lib", "packages/lib"))).toBe(
        SOURCE,
      );
    },
    LIMIT_MS,
  );
});

it(
  "a changed manifest, tsconfig or source updates the index",
  async () => {
    write({ ...WORKSPACE, [SOURCE]: X, "app/use.ts": importing("@me/lib") });
    await full();
    const step = async (change: () => void, target: string | null) => {
      change();
      expect(await targetOf()).toBe(target);
      await full();
      expect(await targetOf()).toBe(target);
    };
    await step(() => {}, null);
    await step(() => write(lib(BUILD)), SOURCE);
    await step(() => write(lib({ ...BUILD, name: "@me/new" })), null);
    await step(() => write(lib(BUILD)), SOURCE);
    await step(() => remove("packages/lib/package.json"), null);
    await step(() => write(lib(BUILD)), SOURCE);
    await step(() => remove(SOURCE), null);
    await step(() => write({ [SOURCE]: X }), SOURCE);
    const twin = "packages/lib/src/index.tsx";
    await step(() => write({ [twin]: X }), null);
    await step(() => remove(twin), SOURCE);
    const build = "packages/lib/dist/index.js";
    await step(() => write({ [build]: X, [twin]: X }), build);
    await step(() => remove(twin), SOURCE);
    remove(build);
    await step(() => write({ "package.json": { private: true } }), null);
    const pnpm = "pnpm-workspace.yaml";
    await step(() => write({ [pnpm]: "packages:\n  - packages/*\n" }), SOURCE);
    await step(() => write({ [pnpm]: "packages:\n  - app\n" }), null);
    await step(
      () => write({ "package.json": WORKSPACE["package.json"] }),
      SOURCE,
    );
    await step(
      () =>
        write({
          "packages/lib/code/index.ts": X,
          "packages/lib/tsconfig.json": {
            compilerOptions: { outDir: "dist", rootDir: "code" },
          },
        }),
      "packages/lib/code/index.ts",
    );
  },
  LIMIT_MS,
);
