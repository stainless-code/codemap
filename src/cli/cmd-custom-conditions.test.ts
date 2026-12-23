/** Imports of own packages through `customConditions` in tsconfig (#565). */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { createRenameProject } from "../test-helpers/rename-project";

const LIMIT_MS = 60_000;
let project: ReturnType<typeof createRenameProject>;

beforeEach(() => {
  project = createRenameProject();
});

afterEach(() => {
  project.remove();
});

function write(files: Record<string, string | object>): void {
  for (const [name, body] of Object.entries(files)) {
    const path = join(project.root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body));
  }
}

function link(name: string, folder: string): void {
  const target = join(project.root, "node_modules", name);
  mkdirSync(dirname(target), { recursive: true });
  symlinkSync(join(project.root, folder), target, "junction");
}

async function json(command: string, ...args: string[]) {
  const run = await project.run([command, "--json", ...args]);
  expect(run.exitCode, run.out + run.err).toBe(0);
  return JSON.parse(run.out);
}

const full = async () =>
  expect((await project.run(["--full"])).exitCode).toBe(0);

/** Where each file's import leads, after an update and after a rebuild. */
async function targets(): Promise<Record<string, string | null>> {
  const read = async () =>
    Object.fromEntries(
      (
        await json(
          "query",
          "SELECT file_path, resolved_path FROM imports ORDER BY file_path, id",
        )
      ).map((row: { file_path: string; resolved_path: string | null }) => [
        row.file_path,
        row.resolved_path,
      ]),
    );
  const updated = await read();
  await full();
  expect(updated).toEqual(await read());
  return updated;
}

const conditions = (...names: string[]) => ({
  compilerOptions: { customConditions: names },
});
const SOURCE = "packages/lib/src/index.ts";
const BUILD = "packages/lib/dist/bundle.js";
const USE = 'import { fn } from "@me/lib";\nfn();\n';

function workspace(entry: unknown = { acme: "./src/index.ts" }) {
  const exports =
    typeof entry === "object" && entry !== null && !("default" in entry)
      ? { ...entry, default: "./dist/bundle.js" }
      : entry;
  write({
    "package.json": { private: true, workspaces: ["packages/*"] },
    "packages/lib/package.json": {
      name: "@me/lib",
      exports: {
        ".": exports,
        "./*": { acme: "./src/*.js", default: "./dist/*.js" },
      },
    },
    [SOURCE]: "export function fn() { return 1 }\n",
    [BUILD]: "export function fn() { return 1 }\n",
    "app/use.ts": USE,
  });
  link("@me/lib", "packages/lib");
}

