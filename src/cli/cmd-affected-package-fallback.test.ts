/** `affected` where an import of an own package can't be followed (#566). */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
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

interface Row {
  test_path: string;
  impact_depth: number;
  package_fallback?: string;
}

async function ask(args: string[]) {
  const run = await project.run([
    "affected",
    ...args,
    "--json",
    "--with-summary",
  ]);
  expect(run.exitCode, run.out + run.err).toBe(0);
  const { matches, summary } = JSON.parse(run.out);
  return {
    rows: matches as Row[],
    coverage: summary.coverage.coverage as string,
    terminatedBy: summary.terminated_by as string,
    maxDepthReached: summary.max_depth_reached as number,
    isIncomplete: run.err.includes("may be incomplete"),
  };
}

/** The answer of the first question and of a full index, which must agree. */
async function affected(...args: string[]) {
  const { coverage: first, ...scoped } = await ask(args);
  expect(first).toBe("partial");
  expect((await project.run(["--full"])).exitCode).toBe(0);
  const { coverage: second, ...full } = await ask(args);
  expect(second).toBe("full");
  expect(scoped).toEqual(full);
  return full;
}

async function affectedTests(...args: string[]): Promise<string[]> {
  const answer = await affected(...args);
  expect(answer.terminatedBy).toBe("exhausted");
  expect(answer.isIncomplete).toBe(false);
  return answer.rows.map((row) => row.test_path);
}

const importing = (specifier: string) =>
  `import { x } from "${specifier}";\nexport const y = x;\n`;

const LIB = {
  "packages/lib/package.json": { name: "@me/lib", main: "./dist/bundle.js" },
  "packages/lib/src/index.ts": 'export * from "./deep";\n',
  "packages/lib/src/deep.ts": "export const x = 1;\n",
};

const WORKSPACE = {
  "package.json": { private: true, workspaces: ["packages/*"] },
  ...LIB,
  "packages/lib/test/direct.test.ts": importing("../src/deep"),
  "packages/app/package.json": { name: "app" },
  "packages/app/by-name.test.ts": importing("@me/lib"),
  "packages/app/src/main.ts": importing("@me/lib"),
  "packages/app/src/main.test.ts": importing("./main"),
  "packages/other/package.json": { name: "@me/other", main: "dist/bundle.js" },
  "packages/other/src/index.ts": "export const x = 1;\n",
  "packages/other/src/other.test.ts": importing("@me/other"),
};

