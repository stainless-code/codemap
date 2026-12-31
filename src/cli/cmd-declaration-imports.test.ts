import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { createRenameProject } from "../test-helpers/rename-project";

const IN_RUST = process.env["CODEMAP_IN_RUST"] !== undefined;

let project: ReturnType<typeof createRenameProject>;

beforeEach(() => {
  project = createRenameProject();
});

afterEach(() => {
  project.remove();
});

function write(files: Record<string, string>): void {
  for (const [name, body] of Object.entries(files)) {
    const path = join(project.root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
  }
}

async function json(command: string, ...args: string[]) {
  const run = await project.run([command, "--json", ...args]);
  expect(run.exitCode, run.out + run.err).toBe(0);
  return JSON.parse(run.out);
}

const edges = async (): Promise<string[]> =>
  (
    await json(
      "query",
      "SELECT from_path || ' > ' || to_path AS edge FROM dependencies ORDER BY 1",
    )
  ).map((row: { edge: string }) => row.edge);

const targetOf = async (file: string) =>
  (
    await json(
      "query",
      `SELECT resolved_path FROM imports WHERE file_path = '${file}'`,
    )
  )[0].resolved_path;

const TYPES = "export interface X { a: string }\n";
const TYPES_AS_IN_TSC: Record<string, string> = IN_RUST
  ? { "x.js": "x.d.ts", "x/index.ts": "x.d.ts", "x.mjs": "x.d.mts" }
  : {};
const use = (specifier: string) =>
  `import type { X } from "${specifier}";\nexport type Y = X;\n`;

describe("an import that only a declaration file answers", () => {
  it("has an edge, whatever the statement", async () => {
    await project.index({
      "rules.d.ts": `${TYPES}export declare const x: X;\n`,
      "src/dynamic.ts": 'export const load = () => import("../rules");\n',
      "src/named.ts": 'export { x } from "../rules";\n',
      "src/star.ts": 'export * from "../rules";\n',
      "src/type.ts": use("../rules"),
      "src/value.ts": 'import { x } from "../rules";\nx;\n',
    });
    expect(await edges()).toEqual(
      ["dynamic", "named", "star", "type", "value"].map(
        (name) => `src/${name}.ts > rules.d.ts`,
      ),
    );
  });

  for (const [specifier, target] of [
    ["./x", "x.d.ts"],
    ["./x.js", "x.d.ts"],
    ["./x.mjs", "x.d.mts"],
    ["./x.cjs", "x.d.cts"],
    ["./folder", "folder/index.d.ts"],
    ["./described", "described/lib/types.d.ts"],
    ["./x.vue", "x.vue.d.ts"],
    ["@types/x", "types/x.d.ts"],
  ] as const) {
    it(`leads from ${specifier} to ${target}`, async () => {
      await project.index({
        "tsconfig.json":
          '{ "compilerOptions": { "paths": { "@types/*": ["./types/*"] } } }',
        "described/package.json": '{ "types": "./lib/types.d.ts" }',
        [target]: TYPES,
        "use.ts": use(specifier),
      });
      expect(await targetOf("use.ts")).toBe(target);
    });
  }

  for (const [specifier, source] of [
    ["./x", "x.ts"],
    ["./x", "x.tsx"],
    ["./x", "x.js"],
    ["./x", "x/index.ts"],
    ["./x.js", "x.ts"],
    ["./x.js", "x.js"],
    ["./x.mjs", "x.mjs"],
    ["./x.cjs", "x.cts"],
  ] as const) {
    it(`leads from ${specifier} to ${source} next to a declaration`, async () => {
      await project.index({
        [source]: "export const a = 1;\n",
        "x.d.ts": TYPES,
        "x.d.mts": TYPES,
        "x.d.cts": TYPES,
        "use.ts": use(specifier),
      });
      const declaration = TYPES_AS_IN_TSC[source];
      expect(await targetOf("use.ts")).toBe(declaration ?? source);
    });
  }

  it("leaves npm packages outside", async () => {
    await project.index({
      "package.json": '{ "dependencies": { "csstype": "1" } }',
      "node_modules/csstype/package.json":
        '{ "name": "csstype", "main": "", "types": "index.d.ts" }',
      "node_modules/csstype/index.d.ts": TYPES,
      "use.ts": use("csstype"),
    });
    expect(await targetOf("use.ts")).toBeNull();
    expect(await edges()).toEqual([]);
  });

  it("gets no edge to a declaration that Git ignores", async () => {
    Bun.spawnSync(["git", "init", "-q"], { cwd: project.root });
    await project.index({
      ".gitignore": "gen\n",
      "gen/x.d.ts": TYPES,
      "use.ts": use("./gen/x"),
    });
    expect(await edges()).toEqual([]);
  });

  it("is updated when files next to it come and go", async () => {
    await project.index({ "use.ts": use("./x") });
    expect(await targetOf("use.ts")).toBeNull();
    for (const [change, target] of [
      [() => write({ "x.d.ts": TYPES }), "x.d.ts"],
      [() => write({ "x.ts": TYPES }), "x.ts"],
      [() => rmSync(join(project.root, "x.ts")), "x.d.ts"],
      [() => rmSync(join(project.root, "x.d.ts")), null],
    ] as const) {
      change();
      expect(await targetOf("use.ts")).toBe(target);
      expect(await edges()).toEqual(target ? [`use.ts > ${target}`] : []);
    }
  });

  it("goes by the mapping or by the npm package, also after an update", async () => {
    await project.index({
      "tsconfig.json":
        '{ "compilerOptions": { "paths": { "foo/*": ["./types/foo/*"] } } }',
      "node_modules/foo/package.json": '{ "name": "foo" }',
      "node_modules/foo/bar.js": "export const x = 1;\n",
      "use.ts": use("foo/bar"),
    });
    write({ "types/foo/bar.d.ts": TYPES });
    const updated = await targetOf("use.ts");
    await project.run(["--full"]);
    const target = IN_RUST ? "types/foo/bar.d.ts" : "node_modules/foo/bar.js";
    expect(await targetOf("use.ts")).toBe(target);
    expect(updated).toBe(target);
  });

  it("is updated when a manifest names another declaration", async () => {
    await project.index({
      "lib/package.json": '{ "types": "./a.d.ts" }',
      "lib/a.d.ts": TYPES,
      "lib/b.d.ts": TYPES,
      "use.ts": use("./lib"),
    });
    for (const [manifest, target] of [
      ['{ "types": "./b.d.ts" }', "lib/b.d.ts"],
      ['{ "typings": "./a.d.ts" }', "lib/a.d.ts"],
    ] as const) {
      write({ "lib/package.json": manifest });
      expect(await targetOf("use.ts")).toBe(target);
      expect(await edges()).toEqual([`use.ts > ${target}`]);
      await project.run(["--full"]);
      expect(await targetOf("use.ts")).toBe(target);
    }
  });

  it("lets affected find the test, also without an index", async () => {
    write({
      "rules.d.ts": TYPES,
      "src/util.ts": use("../rules"),
      "test/util.test.ts": 'import type { Y } from "../src/util";\n',
    });
    const first = await json("affected", "rules.d.ts");
    expect(first).toMatchObject([
      { test_path: "test/util.test.ts", impact_depth: 2 },
    ]);
    await project.run(["--full"]);
    expect(await json("affected", "rules.d.ts")).toEqual(first);
  });
});

describe("an own package with declarations", () => {
  const files = (manifest: object) => ({
    "package.json": '{ "private": true, "workspaces": ["packages/*"] }',
    "packages/lib/package.json": JSON.stringify({
      name: "@me/lib",
      ...manifest,
    }),
    "packages/lib/src/index.ts": "export function fn() { return 1 }\n",
    "packages/lib/index.d.ts": "export declare function fn(): number;\n",
    "app/lib.test.ts": 'import { fn } from "@me/lib";\nfn();\n',
  });

  const builtTypes = { main: "dist/bundle.js", types: "dist/bundle.d.ts" };
  const build = {
    "packages/lib/dist/bundle.d.ts": "export declare function fn(): number;\n",
  };
  for (const [name, manifest, more] of [
    ["types and a build", { main: "dist/bundle.js", types: "index.d.ts" }, {}],
    [
      "built types that Git ignores",
      builtTypes,
      { ...build, ".gitignore": "node_modules\ndist\n" },
    ],
    [
      "built types in the index",
      builtTypes,
      {
        ...build,
        ".codemap/config.json":
          '{ "excludeDirNames": [".git", "node_modules"] }',
      },
    ],
    ["only a main file", { main: "index.d.ts" }, {}],
  ] as const) {
    for (const how of ["linked", "mapped by paths"]) {
      it(`counts as a whole, with ${name}, ${how}`, async () => {
        Bun.spawnSync(["git", "init", "-q"], { cwd: project.root });
        write({ ...files(manifest), ...more });
        if (how === "linked") {
          mkdirSync(join(project.root, "node_modules/@me"), {
            recursive: true,
          });
          symlinkSync(
            join(project.root, "packages/lib"),
            join(project.root, "node_modules/@me/lib"),
            "junction",
          );
        } else {
          write({
            "tsconfig.json":
              '{ "compilerOptions": { "paths": { "@me/*": ["./packages/*"] } } }',
          });
        }
        const first = await json("affected", "packages/lib/src/index.ts");
        expect(first).toMatchObject([
          {
            test_path: "app/lib.test.ts",
            package_fallback: "@me/lib (app/lib.test.ts)",
          },
        ]);
        await project.run(["--full"]);
        expect(await json("affected", "packages/lib/src/index.ts")).toEqual(
          first,
        );
        expect(
          await json(
            "query",
            "SELECT path FROM files WHERE path LIKE '%/dist/%'",
          ),
        ).toHaveLength(name === "built types in the index" ? 1 : 0);
        const rename = await json(
          "rename",
          "fn",
          "go",
          "--define-in",
          "packages/lib/src/index.ts",
          "--yes",
        );
        expect(
          rename.skipped_uses.map(
            (use: { file_path: string; line_start: number }) =>
              `${use.file_path}:${use.line_start}`,
          ),
        ).toEqual(["app/lib.test.ts:1", "app/lib.test.ts:2"]);
      });
    }
  }
});
