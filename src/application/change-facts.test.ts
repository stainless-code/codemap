import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import { rmSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createCodemap } from "../api";
import {
  commitProjectFiles,
  deterministicGitEnv,
  gitRun,
  initGitRepository,
  writeProjectFiles,
} from "../test-helpers/git-repo";
import {
  HOSTILE_NAMES,
  HOSTILE_TEXT,
  textOutsideCode,
} from "../test-helpers/hostile-names";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";
import { tempDirs } from "../test-helpers/temp-dirs";
import type { ChangeFacts, DeclarationFacts } from "./change-facts";
import { renderChangeFacts } from "./change-facts-markdown";
import { handleRequest } from "./http-server";
import { createMcpServer } from "./mcp-server";
import { handleChanges, handleIngestCoverage } from "./tool-handlers";
import type { ChangesArgs } from "./tool-handlers";

installCodemapTestTeardown();
const tempDir = tempDirs();

type Files = Record<string, string>;

function createProject(before: Files, after: Files, gone: string[] = []) {
  const root = tempDir("codemap-changes-");
  initGitRepository(root);
  const base = commitProjectFiles(root, "base", {
    "package.json": "{}\n",
    ...before,
  });
  for (const path of gone) rmSync(join(root, path));
  writeProjectFiles(root, after);
  return { root, base };
}

async function answer(root: string, args: ChangesArgs): Promise<unknown> {
  await createCodemap({ root });
  const result = await handleChanges(args, root);
  if (!result.ok) throw new Error(result.error);
  return result.payload;
}

const ask = async (root: string, args: ChangesArgs = {}) =>
  (await answer(root, { format: "json", ...args })) as ChangeFacts;

const change = async (before: Files, after: Files, gone?: string[]) =>
  ask(createProject(before, after, gone).root);

const summary = ({ list }: ChangeFacts) =>
  list.map(({ change, name }) => `${change} ${name}`);

const find = ({ list }: ChangeFacts, name: string): DeclarationFacts =>
  list.find((facts) => facts.name === name)!;

describe("what counts as a change", () => {
  it("leaves out declarations where only comments or blank lines differ, and counts them", async () => {
    const facts = await change(
      {
        "a.ts":
          "export function quiet() {\n  // old\n  return `x`;\n}\nexport function loud() {\n  return 1;\n}\n",
      },
      {
        "a.ts":
          "export function quiet() {\n\n  /* new\n     words */\n  return `x`; // here\n}\nexport function loud() {\n  return 2;\n}\n",
      },
    );
    expect(summary(facts)).toEqual(["changed loud"]);
    expect(facts.declarations).toEqual({
      changed: 1,
      added: 0,
      removed: 0,
      moved: 0,
      only_comments: 1,
    });
  });

  it("tells a changed signature from changed code, wrapping and an added export", async () => {
    const before = [
      "export function parameter(id: string) {\n  return id;\n}\n",
      "export function result(): Promise<string> {\n  return one();\n}\n",
      "export const arrow = (run = () => {}) => {\n  run();\n};\n",
      "export function body(id: string) {\n  return id;\n}\n",
      "export function wrapped(id: string, name: string) {\n  return id;\n}\n",
      "function shared() {\n  return 1;\n}\n",
    ];
    const after = [
      "export function parameter(id: number) {\n  return id;\n}\n",
      "export function result(): Promise<string | { a: 1 }> {\n  return one();\n}\n",
      "export const arrow = (run = () => {}, now?: boolean) => {\n  run();\n};\n",
      "export function body(id: string) {\n  return id + 1;\n}\n",
      "export function wrapped(\n  id: string, // first\n  name: string,\n) {\n  return id;\n}\n",
      "export function shared() {\n  return 1;\n}\n",
    ];
    const facts = await change(
      { "a.ts": before.join("") },
      { "a.ts": after.join("") },
    );
    const bySignature = (isChanged: boolean) =>
      facts.list
        .filter(({ signature_changed }) => signature_changed === isChanged)
        .map(({ name }) => name)
        .sort();
    expect(bySignature(true)).toEqual(["arrow", "parameter", "result"]);
    expect(bySignature(false)).toEqual(["body", "shared", "wrapped"]);
    expect(find(facts, "shared").export).toBe("added");
  });

  it("lists the methods of a class, and the class only when its own code or constructor differs", async () => {
    const methods = (count: string) =>
      `  count() {\n    return ${count};\n  }\n`;
    const facts = await change(
      {
        "a.ts": [
          `export class OnlyMethod {\n${methods("1")}}\n`,
          `export class Constructed {\n  constructor(size: number) {}\n${methods("1")}}\n`,
          "export class Accessor {\n  value() {\n    return 1;\n  }\n}\n",
        ].join(""),
      },
      {
        "a.ts": [
          `export class OnlyMethod {\n${methods("2")}  added() {}\n}\n`,
          `export class Constructed {\n  constructor(size: string) {}\n${methods("1")}}\n`,
          "export class Accessor {\n  get value() {\n    return 1;\n  }\n}\n",
        ].join(""),
      },
    );
    expect(summary(facts).sort()).toEqual([
      "added OnlyMethod.added",
      "changed Accessor.value",
      "changed Constructed",
      "changed OnlyMethod.count",
    ]);
    expect(find(facts, "Constructed").signature_changed).toBe(true);
    expect(find(facts, "Accessor.value")).toMatchObject({
      kind: "getter",
      kind_before: "method",
    });
  });

  it("follows a declaration to another file when half of its lines came along", async () => {
    const steps = (last: string) =>
      `export function steps() {\n  one();\n  two();\n  ${last}();\n}\n`;
    const facts = await change(
      {
        "old.ts": `${steps("three")}export interface Props {\n  before: string;\n}\n`,
        "renamed.ts": "export function kept() {\n  return 1;\n}\n",
        "new.ts": "export const one = 1;\n",
        "other-name.ts": "export const two = 2;\n",
      },
      {
        "new.ts": `export const one = 1;\n${steps("four")}export interface Props {\n  after: number;\n}\n`,
        "other-name.ts":
          "export const two = 2;\nexport function kept() {\n  return 1;\n}\n",
      },
      ["old.ts", "renamed.ts"],
    );
    expect(summary(facts).sort()).toEqual([
      "added Props",
      "changed steps",
      "moved kept",
    ]);
    expect(find(facts, "steps")).toMatchObject({
      file_path: "new.ts",
      moved_from: "old.ts",
    });
    expect(facts.removed_without_use_outside).toEqual([
      { name: "Props", file_path: "old.ts" },
    ]);
  });

  describe("a class with methods", () => {
    const method = (name: string, steps: number, isStatic = false) =>
      `  ${isStatic ? "static " : ""}${name}() {\n${Array.from({ length: steps }, (_, i) => `    ${name}Step${i}();\n`).join("")}  }\n`;
    const classOf = (name: string, ...methods: string[]) =>
      `export class ${name} {\n${methods.join("")}}\n`;
    const methods = [method("open", 3), method("read", 4), method("close", 2)];

    it("isn't new with another name, and neither are its methods, when half of its lines came along", async () => {
      const facts = await change(
        {
          "same-file.ts": classOf("OldName", ...methods),
          "old-file.ts": classOf("Helper", ...methods, method("find", 3, true)),
        },
        {
          "same-file.ts": classOf("NewName", ...methods, method("retry", 1)),
          "new-file.ts": classOf("Provider", ...methods, method("find", 3)),
        },
        ["old-file.ts"],
      );
      expect(
        facts.list
          .map(({ change, name, renamed_from, moved_from }) => [
            change,
            name,
            renamed_from,
            moved_from,
          ])
          .sort(),
      ).toEqual([
        ["added", "NewName.retry", null, null],
        ["changed", "NewName", "OldName", null],
        ["changed", "Provider", "Helper", "old-file.ts"],
        ["changed", "Provider.find", null, "old-file.ts"],
      ]);
      expect(facts.removed_without_use_outside).toEqual([]);
    });

    it("has another signature only when more than its name differs", async () => {
      const facts = await change(
        {
          "a.ts": classOf("OldName", ...methods),
          "b.ts": classOf("OldChild", ...methods),
        },
        {
          "a.ts": classOf("NewName", ...methods),
          "b.ts": classOf("NewChild extends NewName", ...methods),
        },
      );
      expect(find(facts, "NewName").signature_changed).toBe(false);
      expect(find(facts, "NewChild").signature_changed).toBe(true);
    });

    it("names the size of a method before its class got another name without the old class", async () => {
      const branch = (size: number) =>
        classOf(
          "Reader",
          ...methods,
          `  pick() {\n    if (a) return ${size};\n    return 0;\n  }\n`,
        );
      const { root } = createProject(
        { "a.ts": branch(1).replace("Reader", "OldReader") },
        { "a.ts": branch(2).replace("if (a)", "if (a && b)") },
      );
      expect(await answer(root, {})).toMatch(
        /\*\*`Reader\.pick`\*\* method `a\.ts:17`: changed; .*cognitive complexity 1 → 2;/,
      );
    });

    it("isn't taken for a gone class that only shares a short method", async () => {
      const facts = await change(
        {
          "alpha.ts":
            "export class Alpha {\n  render() {\n    return 1;\n  }\n}\n",
        },
        {
          "beta.ts":
            "export class Beta {\n  render() {\n    return 1;\n  }\n}\n",
        },
        ["alpha.ts"],
      );
      expect(summary(facts)).toEqual(["added Beta"]);
      expect(facts.removed_without_use_outside).toEqual([
        { name: "Alpha", file_path: "alpha.ts", methods: ["Alpha.render"] },
      ]);
    });

    it("is new next to one that is gone when they share less than half of their lines", async () => {
      const facts = await change(
        { "a.ts": classOf("Old", ...methods) },
        { "a.ts": classOf("New", methods[0]!, method("other", 9)) },
      );
      expect(summary(facts)).toEqual(["added New"]);
      expect(facts.removed_without_use_outside).toEqual([
        {
          name: "Old",
          file_path: "a.ts",
          methods: ["Old.read", "Old.open", "Old.close"],
        },
      ]);
    });

    it("keeps its methods as they were when it only moved", async () => {
      const facts = await change(
        { "old.ts": classOf("Kept", ...methods), "new.ts": "" },
        { "new.ts": classOf("Kept", ...methods) },
        ["old.ts"],
      );
      expect(summary(facts)).toEqual(["moved Kept"]);
    });
  });

  it("says both when a declaration moved and changed, also with its renamed file", async () => {
    const lines = (last: string) =>
      `export function steps() {\n  one();\n  two();\n  ${last}();\n}\n`;
    const { root } = createProject(
      {
        "old.ts": lines("three"),
        "from.ts": lines("three").replace("steps", "other"),
      },
      { "to.ts": lines("four").replace("steps", "other") },
      ["from.ts"],
    );
    gitRun(root, "mv", "old.ts", "new.ts");
    writeProjectFiles(root, { "new.ts": lines("four") });
    const text = (await answer(root, {})) as string;
    expect(text).toContain(
      "- **`other`** function `to.ts:1`: changed, moved from `from.ts`;",
    );
    expect(text).toContain(
      "- **`steps`** function `new.ts:1`: changed, moved from `old.ts`;",
    );
  });

  it("counts the config and recipes in a state folder, not what codemap writes there", async () => {
    const facts = await change(
      { "app/.codemap/config.json": "{}\n", "a.ts": "export const a = 1;\n" },
      {
        "app/.codemap/config.json": '{"autoIndex":true}\n',
        "app/.codemap/recipes/one.sql": "SELECT 1\n",
        ".codemap/recipes/one.sql": "SELECT 1\n",
        "app/.codemap/.gitignore": "index.db\n",
        "app/.codemap/errors.log": "x\n",
        "a.ts": "export const a = 2;\n",
      },
    );
    expect(facts.files.changed).toBe(4);
  });

  it("follows a renamed file, not its copy in the cache of a project below the root", async () => {
    const source = "export function kept() {\n  return 1;\n}\n";
    const facts = await change(
      { "app/a.ts": source },
      { "app/b.ts": source, "app/.codemap/audit-cache/base/a.ts": source },
      ["app/a.ts"],
    );
    expect(facts.files).toMatchObject({
      changed: 1,
      without_changed_declarations: ["app/b.ts"],
    });
  });

  it("counts other files in a folder that only has the name of the state folder", async () => {
    const facts = await change(
      { "src/.codemap/a.ts": "export const a = 1;\n" },
      { "src/.codemap/a.ts": "export const a = 2;\n" },
    );
    expect(summary(facts)).toEqual(["changed a"]);
  });

  it("reads both sides with the settings of the working tree", async () => {
    const include = (...files: string[]) => JSON.stringify({ include: files });
    const facts = await change(
      {
        ".codemap/config.json": include("a.ts"),
        "b.ts": "export const b = 1;\n",
      },
      {
        ".codemap/config.json": include("a.ts", "b.ts"),
        "b.ts": "export const b = 2;\n",
      },
    );
    expect(summary(facts)).toEqual(["changed b"]);
  });

  it("starts at the merge base and takes uncommitted and untracked files along", async () => {
    const { root } = createProject(
      { "a.ts": "export const a = 1;\n", "b.ts": "export const b = 1;\n" },
      {},
    );
    gitRun(root, "switch", "-q", "-c", "topic");
    commitProjectFiles(root, "topic", { "a.ts": "export const a = 2;\n" });
    gitRun(root, "switch", "-q", "main");
    commitProjectFiles(root, "main", { "b.ts": "export const b = 9;\n" });
    gitRun(root, "switch", "-q", "topic");
    writeProjectFiles(root, { "c.ts": "export const c = 1;\n" });
    expect(summary(await ask(root, { base: "main" }))).toEqual([
      "changed a",
      "added c",
    ]);
    expect(summary(await ask(root))).toEqual(["added c"]);
  });

  it("asks for a Git repository, not for a base that nobody gave", async () => {
    const withoutGit = tempDir("codemap-changes-no-git-");
    writeProjectFiles(withoutGit, { "a.ts": "export const a = 1;\n" });
    await expect(answer(withoutGit, {})).rejects.toThrow(
      /^codemap: changes needs a Git repository\.$/,
    );
  });
});

