import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { createRenameProject } from "../test-helpers/rename-project";

let project: ReturnType<typeof createRenameProject>;

beforeEach(() => {
  project = createRenameProject();
});

afterEach(() => {
  project.remove();
});

async function expectRefused(
  files: Record<string, string>,
  args: string[],
  message: string,
) {
  await project.index(files);
  const run = await project.run(["rename", ...args, "--yes", "--json"]);
  expect(JSON.parse(run.out).error).toContain(message);
  expect(run.exitCode).toBe(1);
  expect(project.read(Object.keys(files))).toEqual(files);
}

async function renameAndList(
  files: Record<string, string>,
  args: string[],
): Promise<string[]> {
  await project.index(files);
  const run = await project.run(["rename", ...args, "--yes", "--json"]);
  expect(run.exitCode, run.out + run.err).toBe(0);
  const payload = JSON.parse(run.out);
  expect(payload.applied).toBe(true);
  return (payload.skipped_uses ?? []).map(
    (use: { file_path: string; line_start: number }) =>
      `${use.file_path}:${use.line_start}`,
  );
}

const fnLib = "export function fn() { return 1 }\n";

describe("codemap rename refuses", () => {
  for (const [name, message] of [
    ["a-b", '"a-b" is not a valid name'],
    ["1x", '"1x" is not a valid name'],
    ["class", '"class" is a reserved word'],
    ["await", '"await" is a reserved word'],
    ["fn", "is already the name"],
  ] as const) {
    it(`the new name ${name}`, async () => {
      await expectRefused({ "a.ts": fnLib }, ["fn", name], message);
    });
  }

  it("a new name that a local variable would capture", async () => {
    await expectRefused(
      {
        "a.ts":
          "export const total = 1;\nexport function f(sum: number) { return total + sum; }\n",
      },
      ["total", "sum"],
      "a.ts:2",
    );
  });

  it("a new name that captures another use", async () => {
    await expectRefused(
      {
        "a.ts":
          "export const sum = 1;\nexport function f(total: number) {\n  return total + sum;\n}\n",
      },
      ["total", "sum"],
      "a.ts:3",
    );
  });

  it("a new name that an inline function parameter would capture", async () => {
    await expectRefused(
      {
        "a.ts":
          "export const total = 1;\nexport const f = [1].map(function (sum) {\n  return total + sum;\n});\n",
      },
      ["total", "sum"],
      "a.ts:2",
    );
  });

  it("a new name that exists next to the definition", async () => {
    await expectRefused(
      {
        "a.ts": `${fnLib}export function other() { return 2 }\n`,
        "use.ts": 'import { fn, other } from "./a";\nfn(); other();\n',
      },
      ["fn", "other"],
      "a.ts:2",
    );
  });

  it("a new name that a file with an edit already uses", async () => {
    await expectRefused(
      {
        "a.ts": fnLib,
        "use.ts": 'import { fn } from "./a";\nconst go = 1;\nfn(go);\n',
      },
      ["fn", "go"],
      "use.ts:2",
    );
  });

  it("a new name that a barrel already exports", async () => {
    await expectRefused(
      {
        "a.ts": fnLib,
        "b.ts": "export const go = 1;\n",
        "index.ts": 'export * from "./a";\nexport * from "./b";\n',
      },
      ["fn", "go"],
      "b.ts:1",
    );
  });

  it("a lowercase name for a component", async () => {
    await expectRefused(
      {
        "a.tsx":
          "export function Panel() { return null }\nexport const a = <Panel />;\n",
      },
      ["Panel", "panel"],
      "a.tsx:2",
    );
  });

  for (const [title, source, name] of [
    ["a method", "class A { run() {} }\nnew A().run();\n", "run"],
    ["a getter", "class A { get size() { return 1 } }\n", "size"],
    ["a property", "class A { size = 1 }\n", "size"],
    [
      "a constructor property",
      "class A { constructor(private size: number) { this.size; } }\n",
      "size",
    ],
    [
      "a member of a namespace",
      "namespace N { export const size = 1 }\nN.size;\n",
      "size",
    ],
    ["a module name", 'declare module "pkg" { const a: 1 }\n', "pkg"],
    [
      "a declaration inside another module",
      'export {};\ndeclare module "pkg" { interface Reg { a: 1 } }\n',
      "Reg",
    ],
    [
      "a global declaration",
      "export {};\ndeclare global { interface Window { a: 1 } }\n",
      "Window",
    ],
  ] as const) {
    it(title, async () => {
      await expectRefused({ "a.ts": source }, [name, "other"], "a.ts:");
    });
  }

  it("an unknown name, file or kind", async () => {
    const files = { "a.ts": fnLib };
    await expectRefused(files, ["nope", "x"], 'no symbol named "nope"');
    await expectRefused(
      files,
      ["fn", "x", "--define-in", "nope.ts"],
      '"nope.ts" is not an indexed file',
    );
    await expectRefused(
      files,
      ["fn", "x", "--kind", "class"],
      'no class named "fn"',
    );
  });

  it("a symbol whose file has a syntax error", async () => {
    const files = {
      "lib.ts": "export function foo() {}\nconst broken = (\n",
      "u.ts": 'import { foo } from "./lib"; foo();\n',
    };
    await expectRefused(files, ["foo", "bar"], "lib.ts:");
    await expectRefused(
      files,
      ["foo", "bar", "--define-in", "lib.ts"],
      "syntax error",
    );
  });
});