describe("customConditions come from the tsconfig of the importing file", () => {
  for (const [name, configs, target] of [
    ["its own", { "tsconfig.json": conditions("acme") }, SOURCE],
    ["none", { "tsconfig.json": {} }, BUILD],
    ["another name", { "tsconfig.json": conditions("other") }, BUILD],
    [
      "an extended one",
      {
        "tsconfig.json": { extends: "./configs/base" },
        "configs/base.json": conditions("acme"),
      },
      SOURCE,
    ],
    [
      "the last of several extended ones",
      {
        "tsconfig.json": { extends: ["./one.json", "./two.json"] },
        "one.json": conditions("other"),
        "two.json": conditions("acme"),
      },
      SOURCE,
    ],
    [
      "its own instead of an extended one",
      {
        "tsconfig.json": { extends: "./base.json", ...conditions("other") },
        "base.json": conditions("acme"),
      },
      BUILD,
    ],
    [
      "`null` instead of an extended one",
      {
        "tsconfig.json": {
          extends: "./base.json",
          compilerOptions: { customConditions: null },
        },
        "base.json": conditions("acme"),
      },
      BUILD,
    ],
    [
      "a nearer one",
      { "tsconfig.json": conditions("acme"), "app/tsconfig.json": {} },
      BUILD,
    ],
    [
      "one further up, when the nearer one leaves the file out",
      {
        "tsconfig.json": conditions("acme"),
        "app/tsconfig.json": { include: ["src"] },
      },
      SOURCE,
    ],
    [
      "the nearest one, when none includes the file",
      { "tsconfig.json": { ...conditions("acme"), exclude: ["app"] } },
      SOURCE,
    ],
    [
      "a list that only looks like another one",
      {
        "tsconfig.json": {
          files: [],
          references: [{ path: ".\\tsconfig.app.json" }],
          ...conditions("acme,other"),
        },
        "tsconfig.app.json": conditions("acme", "other"),
      },
      SOURCE,
    ],
    [
      "its own, next to a pattern that TypeScript can't use either",
      {
        "tsconfig.json": conditions("acme"),
        "app/tsconfig.json": { include: ["**/**/x", "(", "", "**"] },
      },
      SOURCE,
    ],
    [
      "none, when the configured one only references others",
      {
        "tsconfig.json": conditions("acme"),
        "tsconfig.all.json": { references: [{ path: "./tsconfig.json" }] },
        ".codemap/config.json": { tsconfigPath: "tsconfig.all.json" },
      },
      BUILD,
    ],
    [
      "the configured one",
      {
        "tsconfig.json": {},
        "tsconfig.app.json": conditions("acme"),
        ".codemap/config.json": { tsconfigPath: "tsconfig.app.json" },
      },
      SOURCE,
    ],
  ] as const) {
    it(
      name,
      async () => {
        workspace();
        write(configs);
        expect((await targets())["app/use.ts"]).toBe(target);
      },
      LIMIT_MS,
    );
  }

  it(
    "a referenced one, for the files it includes",
    async () => {
      workspace();
      write({
        "tsconfig.json": {
          files: [],
          references: [{ path: "./tsconfig.app.json" }, { path: "./tools" }],
        },
        "tsconfig.app.json": {
          include: ["app/**/*.ts"],
          exclude: ["app/*.test.ts"],
          ...conditions("acme"),
        },
        "tools/tsconfig.json": { include: ["../scripts/*"] },
        "app/deep/use.ts": USE,
        "app/use.test.ts": USE,
        "scripts/use.ts": USE,
        "scripts/plain.js": USE,
      });
      expect(await targets()).toEqual({
        "app/deep/use.ts": SOURCE,
        "app/use.test.ts": SOURCE,
        "app/use.ts": SOURCE,
        "scripts/plain.js": SOURCE,
        "scripts/use.ts": BUILD,
      });
    },
    LIMIT_MS,
  );

  it(
    "`null` in the nearest one, for a file that none includes",
    async () => {
      workspace();
      write({
        "tsconfig.json": {
          files: [],
          references: [{ path: "./tsconfig.lib.json" }],
          compilerOptions: { customConditions: null },
        },
        "tsconfig.lib.json": { include: ["lib/*"], ...conditions("acme") },
      });
      expect((await targets())["app/use.ts"]).toBe(BUILD);
    },
    LIMIT_MS,
  );

  it(
    "`affected` without an index keeps files of one folder apart",
    async () => {
      workspace({ acme: "./src/index.ts", other: "./src/other.ts" });
      write({
        "tsconfig.json": {
          files: [],
          references: [
            { path: "./tsconfig.app.json" },
            { path: "./tsconfig.test.json" },
          ],
        },
        "tsconfig.app.json": {
          include: ["app/*"],
          exclude: ["app/*.test.ts"],
          ...conditions("other"),
        },
        "tsconfig.test.json": {
          include: ["app/*.test.ts"],
          ...conditions("acme"),
        },
        "app/z.test.ts": USE,
        "packages/lib/src/other.ts": "export function fn() { return 2 }\n",
      });
      expect(await json("affected", SOURCE)).toMatchObject([
        { test_path: "app/z.test.ts" },
      ]);
    },
    LIMIT_MS,
  );
});