describe("uses", () => {
  it("puts first what the most files outside the change use, then what grew or shrank most", async () => {
    const lib = (big: string, size: number) =>
      `export function big() {\n${big}}\nexport function small() {}\nexport const used = ${size};\n`;
    const facts = await change(
      {
        "lib.ts": lib("  one();\n  two();\n  three();\n", 1),
        "user.ts": 'import { used } from "./lib";\nconsole.log(used);\n',
      },
      {
        "lib.ts": lib("", 2).replace("small() {}", "small() {\n}"),
      },
    );
    expect(summary(facts)).toEqual([
      "changed used",
      "changed big",
      "changed small",
    ]);
  });

  it("counts files, those outside the change first, without imports, exports and the declaration itself", async () => {
    const facts = await change(
      {
        "a.ts":
          "export function count(n: number): number {\n  return n ? count(n - 1) : 0;\n}\n",
        "index.ts": 'export { count } from "./a";\n',
        "only-import.ts": 'import { count } from "./a";\n',
        "z.ts":
          'import { count } from "./index";\n\ncount(1);\ncount(2);\nexport const later = count;\n',
        "changed.ts": 'import { count } from "./a";\ncount(1);\n',
        "a.test.ts":
          'import { count } from "./a";\ntest("x", () => count(1));\n',
      },
      {
        "a.ts":
          "export function count(n: number): number {\n  return n ? count(n - 2) : 0;\n}\n",
        "changed.ts": 'import { count } from "./a";\ncount(3);\n',
      },
    );
    expect(find(facts, "count").used_in).toEqual({
      places: [
        { file_path: "z.ts", line_start: 3 },
        { file_path: "changed.ts", line_start: 2 },
      ],
      files_outside_change: 1,
      test_files: ["a.test.ts"],
      through: [],
    });
  });

  const placesOf = ({ used_in, possible_uses }: DeclarationFacts) => {
    const text = (places: { file_path: string; line_start: number }[]) =>
      places.map(({ file_path, line_start }) => `${file_path}:${line_start}`);
    return {
      certain: text(used_in.places),
      possible: text(possible_uses.first),
    };
  };

  it("finds what a file takes from import * through barrels, not a member of that name on another object", async () => {
    const lib = (size: number) =>
      `export function _trim() {\n  return ${size};\n}\nexport interface Shape {\n  size: ${size};\n}\nexport const Shape = ${size};\nfunction hidden() {\n  return ${size};\n}\nexport { hidden as shown };\n`;
    const facts = await change(
      {
        "lib.ts": lib(1),
        "checks.ts":
          'export { _trim as trim, Shape, shown } from "./lib";\nexport const text = () => "";\n',
        "index.ts":
          'import * as z from "./checks";\nexport * from "./checks";\nexport { z };\nexport default z;\n',
        "nested.ts": 'export * as core from "./index";\n',
        "star.ts": 'import * as z from "./index";\n\nz.trim();\n',
        "named.ts": 'import { z as y } from "./index";\n\ny?.trim();\n',
        "default.ts": 'import z from "./index";\n\nz\n  .trim();\n',
        "value.ts":
          'import { z } from "./index";\n\nexport const all = [z.trim];\n',
        "deep.ts":
          'import * as all from "./nested";\n\nall.core.z.trim.bind(1);\n',
        "component.tsx":
          'import * as z from "./checks";\n\nexport const page = <z.trim />;\n',
        "other-object.ts":
          'import * as z from "./index";\nconst d = " ";\nd.trim();\nz.text().trim();\nz.trimmed.trim();\nconst f = (z: string) => z.trim();\nf(z.text()).trim();\n',
        "type.ts":
          'import type * as z from "./index";\n\nexport type S = z.Shape;\n',
        "alias.ts":
          'import * as lib from "./lib";\n\nlib.shown();\nlib.hidden();\n',
        "destructured.ts":
          'import * as z from "./checks";\n\nconst { trim } = z;\ntrim();\n',
        "whole.ts":
          'import * as z from "./checks";\n\nconst all = { ...z };\nall.trim();\n',
      },
      { "lib.ts": lib(2) },
    );
    expect(placesOf(find(facts, "_trim"))).toEqual({
      certain: [
        "component.tsx:3",
        "deep.ts:3",
        "default.ts:4",
        "destructured.ts:3",
        "named.ts:3",
        "star.ts:3",
        "value.ts:3",
      ],
      possible: ["whole.ts:3"],
    });
    const byKind = (kind: string) =>
      placesOf(facts.list.find((row) => row.kind === kind)!).certain;
    expect(byKind("interface")).toEqual(["type.ts:3"]);
    expect(byKind("const")).toEqual([]);
    expect(placesOf(find(facts, "hidden")).certain).toEqual(["alias.ts:3"]);
  });

  it("finds what a file takes from import() or require, and says when it can't tell", async () => {
    const lib = (size: number) =>
      `export function load() {\n  return ${size};\n}\nexport default function main() {\n  return ${size};\n}\nexport type Size = ${size};\n`;
    const facts = await change(
      {
        "lib.ts": lib(1),
        "names.ts":
          'export async function go() {\n  const { load } = await import("./lib");\n  load();\n}\n',
        "whole.ts":
          'export async function go() {\n  const lib =\n    await import("./lib");\n  lib.load();\n  lib.default();\n}\n',
        "require.js": 'const { load } = require("./lib");\nload();\n',
        "require-whole.js": 'const lib = require("./lib");\nlib.load();\n',
        "own.ts":
          'export async function go() {\n  const { load } = await import("./other");\n  const lib = await import("./lib");\n  load();\n  lib.other();\n}\n',
        "other.ts": "export function load() {}\n",
        "lazy.ts": 'export const page = lazy(() => import("./lib"));\n',
        "react-lazy.ts":
          'import { lazy } from "react";\nexport const page = lazy(() => import("./lib"));\n',
        "renamed.ts":
          'export async function go() {\n  const { load: run } = await import("./lib");\n  run();\n}\n',
        "member.js": 'const main = require("./lib").default;\nmain();\n',
      },
      { "lib.ts": lib(2) },
    );
    expect(placesOf(find(facts, "load"))).toEqual({
      certain: [
        "names.ts:3",
        "renamed.ts:3",
        "require-whole.js:2",
        "require.js:2",
        "whole.ts:4",
      ],
      possible: ["lazy.ts:1", "member.js:1"],
    });
    expect(placesOf(find(facts, "Size")).possible).toEqual([]);
    expect(placesOf(find(facts, "main"))).toEqual({
      certain: ["react-lazy.ts:2", "whole.ts:5"],
      possible: ["lazy.ts:1", "member.js:1"],
    });
  });

  it("finds what the callback of import().then() takes", async () => {
    const lib = (size: number) =>
      `export function load() {\n  return ${size};\n}\nexport default function main() {\n  return ${size};\n}\n`;
    const facts = await change(
      {
        "lib.ts": lib(1),
        "other.ts": "export function load() {}\n",
        "member.ts": 'import("./lib").then((m) => m.load());\n',
        "names.ts":
          'import("./lib").then(({ load, default: start }) => {\n  load();\n  start();\n});\n',
        "rest.ts": 'import("./lib").then(({ load, ...rest }) => rest);\n',
        "two.ts":
          'import("./lib");\nimport("./other").then((m) => m.load());\n',
      },
      { "lib.ts": lib(2) },
    );
    expect(placesOf(find(facts, "load"))).toEqual({
      certain: ["member.ts:1", "names.ts:2"],
      possible: ["rest.ts:1", "two.ts:1"],
    });
    expect(placesOf(find(facts, "main"))).toEqual({
      certain: ["names.ts:3"],
      possible: ["rest.ts:1", "two.ts:1"],
    });
  });

  it("finds a name that a file imports from a package of this repository, also when the import leads nowhere", async () => {
    const send = (size: number) =>
      `export function send() {\n  return ${size};\n}\n`;
    const facts = await change(
      {
        "lib/package.json":
          '{"name":"@me/lib","exports":{"./send":{"node":"./src/node.ts","default":"./src/send.ts"}}}',
        "lib/src/send.ts": send(1),
        "lib/src/node.ts": "export const receive = 1;\n",
        "app/user.ts":
          'import { send as post } from "@me/lib/send";\npost();\n',
        "app/star.ts": 'import * as lib from "@me/lib/send";\nlib.send();\n',
        "app/other.ts": 'import { send } from "@me/other/send";\nsend();\n',
        "app/same-name.ts":
          'import { send } from "@me/lib/send";\nmail.send();\nexport const f = (send: () => void) => send();\n',
      },
      {
        "lib/src/send.ts": send(2),
        "lib/src/node.ts": "export const receive = 2;\n",
      },
    );
    expect(placesOf(find(facts, "send"))).toEqual({
      certain: ["app/star.ts:2", "app/user.ts:2"],
      possible: [],
    });
  });

  it("counts calls through an interface, and says how many calls have an unknown class", async () => {
    const store = (key: string) =>
      `import type { Store } from "./store";\nexport class Disk implements Store {\n  save(key: string) {\n    return ${key};\n  }\n}\n`;
    const facts = await change(
      {
        "store.ts":
          "export interface Store {\n  save(key: string): string;\n}\n",
        "disk.ts": store("key"),
        "typed.ts":
          'import type { Store } from "./store";\nexport const typed = (store: Store) => store.save("a");\n',
        "untyped.ts": 'export const untyped = (store) => store.save("a");\n',
      },
      { "disk.ts": store("key.trim()") },
    );
    expect(find(facts, "Disk.save")).toMatchObject({
      used_in: {
        places: [{ file_path: "typed.ts", line_start: 2 }],
        files_outside_change: 1,
        through: ["Store.save"],
      },
      possible_uses: {
        count: 1,
        first: [{ file_path: "untyped.ts", line_start: 1 }],
      },
    });
  });

  it("names the nearest test file, and null when none imports the file", async () => {
    const before = {
      "deep.ts": "export const deep = 1;\n",
      "middle.ts": 'import { deep } from "./deep";\nexport const m = deep;\n',
      "b.test.ts": 'import { m } from "./middle";\ntest("m", () => m);\n',
      "a.test.ts": 'import { m } from "./middle";\ntest("m", () => m);\n',
      "alone.ts": "export const alone = 1;\n",
      "type.ts": "export type Size = 1;\n",
    };
    const facts = await change(before, {
      "deep.ts": "export const deep = 2;\n",
      "alone.ts": "export const alone = 2;\n",
      "type.ts": "export type Size = 2;\n",
    });
    expect(find(facts, "deep").nearest_test).toEqual({
      file_path: "a.test.ts",
      imports: 2,
      in_change: false,
    });
    expect(find(facts, "alone").nearest_test).toBeNull();
    expect(find(facts, "Size")).not.toHaveProperty("nearest_test");
  });
});