describe("codemap affected in a workspace whose packages export a build", () => {
  function install(how: string): void {
    const target = join(project.root, "node_modules/@me/lib");
    const source = join(project.root, "packages/lib");
    write({ "packages/lib/dist/bundle.js": "export const x = 1;\n" });
    mkdirSync(dirname(target), { recursive: true });
    if (how === "linked") symlinkSync(source, target, "junction");
    else cpSync(source, target, { recursive: true });
  }

  for (const how of ["not installed", "linked", "copied"]) {
    it(
      `finds the tests of every user of the package, ${how}`,
      async () => {
        write(WORKSPACE);
        if (how !== "not installed") install(how);
        expect(await affected("packages/lib/src/deep.ts")).toMatchObject({
          rows: [
            {
              test_path: "packages/app/by-name.test.ts",
              impact_depth: 1,
              package_fallback: "@me/lib (packages/app/by-name.test.ts)",
            },
            { test_path: "packages/lib/test/direct.test.ts", impact_depth: 1 },
            {
              test_path: "packages/app/src/main.test.ts",
              impact_depth: 2,
              package_fallback: "@me/lib (packages/app/src/main.ts)",
            },
          ],
          terminatedBy: "exhausted",
          maxDepthReached: 2,
          isIncomplete: false,
        });
      },
      LIMIT_MS,
    );
  }

  it(
    "marks only the tests that no followed import leads to",
    async () => {
      write(WORKSPACE);
      const { rows } = await affected("packages/lib/src/deep.ts");
      expect(rows.map((row) => "package_fallback" in row)).toEqual([
        true,
        false,
        true,
      ]);
    },
    LIMIT_MS,
  );

  it(
    "names the import in the text output",
    async () => {
      write(WORKSPACE);
      const run = await project.run(["affected", "packages/lib/src/deep.ts"]);
      expect(run.out).toBe(
        [
          "packages/app/by-name.test.ts\t(depth 1)\twhole package: @me/lib (packages/app/by-name.test.ts)",
          "packages/lib/test/direct.test.ts\t(depth 1)",
          "packages/app/src/main.test.ts\t(depth 2)\twhole package: @me/lib (packages/app/src/main.ts)",
          "",
        ].join("\n"),
      );
    },
    LIMIT_MS,
  );

  it(
    "finds packages that `include` leaves out",
    async () => {
      write({
        ...WORKSPACE,
        ".codemap/config.json": { include: ["**/*.ts"] },
      });
      expect(await affectedTests("packages/lib/src/deep.ts")).toEqual([
        "packages/app/by-name.test.ts",
        "packages/lib/test/direct.test.ts",
        "packages/app/src/main.test.ts",
      ]);
    },
    LIMIT_MS,
  );

  it(
    "counts every kind of import, and only imports",
    async () => {
      const suite = 'test("x", () => {});\n';
      const users = {
        "calls.cjs": `const lib = require("@me/lib");\n${suite}`,
        "lazy.ts": `export const load = () => import("@me/lib");\n${suite}`,
        "relay.ts": `export { x as y } from "@me/lib/sub";\n${suite}`,
        "style.css": '/* a */ @import url("@me/lib/theme.css");\n',
        "styled.ts": `import "./style.css";\n${suite}`,
        "types.ts": `import type { X } from "@me/lib";\n${suite}`,
        "view.js": `import { X } from "@me/lib";\nexport const v = <X />;\n${suite}`,
      };
      const others = {
        "comment.ts": `/** import { x } from "@me/lib"; */\n${suite}`,
        "computed.ts": `export const load = (n: string) => import(n);\n${suite}`,
        "no-suite.ts": 'import "@me/lib";\n"test(1)";\n/x/.test("y");\n',
        "text.ts": `export const t = 'import "@me/lib"';\n${suite}`,
        "notes.md": 'import { x } from "@me/lib";\n',
      };
      write({
        ...LIB,
        "package.json": { private: true, workspaces: ["packages/*"] },
        ...Object.fromEntries(
          Object.entries({ ...users, ...others }).map(([name, body]) => [
            `app/${name}`,
            body,
          ]),
        ),
      });
      expect((await affectedTests("packages/lib/src/deep.ts")).sort()).toEqual(
        Object.keys(users)
          .filter((name) => name !== "style.css")
          .map((name) => `app/${name}`),
      );
    },
    LIMIT_MS,
  );

  it(
    "goes on through a second package",
    async () => {
      write({
        ...WORKSPACE,
        "packages/app/package.json": { name: "app", main: "./dist/bundle.js" },
        "packages/web/package.json": { name: "web" },
        "packages/web/web.test.ts": importing("app"),
      });
      const { rows } = await affected("packages/lib/src/deep.ts");
      expect(rows.at(-1)).toMatchObject({
        test_path: "packages/web/web.test.ts",
        impact_depth: 2,
        package_fallback: "app (packages/web/web.test.ts)",
      });
    },
    LIMIT_MS,
  );

  it(
    "counts a package that a followed import leads to",
    async () => {
      write({
        ...WORKSPACE,
        "tools/value.ts": "export const x = 1;\n",
        "packages/lib/src/deep.ts": 'export * from "../../../tools/value";\n',
      });
      expect(await affectedTests("tools/value.ts")).toContain(
        "packages/app/by-name.test.ts",
      );
    },
    LIMIT_MS,
  );

  it(
    "doesn't count a package when only its tests are affected",
    async () => {
      write({
        ...WORKSPACE,
        "tools/value.ts": "export const x = 1;\n",
        "packages/lib/test/direct.test.ts": importing("../../../tools/value"),
      });
      expect(await affectedTests("tools/value.ts")).toEqual([
        "packages/lib/test/direct.test.ts",
      ]);
    },
    LIMIT_MS,
  );

  it(
    "says when max_depth stops before the users of a package",
    async () => {
      write(WORKSPACE);
      expect(
        await affected(
          "packages/lib/src/deep.ts",
          "--params",
          "max_depth=1,test_glob_only=true",
        ),
      ).toMatchObject({
        rows: [
          { test_path: "packages/app/by-name.test.ts" },
          { test_path: "packages/lib/test/direct.test.ts" },
        ],
        terminatedBy: "depth",
        maxDepthReached: 1,
      });
    },
    LIMIT_MS,
  );

  it(
    "finds users of a build that Git ignores in another folder",
    async () => {
      Bun.spawnSync(["git", "init", "-q"], { cwd: project.root });
      write({
        ...WORKSPACE,
        ".gitignore": "node_modules\nesm\n",
        "packages/lib/package.json": { name: "@me/lib", main: "esm/index.js" },
        "packages/lib/esm/index.js": "export const x = 1;\n",
      });
      install("linked");
      expect(await affectedTests("packages/lib/src/deep.ts")).toContain(
        "packages/app/by-name.test.ts",
      );
    },
    LIMIT_MS,
  );

  it(
    "keeps two packages with the same name apart",
    async () => {
      write({
        ...WORKSPACE,
        "packages/lib/package.json": { name: "@me/lib", main: "src/index.ts" },
        "fixtures/copy/package.json": { name: "@me/lib" },
        "fixtures/copy/index.ts": "export const x = 1;\n",
      });
      install("linked");
      expect(await affectedTests("fixtures/copy/index.ts")).toEqual([]);
    },
    LIMIT_MS,
  );
});