describe("customConditions in `exports`", () => {
  beforeEach(() => write({ "tsconfig.json": conditions("acme") }));

  for (const [name, entry, target] of [
    ["first", { acme: "./src/index.ts", import: "./dist/bundle.js" }, SOURCE],
    ["second", { import: "./dist/bundle.js", acme: "./src/index.ts" }, BUILD],
    ["nested", { import: { acme: "./src/index.ts" } }, SOURCE],
    ["for `require` only", { require: { acme: "./src/index.ts" } }, BUILD],
    ["without its file", { acme: "./src/gone.ts" }, BUILD],
    [
      "after `default`",
      { default: "./dist/bundle.js", acme: "./src/index.ts" },
      BUILD,
    ],
  ] as const) {
    it(
      `${name}`,
      async () => {
        workspace(entry);
        expect((await targets())["app/use.ts"]).toBe(target);
      },
      LIMIT_MS,
    );
  }

  for (const [name, entry] of [
    ["whose condition has no file", { acme: "./src/gone.ts" }],
    ["that stands before the condition", {}],
  ] as const) {
    it(
      `find the tests of a deleted \`default\` ${name}`,
      async () => {
        const target = {
          ...entry,
          default: "./src/real.ts",
          ...("acme" in entry ? {} : { acme: "./src/other.ts" }),
        };
        write({
          "package.json": { private: true, imports: { "#real": target } },
          "packages/lib/package.json": { name: "@me/lib", exports: target },
          "src/real.ts": "export const x = 1;\n",
          "packages/lib/src/real.ts": "export const x = 1;\n",
          "test/imports.test.ts": 'import { x } from "#real";\nx;\n',
          "test/exports.test.ts": 'import { x } from "@me/lib";\nx;\n',
        });
        link("@me/lib", "packages/lib");
        for (const [path, test] of [
          ["src/real.ts", "test/imports.test.ts"],
          ["packages/lib/src/real.ts", "test/exports.test.ts"],
        ] as const) {
          await full();
          const before = await json("affected", path);
          expect(before).toMatchObject([{ test_path: test }]);
          rmSync(join(project.root, path));
          expect(await json("affected", path)).toEqual(before);
          rmSync(join(project.root, ".codemap/index.db"));
          expect(await json("affected", path)).toEqual(before);
        }
      },
      LIMIT_MS,
    );
  }

  it(
    "in a pattern, also for `import()` and `export … from`",
    async () => {
      workspace();
      write({
        "packages/lib/src/util.ts": "export const x = 1;\n",
        "app/dynamic.ts": 'export const l = () => import("@me/lib/util");\n',
        "app/relay.ts": 'export * from "@me/lib/util";\n',
      });
      await full();
      expect(
        await json(
          "query",
          "SELECT from_path, to_path FROM dependencies ORDER BY from_path",
        ),
      ).toEqual([
        { from_path: "app/dynamic.ts", to_path: "packages/lib/src/util.ts" },
        { from_path: "app/relay.ts", to_path: "packages/lib/src/util.ts" },
        { from_path: "app/use.ts", to_path: SOURCE },
      ]);
    },
    LIMIT_MS,
  );

  it(
    "of an npm package makes no edge",
    async () => {
      workspace();
      write({
        "node_modules/npm/package.json": {
          name: "npm",
          exports: { acme: "./src/index.ts", default: "./index.js" },
        },
        "node_modules/npm/src/index.ts": "export const x = 1;\n",
        "node_modules/npm/index.js": "export const x = 1;\n",
        "app/use.ts": 'import { x } from "npm";\nx;\n',
      });
      expect((await targets())["app/use.ts"]).toStartWith("node_modules/npm/");
      expect(await json("query", "SELECT * FROM dependencies")).toEqual([]);
    },
    LIMIT_MS,
  );
});

it(
  "a changed setting, source or package updates the index",
  async () => {
    workspace();
    write({
      "tsconfig.json": { extends: "./base.json" },
      "base.json": {},
      "app/util.ts": 'import { x } from "@me/lib/util";\nx;\n',
    });
    const step = async (
      change: () => void,
      use: string | null,
      util: string | null,
    ) => {
      change();
      expect(await targets()).toEqual({
        "app/use.ts": use,
        "app/util.ts": util,
      });
    };
    const util = "packages/lib/src/util.ts";
    await full();
    await step(() => {}, BUILD, null);
    await step(() => write({ "base.json": conditions("acme") }), SOURCE, null);
    await step(() => write({ [util]: "export const x = 1;\n" }), SOURCE, util);
    await step(() => rmSync(join(project.root, util)), SOURCE, null);
    await step(() => rmSync(join(project.root, SOURCE)), BUILD, null);
    await step(
      () => write({ [SOURCE]: "export function fn() { return 2 }\n" }),
      SOURCE,
      null,
    );
    await step(() => write({ "base.json": {} }), BUILD, null);
  },
  LIMIT_MS,
);

it(
  "affected, impact, rename and unused exports follow the import",
  async () => {
    workspace();
    write({
      "tsconfig.json": conditions("acme"),
      "packages/lib/src/index.ts":
        'export * from "./fn";\nexport * from "./other";\n',
      "packages/lib/src/fn.ts": "export function fn() { return 1 }\n",
      "packages/lib/src/other.ts": "export const other = 1;\n",
      "packages/lib/src/alone.ts": "export const alone = 1;\n",
      "app/use.test.ts": USE,
    });
    const affected = async (path: string) =>
      (await json("affected", path)).map(
        (row: { test_path: string; package_fallback?: string }) => [
          row.test_path,
          row.package_fallback,
        ],
      );
    for (let run = 0; run < 2; run++) {
      expect(await affected("packages/lib/src/fn.ts")).toEqual([
        ["app/use.test.ts", undefined],
      ]);
      expect(await affected("packages/lib/src/alone.ts")).toEqual([]);
      await full();
    }
    const unused = await json("query", "--recipe", "unimported-exports");
    expect(unused.map((row: { name: string }) => row.name)).toEqual([
      "alone",
      "other",
    ]);
    const impact = await json("impact", "packages/lib/src/fn.ts");
    expect(JSON.stringify(impact)).toContain("app/use.ts");

    const { skipped_uses } = await json("rename", "fn", "go", "--yes");
    expect(skipped_uses).toBeUndefined();
    expect(project.read(["app/use.ts"])["app/use.ts"]).toBe(
      'import { go } from "@me/lib";\ngo();\n',
    );

    rmSync(join(project.root, SOURCE));
    expect((await affected(SOURCE)).map(([path]: [string]) => path)).toEqual([
      "app/use.test.ts",
    ]);
  },
  LIMIT_MS,
);