describe("tests that the change edits", () => {
  const lib = (size: number) => `export const deep = ${size};\n`;
  const testOf = (path: string, name: string, size: number) =>
    `import { ${name} } from "${path}";\ntest("x", () => expect(${name}).toBe(${size}));\n`;

  it("come before a nearer test when they reach the file, the nearest of them first", async () => {
    const { root } = createProject(
      {
        "deep.ts": lib(1),
        "middle.ts": 'export { deep as middle } from "./deep";\n',
        "outer.ts": 'export { middle as outer } from "./middle";\n',
        "near.test.ts": 'import "./deep";\ntest("x", () => 1);\n',
        "a.test.ts": 'import "./outer";\ntest("x", () => 1);\n',
        "b.test.ts": 'import "./middle";\ntest("x", () => 1);\n',
        "c.test.ts": 'import "./middle";\ntest("x", () => 1);\n',
        "alone.ts": "export const alone = 1;\n",
        "alone.test.ts": 'import "./alone";\ntest("x", () => 1);\n',
      },
      {
        "deep.ts": lib(2),
        "alone.ts": "export const alone = 2;\n",
        "a.test.ts": 'import "./outer";\ntest("x", () => 2);\n',
        "b.test.ts": 'import "./middle";\ntest("x", () => 2);\n',
        "c.test.ts": 'import "./middle";\ntest("x", () => 2);\n',
      },
    );
    const facts = await ask(root);
    expect(find(facts, "deep").nearest_test).toEqual({
      file_path: "b.test.ts",
      imports: 2,
      in_change: true,
    });
    expect(find(facts, "alone").nearest_test).toEqual({
      file_path: "alone.test.ts",
      imports: 1,
      in_change: false,
    });
    const text = (await answer(root, {})) as string;
    expect(text).toContain(
      "no use in tests found, changed test 2 imports away: `b.test.ts`",
    );
    expect(text).toContain(
      "no use in tests found, nearest 1 import away: `alone.test.ts`",
    );
  });

  it("come first among the tests that use the declaration", async () => {
    const facts = await change(
      {
        "deep.ts": lib(1),
        "a.test.ts": testOf("./deep", "deep", 1),
        "b.test.ts": testOf("./deep", "deep", 1),
      },
      { "deep.ts": lib(2), "b.test.ts": testOf("./deep", "deep", 2) },
    );
    expect(find(facts, "deep").used_in.test_files).toEqual([
      "b.test.ts",
      "a.test.ts",
    ]);
  });
});