describe("codemap affected with an `exports` map", () => {
  const source = (path: string) => ({
    "@me/source": `./src/${path}.ts`,
    types: `./dist/${path}-bundle.d.ts`,
    default: `./dist/${path}-bundle.js`,
  });
  const app = (...specifiers: string[]) =>
    Object.fromEntries(
      specifiers.map((specifier) => [
        `packages/app/${specifier.replaceAll("/", "-")}.test.ts`,
        importing(specifier),
      ]),
    );
  const files = {
    "package.json": { private: true, workspaces: ["packages/*"] },
    "packages/app/package.json": { name: "app" },
    "packages/lib/src/v3/index.ts": "export const x = 1;\n",
    "packages/lib/src/v4/index.ts": 'export * from "./deep";\n',
    "packages/lib/src/v4/deep.ts": "export const x = 1;\n",
    ...app("lib", "lib/v3", "lib/v4"),
  };

  it(
    "uses the source folder of a subpath",
    async () => {
      write({
        ...files,
        "packages/lib/package.json": {
          name: "lib",
          exports: { ".": source("v3/index"), "./*": source("*/index") },
        },
      });
      expect(await affectedTests("packages/lib/src/v4/deep.ts")).toEqual([
        "packages/app/lib-v4.test.ts",
        "packages/app/lib.test.ts",
      ]);
    },
    LIMIT_MS,
  );

  for (const [name, exports] of [
    ["only names a build", { ".": "./dist/i.js", "./*": "./dist/*/i.js" }],
    ["isn't in the map", { ".": "./dist/i.js" }],
  ] as const) {
    it(
      `uses the whole package for a subpath that ${name}`,
      async () => {
        write({
          ...files,
          "packages/lib/package.json": { name: "lib", exports },
        });
        expect(await affectedTests("packages/lib/src/v4/deep.ts")).toEqual([
          "packages/app/lib-v3.test.ts",
          "packages/app/lib-v4.test.ts",
          "packages/app/lib.test.ts",
        ]);
      },
      LIMIT_MS,
    );
  }

  it(
    "answers from a partial index that must not change",
    async () => {
      write({
        ...files,
        "packages/lib/package.json": { name: "lib", main: "./dist/i.js" },
      });
      const { rows, coverage } = await ask(["packages/lib/src/v4/deep.ts"]);
      expect(coverage).toBe("partial");
      expect(rows).toHaveLength(3);
      expect(
        await ask(["packages/lib/src/v4/deep.ts", "--no-auto-index"]),
      ).toMatchObject({ rows, coverage, terminatedBy: "exhausted" });
    },
    LIMIT_MS,
  );

  it(
    "uses the exact source of a package that isn't installed",
    async () => {
      write({
        ...files,
        "packages/lib/package.json": {
          name: "lib",
          exports: {
            ".": "./src/v3/index.ts",
            "./v3": "./src/v3/index.ts",
            "./v4": "./src/v4/index.ts",
          },
        },
      });
      expect(await affectedTests("packages/lib/src/v4/deep.ts")).toEqual([
        "packages/app/lib-v4.test.ts",
      ]);
    },
    LIMIT_MS,
  );

  it(
    "follows a subpath into a package inside the package",
    async () => {
      write({
        "package.json": {
          name: "outer",
          exports: {
            ".": "./dist/outer.js",
            "./hooks": "./hooks/dist/hooks.js",
          },
        },
        "src/index.ts": "export const x = 1;\n",
        "hooks/package.json": { name: "outer-hooks" },
        "hooks/src/index.ts": "export const x = 1;\n",
        "test/hooks.test.ts": importing("outer/hooks"),
        "test/outer.test.ts": importing("outer"),
      });
      expect(await affectedTests("hooks/src/index.ts")).toEqual([
        "test/hooks.test.ts",
      ]);
    },
    LIMIT_MS,
  );

  it(
    "keeps `require` and `import` apart",
    async () => {
      write({
        ...LIB,
        "package.json": { private: true, workspaces: ["packages/*"] },
        "packages/lib/package.json": {
          name: "@me/lib",
          exports: { require: "./dist/index.cjs", import: "./src/other.ts" },
        },
        "packages/lib/src/other.ts": "export const x = 1;\n",
        "packages/lib/dist/index.cjs": "exports.x = 1;\n",
        "packages/app/import.test.ts": importing("@me/lib"),
        "packages/app/require.test.cjs":
          'const { x } = require("@me/lib");\ntest("x", () => x);\n',
      });
      mkdirSync(join(project.root, "node_modules/@me"), { recursive: true });
      symlinkSync(
        join(project.root, "packages/lib"),
        join(project.root, "node_modules/@me/lib"),
        "junction",
      );
      expect(await affectedTests("packages/lib/src/deep.ts")).toEqual([
        "packages/app/require.test.cjs",
      ]);
    },
    LIMIT_MS,
  );
});