describe("codemap rename accepts", () => {
  it("a path that starts with ./", async () => {
    expect(
      await renameAndList({ "a.ts": fnLib }, [
        "fn",
        "go",
        "--define-in",
        "./a.ts",
      ]),
    ).toEqual([]);
    expect(project.read(["a.ts"])["a.ts"]).toContain("function go()");
  });

  it("a new name that only unrelated scopes use", async () => {
    expect(
      await renameAndList(
        {
          "a.ts":
            "export function f(i: number) { return i }\nexport function g(idx: number) { return { idx, i: idx }.i }\nexport const h = { idx: 1 }.idx;\n",
        },
        ["i", "idx"],
      ),
    ).toEqual([]);
  });
});

describe("codemap rename lists what it leaves alone", () => {
  const scoped = ["fn", "go", "--define-in", "a.ts"];

  it("dynamic imports, require and mocks", async () => {
    expect(
      await renameAndList(
        {
          "a.ts": fnLib,
          "other.ts": fnLib,
          "use.ts": [
            'export async function a() { const { fn } = await import("./a"); return fn(); }',
            'export const b = async () => (await import("./a")).fn();',
            "export async function c() {",
            '  const m = await import("./a");',
            "  return m.fn();",
            "}",
            'import("./a").then((m) => m.fn());',
            'import("./a").then(({ fn: f }) => f());',
            'const { fn: r } = require("./a");',
            'export let t: typeof import("./a").fn;',
            'vi.mock("./a", () => ({ fn: () => 1 }));',
            'const o = await import("./other"); o.fn();',
            "export const own = { fn: 1 }.fn;",
            "",
          ].join("\n"),
        },
        scoped,
      ),
    ).toEqual([1, 2, 5, 7, 8, 9, 10, 11].map((line) => `use.ts:${line}`));
  });

  it("members behind a nested namespace", async () => {
    expect(
      await renameAndList(
        {
          "a.ts": `${fnLib}export type T = 1;\n`,
          "b.ts":
            'export * as core from "./a";\nexport * as misc from "./c";\n',
          "c.ts": "export const fn = 1;\n",
          "z.ts": 'import * as z from "./a";\nexport { z };\n',
          "use.ts": [
            'import * as z from "./b";',
            'import { z as y } from "./z";',
            'import { core } from "./b";',
            "z.core.fn();",
            "y.fn();",
            "core.fn();",
            "z.misc.fn;",
            "const { fn } = core;",
            "export type F = typeof z.core.fn;",
            "",
          ].join("\n"),
        },
        scoped,
      ),
    ).toEqual([4, 5, 6, 8, 9].map((line) => `use.ts:${line}`));
  });

  it("members of a module object that is passed on", async () => {
    expect(
      await renameAndList(
        {
          "a.ts": fnLib,
          "use.ts":
            'import * as L from "./a";\n[L].map((lib) => lib.fn());\nexport const f = (lib: typeof L) => lib.fn();\n',
        },
        scoped,
      ),
    ).toEqual(["use.ts:2", "use.ts:3"]);
  });

  it("only what an unbuilt package entry can hold", async () => {
    expect(
      await renameAndList(
        {
          "package.json": JSON.stringify({
            name: "own",
            exports: {
              ".": { source: "./a.ts", default: "./dist/a.js" },
              "./other": { source: "./other.ts", default: "./dist/other.js" },
            },
          }),
          "a.ts": fnLib,
          "other.ts": fnLib,
          "use.ts":
            'import * as a from "own";\nimport * as o from "own/other";\na.fn();\no.fn();\n',
        },
        scoped,
      ),
    ).toEqual(["use.ts:3"]);
  });

  it("nothing for a local variable", async () => {
    expect(
      await renameAndList(
        {
          "package.json": '{ "name": "own" }\n',
          "a.ts":
            'import * as o from "own/x";\nexport function f(input: number) { return o.input + input }\n',
        },
        ["input", "value"],
      ),
    ).toEqual([]);
  });

  it("imports of the project's own package that do not resolve", async () => {
    expect(
      await renameAndList(
        {
          "package.json": '{ "name": "own" }\n',
          "a.ts": fnLib,
          "use.ts":
            'import * as z from "own/mini";\nimport { fn } from "own";\nimport { fn as g } from "foreign";\nz.fn(); fn(); g();\n',
        },
        scoped,
      ),
    ).toEqual(["use.ts:2", "use.ts:4"]);
  });

  it("declarations that extend the module", async () => {
    expect(
      await renameAndList(
        {
          "a.ts": "export interface Reg<S> { a: S }\n",
          "use.ts":
            'import type {} from "./a";\ndeclare module "./a" {\n  interface Reg<S> { b: S }\n}\n',
        },
        ["Reg", "Table", "--define-in", "a.ts"],
      ),
    ).toEqual(["use.ts:3"]);
  });

  it("a helper that returns the module", async () => {
    expect(
      await renameAndList(
        {
          "a.ts": fnLib,
          "use.ts": [
            "export async function a() { const { fn } = await load(); return fn(); }",
            "export const b = async () => (await loadLater()).fn();",
            'const load = () => import("./a");',
            "function loadLater() {",
            '  return import("./a");',
            "}",
            "",
          ].join("\n"),
        },
        scoped,
      ),
    ).toEqual(["use.ts:1", "use.ts:2"]);
  });

  it("the name of a parameter in JSDoc", async () => {
    expect(
      await renameAndList(
        {
          "a.ts":
            "/**\n * An item.\n * @param item one\n * @param {number} [item] two\n */\nexport function f(item: number) { return item }\n",
        },
        ["item", "el"],
      ),
    ).toEqual(["a.ts:3", "a.ts:4"]);
  });

  it("uses of a type that a script declares for every file", async () => {
    expect(
      await renameAndList(
        {
          "types.d.ts": "interface Env { a: 1 }\n",
          "use.ts": "export const env: Env = { a: 1 };\n",
        },
        ["Env", "Settings"],
      ),
    ).toEqual(["use.ts:1"]);
  });

  it("types in JSDoc", async () => {
    expect(
      await renameAndList(
        {
          "a.ts":
            "export type Rules = 1;\n/**\n * Rules in prose.\n * @param {Rules} r\n * @see Rules\n */\nexport function f(r: Rules) { return r }\n",
        },
        ["Rules", "Policy"],
      ),
    ).toEqual(["a.ts:4", "a.ts:5"]);
  });

  it("places outside --in-file", async () => {
    expect(
      await renameAndList(
        {
          "src/a.ts": fnLib,
          "test/use.ts": 'import { fn } from "../src/a";\nfn();\n',
        },
        ["fn", "go", "--in-file", "./src"],
      ),
    ).toEqual(["test/use.ts:1", "test/use.ts:2"]);
  });

  it("files with a syntax error that contain the name", async () => {
    expect(
      await renameAndList(
        {
          "a.ts": fnLib,
          "use.ts": 'import { fn } from "./a";\nconst x = (\nfn(;\n',
        },
        scoped,
      ),
    ).toContain("use.ts:3");
  });

  it("nothing on the second pass of --until-empty", async () => {
    await project.index({
      "a.ts": fnLib,
      "use.ts": 'export const m = (await import("./a")).fn;\n',
    });
    const run = await project.run([
      "rename",
      "fn",
      "go",
      "--yes",
      "--json",
      "--until-empty",
    ]);
    expect(run.exitCode, run.out + run.err).toBe(0);
    expect(JSON.parse(run.out)).toMatchObject({
      applied: true,
      terminated_by: "empty",
      skipped_uses: [{ file_path: "use.ts", line_start: 1 }],
    });
  });
});