describe("lost its last use", () => {
  const lostIn = ({ lost_last_use }: ChangeFacts) =>
    lost_last_use.map(({ name, file_path }) =>
      name === null ? file_path : `${file_path} ${name}`,
    );

  const NONE = "export {};\n";

  it("names an export that a change stops using, not one with another use", async () => {
    const facts = await change(
      {
        "lib.ts":
          "export const gone = 1;\nexport const elsewhere = 1;\nexport const inside = 1;\nexport const own = 1;\nown;\nexport const kept = 1;\nexport const never = 1;\n",
        "user.ts":
          'import { gone, elsewhere, inside, own, kept } from "./lib";\nconsole.log(gone, elsewhere, inside, own, kept);\n',
        "other.ts": 'import { elsewhere } from "./lib";\nelsewhere;\n',
      },
      { "user.ts": 'import { kept } from "./lib";\nkept;\n' },
    );
    expect(facts.lost_last_use).toEqual([
      {
        kind: "const",
        name: "gone",
        file_path: "lib.ts",
        line_start: 1,
        used_before: { files: ["user.ts"], test_files: [] },
        test_files: [],
        possible_uses: [],
        package_entries: [],
        is_framework_entry: false,
      },
      expect.objectContaining({ name: "inside", line_start: 3 }),
    ]);
  });

  it("names an export whose last use was in its own file", async () => {
    const lib = (use: string) =>
      `export function steps(n: number): number {\n  return n ? steps(n - 1) : 0;\n}\n${use}export const kept = 1;\n`;
    const facts = await change(
      {
        "lib.ts": lib("steps(1);\n"),
        "user.ts": 'import { kept } from "./lib";\nkept;\n',
      },
      { "lib.ts": lib("") },
    );
    expect(lostIn(facts)).toEqual(["lib.ts steps"]);
  });

  it("tells two modules with the same name apart", async () => {
    const facts = await change(
      {
        "old.ts": "export const run = 1;\nexport const other = run;\n",
        "one.ts": "export const run = 1;\nexport const more = 1;\n",
        "two.ts": "export const run = 1;\n",
        "keep.ts": 'import { more } from "./one";\nmore;\n',
        "user.ts": 'import { run } from "./one";\nrun;\n',
      },
      { "user.ts": 'import { run } from "./two";\nrun;\n' },
    );
    expect(lostIn(facts)).toEqual(["one.ts run"]);
  });

  describe("with uses as a type, through import *, export * as, barrels, import() and require", () => {
    const lib = {
      "lib.ts":
        "export type Shape = 1;\nexport const star = 1;\nexport const nested = 1;\nexport const barrel = 1;\nexport const lazy = 1;\nexport const needed = 1;\nexport default function main() {}\nexport const kept = 1;\n",
      "keep.ts": 'import { kept } from "./lib";\nkept;\n',
      "index.ts": 'export * as core from "./lib";\nexport * from "./lib";\n',
    };
    const users = {
      "type.ts":
        'import type { Shape } from "./lib";\nexport let shape: Shape;\n',
      "star.ts": 'import * as lib from "./lib";\nlib.star;\n',
      "nested.ts": 'import { core } from "./index";\ncore.nested;\n',
      "barrel.ts": 'import { barrel as b } from "./index";\nb;\n',
      "lazy.ts":
        'export async function go() {\n  const { lazy } = await import("./lib");\n  lazy;\n}\n',
      "needed.js": 'const { needed } = require("./lib");\nneeded;\n',
      "main.ts": 'import run from "./lib";\nrun();\n',
    };
    const without = Object.fromEntries(
      Object.keys(users).map((path) => [path, NONE]),
    );

    it("names what the change stops using", async () => {
      expect(lostIn(await change({ ...lib, ...users }, without))).toEqual([
        "index.ts",
        "lib.ts Shape",
        "lib.ts star",
        "lib.ts nested",
        "lib.ts barrel",
        "lib.ts lazy",
        "lib.ts needed",
        "lib.ts main",
      ]);
    });

    it("names nothing while the same use is left in another file", async () => {
      const copies = Object.fromEntries(
        Object.entries(users).map(([path, text]) => [`copy-${path}`, text]),
      );
      const facts = await change({ ...lib, ...users, ...copies }, without);
      expect(lostIn(facts)).toEqual([]);
    });
  });

  it("names a member of what import() or require gave, also with all of it on one line", async () => {
    const facts = await change(
      {
        "lib.ts":
          "export const one = 1;\nexport const two = 1;\nexport const three = 1;\nexport const four = 1;\nexport const kept = 1;\n",
        "keep.ts": 'import { kept } from "./lib";\nkept;\n',
        "one.ts": 'const m = await import("./lib"); m.one;\n',
        "two.ts":
          'export async function go() { const m = await import("./lib"); return m.two; }\n',
        "three.js": 'const m = require("./lib"); m.three;\n',
        "four.ts": 'const m = (await import("./lib")).kept; m.four;\n',
      },
      { "one.ts": "", "two.ts": "", "three.js": "", "four.ts": "" },
    );
    expect(lostIn(facts)).toEqual(["lib.ts one", "lib.ts two", "lib.ts three"]);
  });

  it("counts an import that the code doesn't use, now and at the base", async () => {
    const leftover = (name: string) =>
      `import { ${name} } from "./lib";\nconsole.log(1);\n`;
    const facts = await change(
      {
        "lib.ts":
          "export const inDeleted = 1;\nexport const removed = 1;\nexport const inTest = 1;\nexport const stays = 1;\nexport const passed = 1;\n",
        "deleted.ts": leftover("inDeleted"),
        "user.ts": leftover("removed, stays"),
        "a.test.ts": leftover("inTest"),
        "index.ts": 'import { passed } from "./lib";\nexport { passed };\n',
      },
      {
        "user.ts": leftover("stays"),
        "a.test.ts": "console.log(1);\n",
        "index.ts": NONE,
      },
      ["deleted.ts"],
    );
    expect(
      facts.lost_last_use.map(({ name, used_before }) => [name, used_before]),
    ).toEqual([
      ["inDeleted", { files: ["deleted.ts"], test_files: [] }],
      ["removed", { files: ["user.ts"], test_files: [] }],
      ["inTest", { files: [], test_files: ["a.test.ts"] }],
    ]);
  });

  it("doesn't count a re-export as a use, but an import that is left", async () => {
    const facts = await change(
      {
        "lib.ts": "export const passed = 1;\nexport const imported = 1;\n",
        "index.ts":
          'export { passed } from "./lib";\nimport { imported } from "./lib";\n',
        "user.ts":
          'import { passed, imported } from "./lib";\nconsole.log(passed, imported);\n',
      },
      { "user.ts": NONE },
    );
    expect(lostIn(facts)).toEqual(["lib.ts passed"]);
  });

  it("says when only tests use it now, and when only tests used it", async () => {
    const { root } = createProject(
      {
        "lib.ts":
          "export const tested = 1;\nexport const forTests = 1;\nexport const kept = 1;\n",
        "keep.ts": 'import { kept } from "./lib";\nkept;\n',
        "helper.ts": "export const helper = 1;\n",
        "user.ts":
          'import { tested } from "./lib";\nimport "./helper";\ntested;\n',
        "a.test.ts":
          'import { tested } from "./lib";\nimport { helper } from "./helper";\ntest("a", () => tested + helper);\n',
        "b.test.ts":
          'import { forTests, tested } from "./lib";\ntest("b", () => forTests + tested);\n',
      },
      { "user.ts": NONE, "b.test.ts": 'test("b", () => 1);\n' },
    );
    const facts = await ask(root);
    expect(
      facts.lost_last_use.map(({ name, used_before, test_files }) => ({
        name,
        used_before,
        test_files,
      })),
    ).toEqual([
      {
        name: null,
        used_before: { files: ["user.ts"], test_files: ["a.test.ts"] },
        test_files: ["a.test.ts"],
      },
      {
        name: "tested",
        used_before: {
          files: ["user.ts"],
          test_files: ["a.test.ts", "b.test.ts"],
        },
        test_files: ["a.test.ts"],
      },
      {
        name: "forTests",
        used_before: { files: [], test_files: ["b.test.ts"] },
        test_files: [],
      },
    ]);
    const text = (await answer(root, {})) as string;
    expect(text).toContain(
      "- Lost the last use: `forTests` `lib.ts:2` (only tests used it)\n- Lost the last use outside of tests: file `helper.ts`, `tested` `lib.ts:1`\n",
    );
  });

  it("follows what moved, and leaves out what the change deletes", async () => {
    const steps =
      "export function steps() {\n  one();\n  two();\n  three();\n}\n";
    const kept = "export const kept = 1;\n";
    const { root } = createProject(
      {
        "from.ts": `${steps}${steps.replace("steps", "unused")}export const deleted = 1;\n${kept}`,
        "old-name.ts": "export const inRenamed = 1;\nexport const last = 1;\n",
        "user.ts":
          'import { steps, unused, deleted, kept } from "./from";\nimport { inRenamed, last } from "./old-name";\nconsole.log(steps, unused, deleted, kept, inRenamed, last);\n',
      },
      {
        "from.ts": kept,
        "to.ts": `${steps}${steps.replace("steps", "unused")}`,
        "user.ts":
          'import { kept } from "./from";\nimport { steps } from "./to";\nimport { inRenamed } from "./new-name";\nconsole.log(steps, kept, inRenamed);\n',
      },
    );
    gitRun(root, "mv", "old-name.ts", "new-name.ts");
    expect(lostIn(await ask(root))).toEqual([
      "new-name.ts last",
      "to.ts unused",
    ]);
  });

  it("names a file that nothing imports any more, without its exports", async () => {
    const lib = "export const a = 1;\n";
    const facts = await change(
      {
        "alone.ts": lib,
        "lazy.ts": lib,
        "style.css": "a {}\n",
        "passed.ts": lib,
        "index.ts": 'export * from "./passed";\n',
        "user.ts":
          'import { a } from "./alone";\nimport "./style.css";\nimport "./passed";\nimport "./index";\nexport const page = () => import("./lazy");\na;\n',
        "gone.ts": lib,
        "gone-user.ts": 'import { a } from "./gone";\na;\n',
      },
      { "user.ts": 'import "./index";\n' },
      ["gone.ts", "gone-user.ts"],
    );
    expect(lostIn(facts)).toEqual(["alone.ts", "lazy.ts", "style.css"]);
    expect(facts.lost_last_use[0]).toMatchObject({
      kind: "file",
      name: null,
      line_start: null,
      used_before: { files: ["user.ts"], test_files: [] },
    });
  });

  it("names the export of a test file, not the file, which runs on its own", async () => {
    const image = 'export const setup = 1;\ntest("image", () => {});\n';
    const facts = await change(
      {
        "tests/image.test.ts": image,
        "tests/suite.ts": image,
        "tests/helper.ts": "export const helper = 1;\n",
        "tests/crop.test.ts":
          'import { setup } from "./image.test";\nimport { setup as other } from "./suite";\nimport { helper } from "./helper";\ntest("crop", () => setup + other + helper);\n',
      },
      { "tests/crop.test.ts": 'test("crop", () => {});\n' },
    );
    expect(lostIn(facts)).toEqual([
      "tests/helper.ts",
      "tests/image.test.ts setup",
      "tests/suite.ts setup",
    ]);
  });

  it("says what can still use it: a package entry, a framework, and what isn't read", async () => {
    const lib = (...names: string[]) =>
      names.map((name) => `export const ${name} = 1;\n`).join("");
    const names = [
      "offered",
      "inVue",
      "inBroken",
      "taken",
      "unresolved",
      "Typed",
      "sure",
    ];
    const { root } = createProject(
      {
        "lib/package.json": '{"name":"@me/lib","exports":"./index.ts"}',
        "lib/index.ts": 'export { offered } from "./parts";\n',
        "lib/parts.ts": lib(...names, "kept"),
        "lib/Button.ts": "export default function () {}\n",
        "src/keep.ts": 'import { kept } from "../lib/parts";\nkept;\n',
        "src/user.ts": `import { ${names.join(", ")} } from "../lib/parts";\nimport "../lib/Button";\nimport "../app/page";\nconsole.log(${names.join(", ")});\n`,
        "src/View.vue":
          '<script setup>\nimport "../lib/Button";\nconst insure = 1;\n</script>\n<template>{{ inVue }}</template>\n',
        "src/broken.ts":
          'import * as parts from "../lib/parts";\nparts.inBroken;\nconst = 1;\n',
        "src/whole.ts":
          'import * as parts from "../lib/parts";\nconst all = { ...parts };\n',
        "src/missing.ts":
          'import { unresolved } from "@/parts";\nunresolved;\n',
        "src/external.ts": 'import { sure } from "sure";\nsure;\n',
        "src/type.ts": 'export type T = import("../lib/parts").Typed;\n',
        "tsconfig.json":
          '{"compilerOptions":{"paths":{"@/*":["./nowhere/*"]}}}\n',
        "app/page.tsx": "export const metadata = {};\n",
      },
      { "src/user.ts": NONE },
    );
    const facts = await ask(root);
    const rows = Object.fromEntries(
      facts.lost_last_use.map((row) => [
        row.name ?? row.file_path,
        row.possible_uses.map(
          ({ file_path, line_start }) => `${file_path}:${line_start}`,
        ),
      ]),
    );
    const whole = "src/whole.ts:2";
    expect(rows).toEqual({
      "app/page.tsx": [],
      offered: [whole],
      inVue: ["src/View.vue:5", whole],
      inBroken: ["src/broken.ts:2", whole],
      taken: [whole],
      unresolved: ["src/missing.ts:1", whole],
      sure: [whole],
    });
    const of = (name: string) =>
      facts.lost_last_use.find((row) => row.name === name);
    expect(of("offered")!.package_entries).toEqual(["@me/lib"]);
    expect(of("sure")!.package_entries).toEqual([]);
    expect(facts.lost_last_use[0]!.is_framework_entry).toBe(true);
    const lines = ((await answer(root, {})) as string).split("\n");
    expect(lines).toContain(
      "- Lost the last use: file `app/page.tsx` (framework entry)",
    );
    expect(lines).toContain(
      "- Lost the last known use, but may be used in: `offered` `lib/parts.ts:1` (`src/whole.ts:2`, package export), `inVue` `lib/parts.ts:2` (`src/View.vue:5` +1), `inBroken` `lib/parts.ts:3` (`src/broken.ts:2` +1), `taken` `lib/parts.ts:4` (`src/whole.ts:2`), `unresolved` `lib/parts.ts:5` (`src/missing.ts:1` +1), `sure` `lib/parts.ts:7` (`src/whole.ts:2`)",
    );
    expect(lines).toContain(
      "- Uses of package exports outside this repository",
    );
  });
});