describe("codemap affected agrees with a full index", () => {
  function link(name: string, folder: string): void {
    const target = join(project.root, "node_modules", name);
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(join(project.root, folder), target, "junction");
  }

  const twoTargets = {
    "package.json": { private: true, workspaces: ["packages/*"] },
    "packages/lib/package.json": { name: "@me/lib", main: "./dist/bundle.js" },
    "packages/lib/src/index.ts": "export const x = 1;\n",
    "packages/dual/package.json": {
      name: "dual",
      exports: { import: "./src/esm.ts", require: "./src/cjs.ts" },
    },
    "packages/dual/src/esm.ts": "export const x = 1;\n",
    "packages/dual/src/cjs.ts": 'export * from "@me/lib";\n',
    "app/check.test.ts": 'const { x } = require("dual");\nx;\n',
  };

  for (const changed of [
    "packages/lib/src/index.ts",
    "packages/dual/src/cjs.ts",
  ]) {
    it(
      `on a package with another target for \`require\`, from ${changed}`,
      async () => {
        write(twoTargets);
        link("dual", "packages/dual");
        expect(await affectedTests(changed)).toEqual(["app/check.test.ts"]);
      },
      LIMIT_MS,
    );
  }

  it(
    "on test calls in every notation",
    async () => {
      const calls = [
        'test /* why */ ("x", () => {});',
        'test // why\n("x", () => {});',
        'test?.("x", () => {});',
        '(test)("x", () => {});',
        'test . /* why */ skip("x", () => {});',
        'describe.each([1])("x", () => {});',
        'it<number>("x", () => {});',
      ];
      write({
        ...LIB,
        ...Object.fromEntries(
          calls.map((call, index) => [
            `app/${index}.ts`,
            `import "@me/lib";\n${call}\n`,
          ]),
        ),
        "app/none.ts": 'import "@me/lib";\n/x/.test("test (1)");\n',
      });
      expect(await affectedTests("packages/lib/src/deep.ts")).toEqual(
        calls.map((_, index) => `app/${index}.ts`),
      );
    },
    LIMIT_MS,
  );

  it(
    "when a package is only reached after several hops",
    async () => {
      write({
        ...LIB,
        "tools/a.ts": "export const x = 1;\n",
        "tools/b.ts": 'export * from "./a";\n',
        "tools/c.ts": 'export * from "./b";\n',
        "packages/lib/src/index.ts": 'export * from "../../../tools/c";\n',
        "app/lib.test.ts": importing("@me/lib"),
      });
      const paths = async () =>
        (await project.run(["affected", "tools/a.ts", "--json"])).out;
      const first = await paths();
      expect(JSON.parse(first)).toMatchObject([
        { test_path: "app/lib.test.ts", impact_depth: 4 },
      ]);
      expect((await project.run(["--full"])).exitCode).toBe(0);
      expect(await paths()).toBe(first);
    },
    LIMIT_MS,
  );

  it(
    "on imports without the extension of the file",
    async () => {
      const targets = ["theme.css", "data.json", "a.config.ts", "b.types.d.ts"];
      write(
        Object.fromEntries(
          targets.flatMap((target) => {
            const name = target.replace(/(\.d)?\.\w+$/, "");
            return [
              [`src/${target}`, target.endsWith(".json") ? "{}\n" : "\n"],
              [`test/${name}.test.ts`, `import "../src/${name}";\n`],
            ];
          }),
        ),
      );
      for (const [target, test] of [
        ["theme.css", "theme"],
        ["data.json", "data"],
        ["a.config.ts", "a.config"],
        ["b.types.d.ts", "b.types"],
      ]) {
        rmSync(join(project.root, ".codemap"), {
          recursive: true,
          force: true,
        });
        expect(await affectedTests(`src/${target}`)).toEqual([
          `test/${test}.test.ts`,
        ]);
      }
    },
    LIMIT_MS,
  );

  it(
    "on a folder import that leads through a manifest",
    async () => {
      write({
        "lib/package.json": { name: "@me/lib", main: "./src/main.ts" },
        "lib/src/main.ts": "export const x = 1;\n",
        "test/folder.test.ts": importing("../lib"),
      });
      expect(await affectedTests("lib/src/main.ts")).toEqual([
        "test/folder.test.ts",
      ]);
    },
    LIMIT_MS,
  );

  it(
    "on two packages with one name",
    async () => {
      write({
        ".gitignore": "node_modules\ndist\n",
        "one/package.json": { name: "twin", main: "./dist/index.js" },
        "one/src/index.ts": "export const x = 1;\n",
        "one/self.test.ts": importing("twin"),
        "two/package.json": { name: "twin", main: "./dist/index.js" },
        "two/src/index.ts": "export const x = 1;\n",
        "two/dist/index.js": "export const x = 1;\n",
        "two/app/package.json": { name: "two-app" },
        "two/app/linked.test.ts": importing("twin"),
        "two/app/relayed.test.ts": 'export * from "twin";\n',
        "other/open.test.ts": importing("twin"),
      });
      mkdirSync(join(project.root, "two/app/node_modules"));
      symlinkSync(
        join(project.root, "two"),
        join(project.root, "two/app/node_modules/twin"),
        "junction",
      );
      expect(await affectedTests("one/src/index.ts")).toEqual([
        "one/self.test.ts",
        "other/open.test.ts",
      ]);
      expect(
        (await ask(["two/src/index.ts"])).rows.map((row) => row.test_path),
      ).toEqual([
        "other/open.test.ts",
        "two/app/linked.test.ts",
        "two/app/relayed.test.ts",
      ]);
    },
    LIMIT_MS,
  );

  it(
    "on a package that is linked from a copy which Git ignores",
    async () => {
      write({
        ...LIB,
        ".gitignore": "node_modules\npublish\n",
        "packages/lib/publish/package.json": { name: "@me/lib" },
        "packages/lib/publish/index.js": "export const x = 1;\n",
        "app/lib.test.ts": importing("@me/lib"),
      });
      Bun.spawnSync(["git", "init", "-q"], { cwd: project.root });
      link("@me/lib", "packages/lib/publish");
      expect(await affectedTests("packages/lib/src/deep.ts")).toEqual([
        "app/lib.test.ts",
      ]);
    },
    LIMIT_MS,
  );

  for (const [entry, build] of [
    ["lib/index.js", { "packages/lib/lib/index.js": "exports.x = 1;\n" }],
    [
      "esm/index.js",
      {
        "packages/lib/esm/index.js": "export const x = 1;\n",
        "packages/lib/esm/package.json": { name: "@me/lib", type: "module" },
      },
    ],
  ] as const) {
    it(
      `on a build that is committed as ${entry}`,
      async () => {
        write({
          ...LIB,
          ...build,
          "packages/lib/package.json": { name: "@me/lib", main: entry },
          "app/lib.test.ts": importing("@me/lib"),
        });
        link("@me/lib", "packages/lib");
        expect(await affectedTests("packages/lib/src/deep.ts")).toEqual([
          "app/lib.test.ts",
        ]);
      },
      LIMIT_MS,
    );
  }

  it(
    "on a manifest that can't be read",
    async () => {
      write({
        ...LIB,
        "tools/a.ts": "export const x = 1;\n",
        "packages/lib/package.json": '{ "name": "@me/lib", ',
        "packages/lib/src/deep.ts": 'export * from "../../../tools/a";\n',
        "other/package.json": "{",
        "other/a.ts": "export const x = 1;\n",
        "app/lib.test.ts": importing("@me/lib"),
      });
      for (const changed of ["packages/lib/src/index.ts", "tools/a.ts"]) {
        const run = await project.run(["affected", changed]);
        expect(run.err).toContain(
          "packages/lib/package.json could not be read",
        );
        expect(run.err).not.toContain("other/package.json");
      }
      await project.run(["--full"]);
      const full = await ask(["packages/lib/src/index.ts"]);
      expect(full).toMatchObject({ rows: [], terminatedBy: "unresolved" });
    },
    LIMIT_MS,
  );

  it(
    "without a manifest that a link inside the project leads to",
    async () => {
      const outside = mkdtempSync(join(tmpdir(), "codemap-outside-"));
      try {
        writeFileSync(join(outside, "package.json"), '{ "name": "secret" }');
        write({
          "package.json": "{}",
          "src/a.ts": "export const x = 1;\n",
          "app/secret.test.ts": importing("secret"),
        });
        symlinkSync(
          join(outside, "package.json"),
          join(project.root, "src/package.json"),
        );
        expect(await affectedTests("src/a.ts")).toEqual([]);
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    },
    LIMIT_MS,
  );
});