describe("packages that a change adds and removes", () => {
  const manifest = (fields: object) => `${JSON.stringify(fields, null, 2)}\n`;
  const uses = (...names: string[]) =>
    names.map((name) => `import ${JSON.stringify(name)};\n`).join("");
  const linesOf = async (root: string) =>
    ((await answer(root, {})) as string)
      .split("\n")
      .filter((line) => line.startsWith("- Package"));

  it("have one entry for each package, with the files that import it now", async () => {
    const { root } = createProject(
      {
        "package.json": manifest({
          scripts: { lint: "linter ." },
          dependencies: { old: "1", kept: "1" },
        }),
        "a/package.json": manifest({ dependencies: { old: "1" } }),
        "b/package.json": manifest({ dependencies: { fresh: "1" } }),
        "a/one.ts": uses("old"),
        "a/two.ts": uses("old/sub", "kept"),
        "b/one.ts": uses("fresh"),
      },
      {
        "package.json": manifest({
          scripts: { lint: "linter ." },
          dependencies: { kept: "2" },
          devDependencies: { linter: "1", unused: "1" },
        }),
        "a/package.json": manifest({ dependencies: { fresh: "1" } }),
        "a/one.ts": uses("fresh"),
      },
    );
    const facts = await ask(root);
    const inRoot = {
      file_path: "package.json",
      kinds_before: [],
      kinds_now: ["devDependencies"],
    };
    expect(facts.declared_packages).toEqual([
      {
        name: "old",
        package_files: ["a/package.json", "package.json"].map((file_path) => ({
          file_path,
          kinds_before: ["dependencies"],
          kinds_now: [],
        })),
        other_package_files: 0,
        import_files: 1,
        undeclared_in: ["a/two.ts"],
        possible_uses: [],
        named_in: null,
      },
      {
        name: "fresh",
        package_files: [
          {
            file_path: "a/package.json",
            kinds_before: [],
            kinds_now: ["dependencies"],
          },
        ],
        other_package_files: 1,
        import_files: 1,
        undeclared_in: [],
        possible_uses: [],
        named_in: [],
      },
      {
        name: "linter",
        package_files: [inRoot],
        other_package_files: 0,
        import_files: 0,
        undeclared_in: [],
        possible_uses: [],
        named_in: [{ file_path: "package.json", line_start: 3 }],
      },
      {
        name: "unused",
        package_files: [inRoot],
        other_package_files: 0,
        import_files: 0,
        undeclared_in: [],
        possible_uses: [],
        named_in: [],
      },
    ]);
    expect(await linesOf(root)).toEqual([
      "- Package `old` removed from `a/package.json` +1: still imported by 1 file without a declaration: `a/two.ts`",
      "- Package `fresh` added to `a/package.json`, also in 1 other: imported by 1 file",
      "- Package `linter` added to `package.json` (dev): no import found, named in `package.json:3`",
      "- Package `unused` added to `package.json` (dev): no import found",
    ]);
  });

  it("count an import for the nearest package.json that declares the package or did", async () => {
    const { root } = createProject(
      {
        "package.json": manifest({ dependencies: { shared: "1" } }),
        "a/package.json": manifest({
          dependencies: { shared: "1", hoisted: "1" },
        }),
        "b/package.json": manifest({ dependencies: { shared: "1" } }),
        "a/one.ts": uses("shared", "hoisted"),
        "b/one.ts": uses("shared"),
        "script.ts": uses("shared"),
      },
      {
        "package.json": manifest({
          dependencies: { shared: "1", hoisted: "1" },
        }),
        "a/package.json": manifest({}),
      },
    );
    expect(await linesOf(root)).toEqual([
      "- Package `hoisted` removed from `a/package.json`, added to `package.json`: imported by 1 file",
      "- Package `shared` removed from `a/package.json`, still in 2 others: still imported by 1 file",
    ]);
  });

  it("say what moved between kinds, not another version or another order", async () => {
    const { root } = createProject(
      {
        "package.json": manifest({
          dependencies: { tool: "1", kept: "1", bumped: "1" },
          devDependencies: { host: "1" },
        }),
        "a.ts": uses("tool"),
      },
      {
        "package.json": manifest({
          dependencies: { bumped: "2", kept: "1" },
          devDependencies: { host: "1", tool: "1" },
          peerDependencies: { host: "*" },
        }),
      },
    );
    expect(await linesOf(root)).toEqual([
      "- Package `host` added to `peerDependencies` in `package.json`: no import found",
      "- Package `tool` moved from `dependencies` to `devDependencies` in `package.json`: imported by 1 file",
    ]);
  });

  it("aren't listed when their package.json only moved, and follow it otherwise", async () => {
    const fields = {
      dependencies: { one: "1", two: "1", three: "1", four: "1" },
      devDependencies: { five: "1", six: "1" },
    };
    const { root } = createProject(
      { "old/package.json": manifest(fields), "old/a.ts": uses("one") },
      {},
    );
    gitRun(root, "mv", "old", "new");
    expect((await ask(root)).declared_packages).toEqual([]);
    const { one: _, ...dependencies } = fields.dependencies;
    writeProjectFiles(root, {
      "new/package.json": manifest({ ...fields, dependencies }),
    });
    expect(await linesOf(root)).toEqual([
      "- Package `one` removed from `new/package.json`: still imported by 1 file without a declaration: `new/a.ts`",
    ]);
  });

  it("leave out the packages of the project, but not one that became external", async () => {
    const facts = await change(
      {
        "package.json": manifest({ dependencies: { published: "1" } }),
        "lib/package.json": manifest({ name: "@me/lib" }),
        "gone/package.json": manifest({ name: "moved-out" }),
        "app/package.json": manifest({
          dependencies: { "@me/lib": "workspace:*", "moved-out": "*" },
        }),
      },
      {
        "package.json": manifest({ dependencies: { "@me/other": "1" } }),
        "other/package.json": manifest({ name: "@me/other" }),
        "taken/package.json": manifest({ name: "published" }),
        "app/package.json": manifest({ dependencies: { "moved-out": "^2" } }),
      },
      ["gone/package.json"],
    );
    expect(facts.declared_packages).toMatchObject([
      { name: "moved-out", package_files: [{ file_path: "app/package.json" }] },
    ]);
  });

  it("know an alias by the name that the code imports, and @types/x by x", async () => {
    const { root } = createProject(
      {
        "package.json": manifest({
          dependencies: { typed: "1" },
          devDependencies: { "@types/typed": "1", "@types/only": "1" },
        }),
        "a.ts": `${uses("alias", "typed")}import type { A } from "only";\n`,
      },
      {
        "package.json": manifest({
          dependencies: { typed: "2", alias: "npm:real@1" },
        }),
      },
    );
    expect(await linesOf(root)).toEqual([
      "- Package `@types/only` removed from `package.json` (dev): `only` still imported by 1 file without a declaration: `a.ts`",
      "- Package `alias` added to `package.json`: imported by 1 file",
      "- Package `@types/typed` removed from `package.json` (dev): `typed` still imported by 1 file",
    ]);
  });

  it("take `bun` as built in when its types stay", async () => {
    const { root } = createProject(
      {
        "package.json": manifest({
          dependencies: { bun: "1" },
          devDependencies: { "@types/bun": "1" },
        }),
        "a.ts": 'import { SQL } from "bun";\n',
      },
      { "package.json": manifest({ devDependencies: { "@types/bun": "1" } }) },
    );
    expect(await linesOf(root)).toEqual([
      "- Package `bun` removed from `package.json`: still imported by 1 file",
    ]);
  });

  it("say that no import was found there when another package.json has the package", async () => {
    const { root } = createProject(
      {
        "app/package.json": manifest({ dependencies: { shared: "1" } }),
        "lib/package.json": manifest({ dependencies: { shared: "1" } }),
        "lib/a.ts": uses("shared"),
      },
      { "app/package.json": manifest({}) },
    );
    expect(await linesOf(root)).toEqual([
      "- Package `shared` removed from `app/package.json`, still in 1 other: no import found there",
    ]);
  });

  it("say where a style file may import them", async () => {
    const { root } = createProject(
      {
        "package.json": manifest({ dependencies: { gone: "1", used: "1" } }),
        "View.vue": '<script setup>\nimport a from "used/sub";\n</script>\n',
        "Text.vue": "<template>gone used</template>\n",
        "a.ts": uses("used"),
      },
      {
        "package.json": manifest({}),
        "style.scss": 'a {\n}\n@import "~gone/theme";\n',
      },
    );
    expect(await linesOf(root)).toEqual([
      "- Package `used` removed from `package.json`: still imported by 2 files without a declaration: `View.vue`, `a.ts`",
      "- Package `gone` removed from `package.json`: no import found, may be imported in `style.scss:3`",
    ]);
  });

  it("say where an import may mean a package or the module of Node with that name", async () => {
    const { root } = createProject(
      {
        "package.json": manifest({ dependencies: { buffer: "1" } }),
        "a.ts": uses("node:buffer", "x"),
        "b.ts": uses("x", "buffer", "buffer/"),
      },
      { "package.json": manifest({}) },
    );
    expect(await linesOf(root)).toEqual([
      "- Package `buffer` removed from `package.json`: no import found, may be imported in `b.ts:2`",
    ]);
  });

  it("take their package.json out of the files that weren't compared", async () => {
    const facts = await change(
      {
        "package.json": manifest({}),
        "bumped/package.json": manifest({ dependencies: { a: "1" } }),
        "broken/package.json": manifest({ dependencies: { a: "1" } }),
        "gone/package.json": manifest({ dependencies: { a: "1" } }),
        "new/package.json": manifest({}),
      },
      {
        "package.json": manifest({ dependencies: { b: "1" } }),
        "bumped/package.json": manifest({ dependencies: { a: "2" } }),
        "broken/package.json": '{ "dependencies": { \n',
        "new/package.json": manifest({ dependencies: { c: "1" } }),
      },
      ["gone/package.json"],
    );
    const names = facts.declared_packages.map(({ name }) => name);
    expect(names).toEqual(["b", "c", "a"]);
    expect(facts.files).toMatchObject({ changed: 5, compared: 3 });
    expect(facts.unknown).toMatchObject({
      without_code: [{ extension: ".json", files: 1 }],
      not_parsed: ["broken/package.json"],
    });
  });

  it("are none without a package.json", async () => {
    const { root } = createProject(
      { "a.ts": uses("x") },
      { "a.ts": "export {};\n" },
      ["package.json"],
    );
    commitProjectFiles(root, "none", {});
    writeProjectFiles(root, { "a.ts": uses("x", "y") });
    expect((await ask(root)).declared_packages).toEqual([]);
  });

  it("share a line when all facts about them are the same", async () => {
    const dependencies = Object.fromEntries(
      Array.from({ length: 14 }, (_, i) => [`p${10 + i}`, "1"]),
    );
    const { root } = createProject(
      { "app/package.json": manifest({ dependencies }), "app.ts": uses("p10") },
      {},
      ["app/package.json"],
    );
    expect(await linesOf(root)).toEqual([
      "- Package `p10` removed from `app/package.json`: still imported by 1 file without a declaration: `app.ts`",
      "- Packages `p11`, `p12`, `p13`, `p14`, `p15`, `p16`, `p17`, `p18`, `p19`, `p20` +3 removed from `app/package.json`: no import found",
    ]);
  });
});

describe("the rest of the project", () => {
  it("compares the names that a package offers, also through export *", async () => {
    const facts = await change(
      {
        "lib/package.json": '{"name":"@me/lib","exports":"./index.ts"}',
        "lib/index.ts":
          'export * from "./parts";\nexport { default as main } from "./parts";\n',
        "lib/parts.ts":
          "export const kept = 1;\nexport const gone = 1;\nexport default function run() {\n  return 1;\n}\n",
      },
      {
        "lib/parts.ts":
          "export const kept = 2;\nexport const fresh = 1;\nexport default function run() {\n  return 2;\n}\n",
      },
    );
    expect(facts.package_names).toEqual([
      { entry: "@me/lib", added: ["fresh"], removed: ["gone"] },
    ]);
    expect(find(facts, "kept").package_entries).toEqual(["@me/lib"]);
    expect(find(facts, "run").package_entries).toEqual(["@me/lib"]);
  });

  it("tells a removed export that is still imported, but not one that only changed its file", async () => {
    const facts = await change(
      {
        "a.ts": "export const gone = 1;\nexport const kept = 1;\n",
        "moved.ts": "export const moved = 1;\n",
        "user.ts":
          'import { gone, kept, never } from "./a";\nimport { moved } from "./moved";\nconsole.log(gone, kept, never, moved);\n',
      },
      {
        "a.ts": "export const kept = 1;\n",
        "moved/index.ts": "export const moved = 1;\n",
      },
      ["moved.ts"],
    );
    expect(facts.removed_exports_in_use).toEqual([
      { name: "gone", file_path: "a.ts", files_outside_change: ["user.ts"] },
    ]);
  });

  it("tells a removed export that is still imported through export *", async () => {
    const facts = await change(
      {
        "a.ts": "export const gone = 1;\nexport const kept = 1;\n",
        "barrel.ts": 'export * from "./a";\n',
        "outer.ts": 'export { gone as old } from "./barrel";\n',
        "user.ts":
          'import { gone, kept } from "./barrel";\nconsole.log(gone, kept);\n',
      },
      { "a.ts": "export const kept = 2;\n" },
    );
    expect(facts.removed_exports_in_use).toEqual([
      {
        name: "gone",
        file_path: "barrel.ts",
        files_outside_change: ["outer.ts", "user.ts"],
      },
    ]);
  });

  it("calls a removed declaration unused only when no file outside the change used or imported it, tests included", async () => {
    const { root } = createProject(
      {
        "a.ts":
          "export const unused = 1;\nexport const here = 1;\nexport const tested = 1;\nexport const imported = 1;\n",
        "job.ts": "export class Job {\n  loose() {}\n}\n",
        "a.test.ts":
          'import { tested } from "./a";\ntest("a", () => tested);\n',
        "importer.ts": 'import { imported } from "./a";\n',
        "calls.ts": "export const run = (job) => job.loose();\n",
        "changed.ts": 'import { here } from "./a";\nhere;\n',
      },
      { "changed.ts": "export {};\n", "job.ts": "export class Job {}\n" },
      ["a.ts"],
    );
    const facts = await ask(root);
    const names = facts.removed_without_use_outside.map(({ name }) => name);
    expect(names).toEqual(["unused", "here"]);
    expect(summary(facts)).toEqual([
      "changed Job",
      "removed tested",
      "removed imported",
      "removed Job.loose",
    ]);
    const text = (await answer(root, {})) as string;
    expect(text).toContain(
      "Removed, and no file outside this change used or imported them, tests included: `unused`, `here`.",
    );
    expect(text).toContain("was used in 1 test file: `a.test.ts`");
  });

  it("tells an import cycle that wasn't there, not an older one", async () => {
    const facts = await change(
      {
        "old1.ts": 'import "./old2";\nexport const one = 1;\n',
        "old2.ts": 'import "./old1";\n',
        "a.ts": 'import "./b";\n',
        "b.ts": "export const b = 1;\n",
        "lazy1.ts": 'export const load = () => import("./lazy2");\n',
        "lazy2.ts": 'import "./lazy1";\n',
      },
      {
        "old1.ts": 'import "./old2";\nexport const one = 2;\n',
        "lazy1.ts": 'import "./lazy2";\n',
        "b.ts": 'import "./a";\nexport const b = 1;\n',
      },
    );
    expect(facts.import_cycles).toEqual([
      { kind: "static", files: 2, path: "a.ts -> b.ts -> a.ts" },
    ]);
  });

  it("gives the size before and now, with the position that the recipes give", async () => {
    const small = Array.from(
      { length: 19 },
      (_, i) => `export function s${i}() {}\n`,
    ).join("");
    const big = (branches: number) =>
      `export function big(n: number) {\n${"  if (n) n++;\n".repeat(branches)}}\n`;
    const facts = await change(
      { "small.ts": small, "small.test.ts": small, "big.ts": big(2) },
      { "big.ts": big(3) },
    );
    expect(find(facts, "big")).toMatchObject({
      lines: { base: 4, now: 5, position_pct: 95 },
      cognitive_complexity: { base: 2, now: 3, position_pct: 95 },
    });
  });

  it("names the most complex function in a declaration when it is a local one", async () => {
    const source = (branches: number) =>
      [
        "export function plugin(n: number) {\n  if (n) n++;\n  return {\n    run() {\n",
        "      if (n) n++;\n".repeat(branches),
        "    },\n  };\n}\nexport class Job {\n  own() {}\n  constructor(n: number) {\n",
        "    if (n) n++;\n".repeat(branches),
        "  }\n}\n",
      ].join("");
    const { root } = createProject(
      { "a.ts": source(1) },
      { "a.ts": source(3) },
    );
    const facts = await ask(root);
    expect(find(facts, "plugin").cognitive_complexity).toEqual({
      base: 1,
      now: 3,
      position_pct: null,
      base_function: "plugin",
      now_function: "run",
    });
    expect(find(facts, "Job").cognitive_complexity).toMatchObject({
      now: 3,
      now_function: "constructor",
    });
    expect(await answer(root, {})).toContain(
      "cognitive complexity 1 → 3 in `run`;",
    );
  });

  it("gives measured coverage, and null for what wasn't measured", async () => {
    const source = (size: number) =>
      `export function known() {\n  return ${size};\n}\nexport function unknown() {\n  return ${size};\n}\n`;
    const { root } = createProject(
      { "a.ts": source(1) },
      {
        "a.ts": source(2),
        "coverage/lcov.info":
          "SF:a.ts\nFN:1,known\nFNDA:1,known\nDA:1,1\nDA:2,0\nend_of_record\n",
      },
    );
    await ask(root);
    const ingested = await handleIngestCoverage(
      { path: "coverage/lcov.info" },
      root,
    );
    expect(ingested.ok).toBe(true);
    const facts = await ask(root);
    expect(facts.unknown.is_coverage_measured).toBe(true);
    expect(facts.list.map((row) => [row.name, row.coverage_pct])).toEqual([
      ["known", 50],
      ["unknown", null],
    ]);
  });

  it("says what it can't know", async () => {
    const { root } = createProject(
      {
        "app/package.json": "{}\n",
        "app/broken.ts": "export const a = 1;\n",
        "app/a.ts": "export const a = 1;\n",
        "app/top.ts": "start(1);\n",
        "app/a.test.ts": 'test("a", () => 1);\n',
        "app/guide.md": "# One\n",
        "outside.ts": "export const a = 1;\n",
      },
      {
        "app/broken.ts": "export const = ;\n",
        "app/a.ts":
          'import "./missing";\nimport "react";\nexport const a = 2;\n',
        "app/top.ts": "start(2);\n",
        "app/a.test.ts": 'test("a", () => 2);\n',
        "app/guide.md": "# Two\n",
        "app/node_modules.rb": "pass\n",
        "app/dist/built.js": "export const built = 1;\n",
        "outside.ts": "export const a = 2;\n",
      },
    );
    const facts = await ask(join(root, "app"));
    expect(facts.files).toEqual({
      changed: 7,
      compared: 2,
      tests: 1,
      without_changed_declarations: ["top.ts"],
    });
    expect(facts.unknown).toEqual({
      settings: null,
      without_code: [
        { extension: ".md", files: 1 },
        { extension: ".rb", files: 1 },
      ],
      not_indexed: ["dist/built.js"],
      not_parsed: ["broken.ts"],
      not_in_base_index: [],
      outside_project: 1,
      unresolved_imports: [{ file_path: "a.ts", source: "./missing" }],
      is_coverage_measured: false,
    });
  });
});

describe("added declarations", () => {
  it("have a short line in a group at the end when nothing outside the change uses them and no package exports them", async () => {
    const { root } = createProject(
      {
        "lib/package.json": '{"name":"@me/lib","exports":"./index.ts"}',
        "lib/index.ts": "export const old = 1;\n",
        "a.test.ts": "test('a', () => 1);\n",
        "all.ts": 'import * as a from "./a";\nuse(a);\n',
      },
      {
        "lib/index.ts": "export const old = 2;\nexport const offered = 1;\n",
        "a.ts":
          "export function helper() {\n  return 1;\n}\nexport interface Props {\n  a: 1;\n}\n",
        "a.test.ts":
          'import { helper } from "./a";\ntest("a", () => helper());\n',
      },
    );
    const lines = ((await answer(root, {})) as string).split("\n");
    const heading = lines.indexOf(
      "### Added, no use outside this change found except in tests, no package entry exports it",
    );
    expect(lines.slice(heading - 3, heading + 4)).toEqual([
      expect.stringContaining("- **`offered`** const `lib/index.ts:2`: added;"),
      expect.stringContaining("- **`old`** const `lib/index.ts:1`: changed;"),
      "",
      lines[heading]!,
      "",
      "- `helper` function `a.ts:1`, lines 3, used in 1 test file, unknown in 1 file that takes the whole module: `all.ts:2`",
      "- `Props` interface `a.ts:4`, lines 3",
    ]);
    expect(find(await ask(root), "helper")).toMatchObject({
      used_in: { test_files: ["a.test.ts"] },
      cognitive_complexity: { now: 0 },
      coverage_pct: null,
    });
  });
});

describe("a class that is new or gone", () => {
  const nested = `  parse(rows: string[]) {
    for (const row of rows) {
      if (row) {
        if (row === "a") one();
        else two();
      }
    }
  }
`;
  const shop = `export class Shop {
  open() {
    return this.isOpen ? 1 : 2;
  }
  get isOpen() {
${"    step();\n".repeat(8)}    return true;
  }
${nested}}
`;

  it("has its methods below it, the most complex first, with their size and place", async () => {
    const { root } = createProject(
      { "a.ts": "export const old = 1;\n" },
      { "a.ts": `export const old = 1;\n${shop}` },
    );
    const text = (await answer(root, {})) as string;
    expect(text).toContain("\n4 added. Order:");
    expect(text).toContain(
      [
        "- `Shop` class `a.ts:2`, lines 24; 3 methods, the most complex:",
        "  - `Shop.parse` method `a.ts:17`, lines 8, cognitive complexity 7",
        "  - `Shop.open` method `a.ts:3`, lines 3, cognitive complexity 1",
        "",
      ].join("\n"),
    );
    const facts = await ask(root);
    expect(summary(facts)).toEqual(["added Shop"]);
    expect(
      find(facts, "Shop").methods!.map(
        ({ change, name, kind, line_start, lines, cognitive_complexity }) => [
          change,
          name,
          kind,
          line_start,
          lines.now,
          cognitive_complexity.now,
        ],
      ),
    ).toEqual([
      ["added", "Shop.parse", "method", 17, 8, 7],
      ["added", "Shop.open", "method", 3, 3, 1],
      ["added", "Shop.isOpen", "getter", 6, 11, 0],
    ]);
  });

  it("takes one place of the limit and three lines, however many methods it has", async () => {
    const many = Array.from(
      { length: 40 },
      (_, i) => `  m${i}() {\n    return a ? ${i} : 0;\n  }\n`,
    );
    const { root } = createProject(
      { "a.ts": "export const old = 1;\n" },
      {
        "b.ts": `export class Large {\n${many.join("")}}\nexport const one = 1;\nexport const two = 2;\n`,
      },
    );
    const text = (await answer(root, { limit: 2 })) as string;
    expect(text.split("\n").filter((line) => /^ *- `/.test(line))).toEqual([
      "- `Large` class `b.ts:1`, lines 122; 40 methods, the most complex:",
      "  - `Large.m0` method `b.ts:2`, lines 3 (0%), cognitive complexity 1 (0%)",
      "  - `Large.m1` method `b.ts:5`, lines 3 (0%), cognitive complexity 1 (0%)",
      "  - `Large.m2` method `b.ts:8`, lines 3 (0%), cognitive complexity 1 (0%)",
      "- `one` const `b.ts:123`, lines 1",
    ]);
    expect(text).toContain(
      "\nLeft out: 1 of 43 declarations. The limit -1 lists all.\n",
    );
    expect((await ask(root, { limit: 1 })).list[0]!.methods).toHaveLength(40);
    expect((await ask(root, { limit: 0 })).left_out).toBe(43);
  });

  it("has them too when it is gone, in the list or in the line of what nothing outside used", async () => {
    const { root } = createProject(
      {
        "used.ts": shop,
        "unused.ts": shop.replace("Shop", "Unused"),
        "user.ts": 'import { Shop } from "./used";\nnew Shop().open();\n',
      },
      {},
      ["used.ts", "unused.ts"],
    );
    const text = (await answer(root, {})) as string;
    expect(text).toContain("\n8 removed. Order:");
    expect(text).toContain(
      "lines 24; 3 methods, the most complex:\n  - `Shop.parse` method `used.ts:16`, lines 8, cognitive complexity 7\n  - `Shop.open`",
    );
    expect(text).toContain("tests included: `Unused` (3 methods).");
  });

  it("is in the list when a file outside the change called a method on it, not when the call goes to a base class or an unknown one", async () => {
    const job = (name: string) =>
      `import { Job } from "./job";\nexport class ${name} extends Job {\n  run() {\n    return 2;\n  }\n}\n`;
    const { root } = createProject(
      {
        "job.ts": "export class Job {\n  run() {\n    return 1;\n  }\n}\n",
        "worker.ts":
          'import { Job } from "./job";\nexport const work = (job: Job, other) => job.run() + other.run();\n',
        "cleanup.ts": job("Cleanup"),
        "gone.ts": "export class Gone {\n  stop() {\n    return 1;\n  }\n}\n",
        "made.ts":
          'import { Gone } from "./gone";\nexport const made = new Gone();\n',
        "user.ts": 'import { made } from "./made";\nmade.stop();\n',
        "called.ts": job("Called"),
        "tested.ts": job("Tested"),
        "jobs.ts":
          'import { Called } from "./called";\nimport { Tested } from "./tested";\nexport const called = new Called();\nexport const tested = new Tested();\n',
        "both.ts":
          'import type { Job } from "./job";\nimport { called } from "./jobs";\nexport const both = (job: Job) => job.run();\ncalled.run();\n',
        "tested.test.ts":
          'import { tested } from "./jobs";\ntest("run", () => tested.run());\n',
      },
      {
        "made.ts": "export const made = 1;\n",
        "jobs.ts": "export const called = 1;\nexport const tested = 1;\n",
      },
      ["cleanup.ts", "gone.ts", "called.ts", "tested.ts"],
    );
    const facts = await ask(root);
    expect(summary(facts).sort()).toEqual([
      "changed called",
      "changed made",
      "changed tested",
      "removed Called",
      "removed Gone",
      "removed Tested",
    ]);
    expect(facts.removed_without_use_outside).toEqual([
      { name: "Cleanup", file_path: "cleanup.ts", methods: ["Cleanup.run"] },
    ]);
  });
});

describe("a large change", () => {
  it("stays short for a change of 200 files, and says so", async () => {
    const files = (size: number): Files =>
      Object.fromEntries(
        Array.from({ length: 200 }, (_, i) => [
          `p${i}/a.ts`,
          `export const a${i} = ${size};\n`,
        ]).concat(
          Array.from({ length: 12 }, (_, i) => [
            `lib${i}/package.json`,
            `{"name":"lib${i}","exports":"./index.ts"}`,
          ]),
          Array.from({ length: 12 }, (_, i) => [
            `lib${i}/index.ts`,
            `export const only${i}_${size} = 1;\n`,
          ]),
        ),
      );
    const large = createProject(files(1), files(2));
    const text = (await answer(large.root, {})) as string;
    const lines = text.split("\n");
    expect(lines).toContain("- Left out: 2 more, other exports of packages");
    expect(lines).toContain(
      "Left out: 182 of 212 declarations. The limit -1 lists all.",
    );
    expect(text.length).toBeLessThan(8000);
  });
});

describe("the answer", () => {
  let root = "";
  let base = "";
  let http: Server;

  beforeAll(async () => {
    ({ root, base } = createProject(
      {
        "lib/package.json": '{"name":"@me/lib","exports":"./price.ts"}',
        "lib/price.ts":
          'import { round } from "./round";\nexport function price(count: number) {\n  return round(count * 2);\n}\nexport function tax() {\n  return 1;\n}\nexport const old = 1;\n',
        "lib/round.ts": "export const round = Math.round;\n",
        "cart.ts": 'import { price } from "./lib/price";\nprice(1);\n',
        "shop.ts": 'import { price } from "./lib/price";\nprice(2);\n',
        "price.test.ts":
          'import { price } from "./lib/price";\ntest("price", () => price(1));\n',
      },
      {
        "package.json": '{"dependencies":{"fresh":"1"}}',
        "lib/price.ts":
          "export function price(count: number, rate: number) {\n  if (rate > 1) return count * rate;\n  return count * 2;\n}\nexport function tax() {\n  return 2;\n}\n",
      },
    ));
    http = createServer((req, res) => {
      void handleRequest(req, res, {
        version: "0.0.0-test",
        root,
        host: "127.0.0.1",
        port: 0,
        token: undefined,
      });
    });
    await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
  });

  beforeEach(async () => {
    await createCodemap({ root });
  });

  afterAll(() => {
    http.close();
  });

  const markdown =
    (): string => `## Changes since \`HEAD\` (${base.slice(0, 8)})

2 files: 2 compared, 0 in tests, 0 not compared.

- Exports of \`@me/lib\`: removed \`old\`
- Package \`fresh\` added to \`package.json\`: no import found
- Lost the last use: file \`lib/round.ts\`

### Declarations

2 changed, 1 removed. Order: files outside this change that use it, then difference in lines. (%): functions outside of tests with a smaller value.

- **\`price\`** function \`lib/price.ts:1\`: changed, other signature; used in 2 unchanged files: \`cart.ts:2\`, \`shop.ts:2\`; lines 3 → 4, cognitive complexity 0 → 1; used in 1 test file: \`price.test.ts\`; exported by \`@me/lib\`

Removed, and no file outside this change used or imported them, tests included: \`old\`.

Left out: 1 of 2 declarations. The limit -1 lists all.

### Unknown

- Uses of package exports outside this repository
- Coverage wasn't measured`;

  it("is short Markdown that says what it left out, the same bytes each time", async () => {
    const first = await answer(root, { limit: 1 });
    expect(first).toBe(markdown());
    expect(await answer(root, { limit: 1 })).toBe(first);
    expect(await answer(root, { base, limit: 1 })).toStartWith(
      `## Changes since ${base.slice(0, 8)}\n`,
    );
  });

  it("is the same on the command line, over MCP and over HTTP", async () => {
    const cli = Bun.spawnSync(
      [
        process.execPath,
        join(import.meta.dir, "../cli-entry.ts"),
        "changes",
        "--limit=1",
      ],
      { cwd: root, env: deterministicGitEnv() },
    );
    expect(cli.stdout.toString()).toBe(`${markdown()}\n`);

    const server = createMcpServer({ version: "0.0.0-test", root });
    const client = new Client({ name: "test", version: "0.0.0" });
    const [ours, theirs] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(theirs), client.connect(ours)]);
    const mcp = (await client.callTool({
      name: "changes",
      arguments: { limit: 1 },
    })) as { content: { text: string }[] };
    expect(mcp.content[0]!.text).toBe(markdown());
    await client.close();

    const { port } = http.address() as { port: number };
    const response = await fetch(`http://127.0.0.1:${port}/tool/changes`, {
      method: "POST",
      body: JSON.stringify({ limit: 1 }),
    });
    expect(await response.text()).toBe(markdown());
  });

  it("prints no name of the change outside a code span", () => {
    for (const name of HOSTILE_NAMES) {
      const place = { file_path: name, line_start: 1 };
      const markdown = renderChangeFacts({
        base: { ref: name, commit: "0123456789" },
        files: {
          changed: 1,
          compared: 1,
          tests: 0,
          without_changed_declarations: [name],
        },
        declarations: {
          changed: 1,
          added: 0,
          removed: 1,
          moved: 0,
          only_comments: 0,
        },
        changed_settings: [name],
        package_names: [{ entry: name, added: [name], removed: [name] }],
        removed_exports_in_use: [
          { name, file_path: name, files_outside_change: [name] },
        ],
        import_cycles: [{ kind: "static", files: 2, path: name }],
        grown_cycles: [{ files_before: 2, files: 3, joined: [name] }],
        declared_packages: [
          {
            name,
            package_files: [
              {
                file_path: name,
                kinds_before: [],
                kinds_now: ["dependencies"],
              },
            ],
            other_package_files: 1,
            import_files: 1,
            undeclared_in: [name],
            possible_uses: [place],
            named_in: null,
          },
        ],
        lost_last_use: [null, name].map((lost) => ({
          kind: "file",
          name: lost,
          ...place,
          used_before: { files: [name], test_files: [] },
          test_files: [],
          possible_uses: [place],
          package_entries: [name],
          is_framework_entry: false,
        })),
        list: [
          {
            change: "changed",
            name,
            kind: "function",
            ...place,
            kind_before: "const",
            moved_from: name,
            renamed_from: name,
            signature_changed: true,
            export: "kept",
            package_entries: [name],
            lines: { base: 1, now: 2, position_pct: null },
            cognitive_complexity: {
              base: 1,
              now: 2,
              position_pct: null,
              base_function: "one",
              now_function: name,
            },
            used_in: {
              places: [place],
              test_files: [name],
              files_outside_change: 1,
              through: [name],
            },
            possible_uses: { count: 1, first: [place] },
            coverage_pct: null,
          },
        ],
        left_out: 0,
        removed_without_use_outside: [{ name, file_path: name }],
        unknown: {
          settings: name,
          without_code: [{ extension: name, files: 1 }],
          not_indexed: [name],
          not_parsed: [name],
          not_in_base_index: [name],
          outside_project: 0,
          unresolved_imports: [{ file_path: name, source: name }],
          is_coverage_measured: true,
        },
      });
      expect(textOutsideCode(markdown)).not.toMatch(HOSTILE_TEXT);
    }
  });

  it("says why it can't compare, in the words of whoever asks", async () => {
    const errorOf = async (project: string, args: ChangesArgs) =>
      answer(project, args).catch((error: Error) => error.message);
    expect(await errorOf(root, { base: "nowhere" })).toStartWith(
      'codemap: cannot resolve "nowhere" to a commit',
    );
    gitRun(root, "checkout", "-q", "--orphan", "other");
    gitRun(root, "commit", "-q", "-m", "other", "--no-gpg-sign");
    expect(await errorOf(root, { base: "main" })).toBe(
      'codemap: cannot find a merge base for "main" and HEAD.',
    );
    gitRun(root, "checkout", "-q", "main");
  });
});
