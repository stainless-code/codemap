import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";

import { writeProjectFiles } from "../test-helpers/git-repo";
import { tempDirs } from "../test-helpers/temp-dirs";

const CLI = join(import.meta.dir, "../index.ts");
const makeDir = tempDirs();

type Row = Record<string, unknown>;

function createProject(files: Record<string, string>) {
  const root = realpathSync(makeDir("codemap-unimported-exports-"));
  const write = (added: Record<string, string>) =>
    writeProjectFiles(root, added);
  write(files);
  const query = (...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [CLI, "--root", root, "query", "--json", ...args],
      { encoding: "utf8" },
    );
    expect(status, stderr || stdout).toBe(0);
    expect(stderr).not.toContain("parse failures");
    return JSON.parse(stdout) as Row[];
  };
  const list = (params = "row_limit=-1") =>
    query("--recipe", "unimported-exports", "--params", params);
  return { write, query, list };
}

const placesOf = (rows: Row[]) =>
  rows.map((row) => `${row["file_path"]} ${row["name"]}`);

describe("unimported-exports", () => {
  it("lists only exports without a resolved consumer", () => {
    const project = createProject({
      "namespace.ts": `export interface ViaNamespace { field: string }
export interface AlsoInNamespace { field: string }`,
      "alias.ts": "export interface ViaAlias { field: string }",
      "homonym.ts": "export interface ViaAlias { field: number }",
      "origin.ts": `export interface ViaStar { field: string }
export interface ViaNamed { field: string }
export interface Unused { field: string }`,
      "star.ts": 'export * from "./origin";',
      "named.ts": 'export type { ViaNamed as Renamed } from "./star";',
      "namespace-barrel.ts":
        'export type { ViaBarrelNamespace } from "./namespace-origin";',
      "namespace-origin.ts":
        "export interface ViaBarrelNamespace { field: string }",
      "consumer.ts": `import type * as N from "./namespace";
import type { ViaAlias as Alias } from "./alias";
import type { ViaStar as Star } from "./star";
import type { Renamed as Named } from "./named";
import type * as B from "./namespace-barrel";
type Used = [N.ViaNamespace, Alias, Star, Named, B.ViaBarrelNamespace];`,
    });
    expect(placesOf(project.list())).toEqual([
      "homonym.ts ViaAlias",
      "origin.ts Unused",
    ]);
  });

  it("counts an imported `export * as` like a namespace import", () => {
    const project = createProject({
      "direct.ts": "export const Direct = 1;\nexport const Title = 1;",
      "outer.ts":
        'export * as Inner from "./inner";\nexport { passed } from "./passed";',
      "inner.ts": "export const inInner = 1;",
      "passed.ts": "export const passed = 1;\nexport const kept = 1;",
      "lazy.ts": "export const loaded = 1;\nexport type Erased = 1;",
      "other.ts": "export const Other = 1;",
      "barrel.ts": `export * as Direct from "./direct";
export * as Outer from "./outer";
export * as Other from "./other";`,
      "star.ts": 'export * from "./barrel";',
      "lazy-barrel.ts": 'export * as Lazy from "./lazy";',
      "main.ts": `import { Direct } from "./barrel";
import { Outer } from "./star";
use(Direct.Title, Outer.Inner);
import("./lazy-barrel").then(use);`,
    });
    expect(placesOf(project.list())).toEqual([
      "barrel.ts Other",
      "lazy.ts Erased",
      "other.ts Other",
      "passed.ts kept",
    ]);
    expect(
      project.query(
        "SELECT from_file, to_file, to_name, hops, truncated FROM re_export_chains WHERE from_name = 'Direct' ORDER BY from_file",
      ),
    ).toEqual([
      {
        from_file: "barrel.ts",
        to_file: "direct.ts",
        to_name: "*",
        hops: 1,
        truncated: 0,
      },
      {
        from_file: "star.ts",
        to_file: "direct.ts",
        to_name: "*",
        hops: 2,
        truncated: 0,
      },
    ]);
  });

  it("says which packages export a name", () => {
    const closed = (settings: object) => ({
      "closed/package.json": JSON.stringify({
        name: "closed",
        main: "src/index.ts",
        ...settings,
      }),
    });
    const project = createProject({
      "open/package.json": JSON.stringify({
        name: "open",
        exports: { ".": "./src/index.ts" },
      }),
      "open/src/index.ts": `export * from "./star";
export { renamed as Public, both } from "./named";
export * as Group from "./whole";
export const direct = 1;`,
      "open/src/star.ts": "export const viaStar = 1;",
      "open/src/named.ts":
        "export const renamed = 1;\nexport const both = 1;\nexport const hidden = 1;",
      "open/src/whole.ts": "export const inGroup = 1;",
      ...closed({ private: true }),
      "closed/src/index.ts":
        'export * from "./own";\nexport { both } from "../../open/src/named";',
      "closed/src/own.ts": "export const own = 1;",
    });
    const exportedBy = () =>
      Object.fromEntries(
        project.list().map((row) => [row["name"], row["exported_by"]]),
      );
    const expected = {
      direct: "public package",
      viaStar: "public package",
      renamed: "public package",
      both: "public package",
      inGroup: "public package",
      hidden: null,
      "*": "public package",
      Group: "public package",
      Public: "public package",
      own: "private package",
    };
    expect(exportedBy()).toEqual(expected);

    project.write(closed({}));
    expect(exportedBy()).toEqual({ ...expected, own: "public package" });
    project.write(closed({ name: undefined }));
    expect(exportedBy()).toEqual(expected);
  });

  it("counts what an entry file exports as used, through any number of barrels", () => {
    const project = createProject({
      ".codemap/config.json": '{"entryFiles":["db/index.ts"]}',
      "db/index.ts": `export { users } from "./users";
export * from "./all";
export * as billing from "./billing";`,
      "db/users.ts": "export const users = 1;\nexport const forgotten = 1;",
      "db/all.ts": 'export * from "./more";\nexport { a as b } from "./a";',
      "db/more.ts": "export const posts = 1;",
      "db/a.ts": "export const a = 1;\nexport const notPassedOn = 1;",
      "db/billing.ts": "export const invoices = 1;",
      "app/page.tsx": 'export { metadata } from "../meta";',
      "meta.ts": "export const metadata = {};",
      "closed/package.json": '{"private":true,"main":"index.ts"}',
      "closed/index.ts": 'export { users } from "../db/users";',
    });
    const readBy = (params?: string) =>
      project
        .list(params)
        .map(
          (row) => `${row["file_path"]} ${row["name"]} ${row["exported_by"]}`,
        );
    const unexplained = [
      "closed/index.ts users private package",
      "db/a.ts notPassedOn null",
      "db/users.ts forgotten null",
    ];
    expect(readBy("include_known_uses=false")).toEqual(unexplained);
    expect(readBy()).toEqual([
      ...unexplained,
      "db/a.ts a entry file",
      "db/all.ts * entry file",
      "db/all.ts b entry file",
      "db/billing.ts invoices entry file",
      "db/more.ts posts entry file",
      "db/users.ts users entry file",
      "meta.ts metadata entry file",
      "app/page.tsx metadata entry file",
      "db/index.ts * entry file",
      "db/index.ts billing entry file",
      "db/index.ts users entry file",
    ]);
  });

  it("lists a re-export that no import goes through", () => {
    const project = createProject({
      "code.ts": "export const used = 1;\nexport const lost = 1;",
      "outer.ts": 'export { used as Renamed, lost } from "./inner";',
      "inner.ts": 'export { used, lost } from "./code";',
      "second.ts": 'export { used } from "./code";',
      "star.ts":
        'export * from "./code";\nexport { used as own } from "./code";',
      "unread-star.ts": 'export * from "./code";\nexport * from "./inner";',
      "outside.ts": 'export { z } from "zod";\nexport * from "react";',
      "through.ts": 'export * from "./outside";',
      "whole.ts": 'export * as code from "./code";',
      "imported.ts": 'import { used } from "./code";\nexport { used };',
      "main.ts": `import { Renamed } from "./outer";
import { own } from "./star";
import { useState } from "./through";
use(Renamed, own, useState);`,
    });
    expect(
      project
        .list()
        .map(
          (row) =>
            `${row["file_path"]} ${row["name"]} ${row["kind"]} ${row["re_export_source"]} ${row["used_in_file"]}`,
        ),
    ).toEqual([
      "code.ts lost value null 0",
      "imported.ts used re-export ./code 0",
      "inner.ts lost re-export ./code 0",
      "outer.ts lost re-export ./inner 0",
      "outside.ts z re-export zod 0",
      "second.ts used re-export ./code 0",
      "star.ts * re-export ./code 0",
      "unread-star.ts * re-export ./code 0",
      "unread-star.ts * re-export ./inner 0",
      "whole.ts code re-export ./code 0",
    ]);
  });

  it("lists rows with a known use last, and leaves them out only when asked", () => {
    const used = "export const used = 1;\nuse(used);";
    const project = createProject({
      "a/package.json": '{"name":"a","exports":"./public.ts"}',
      "a/public.ts": `export const lost = 1;\n${used}`,
      "a/Button.stories.tsx": "export const Primary = {};",
      "a/Button.stories.test.tsx": "export const inTest = 1;",
      "b/package.json": '{"name":"b","private":true,"exports":"./b.ts"}',
      "b/b.ts": "export const inPrivate = 1;",
      "c.ts": `export const lost = 1;\n${used}`,
    });
    const unexplained = [
      "a/Button.stories.test.tsx inTest",
      "b/b.ts inPrivate",
      "c.ts lost",
    ];
    expect(placesOf(project.list())).toEqual([
      ...unexplained,
      "c.ts used",
      "a/public.ts lost",
      "a/public.ts used",
      "a/Button.stories.tsx Primary",
    ]);
    expect(placesOf(project.list("include_known_uses=false"))).toEqual(
      unexplained,
    );
  });

  it("leaves out tests, their imports and their helpers when asked", () => {
    const project = createProject({
      "code.ts":
        "export const reset = 1;\nexport const run = 1;\nexport const lazy = 1;",
      "loaded.ts": "export const loaded = 1;",
      "barrel.ts": 'export * from "./code";',
      "main.ts": 'import { run } from "./code";\nuse(run);',
      "tests/helper.ts": "export const setUp = 1;",
      "code.test.ts": `import { reset, run } from "./barrel";
import { setUp } from "./tests/helper";
use(reset, run, setUp);
import("./loaded").then(use);`,
    });
    expect(placesOf(project.list())).toEqual(["code.ts lazy"]);
    expect(placesOf(project.list("count_test_imports=false"))).toEqual([
      "barrel.ts *",
      "code.ts lazy",
      "code.ts reset",
      "loaded.ts loaded",
    ]);
  });
});

it("the orphan query of the skill lists code files only", () => {
  const patterns = readFileSync(
    join(
      import.meta.dir,
      "../../templates/agent-content/skill/40-query-patterns.md",
    ),
    "utf8",
  );
  const [sql] = /-- Orphan code files[^;]+;/.exec(patterns)!;
  const project = createProject({
    "main.ts": 'import "./used";',
    "used.ts": "",
    "lost.tsx": "",
    "lost.test.ts": "",
    "Lost.stories.tsx": "",
    "README.md": "# Read me",
    "data.json": "{}",
    "style.css": "a {}",
  });
  expect(project.query(sql)).toEqual([
    { path: "lost.tsx" },
    { path: "main.ts" },
  ]);
});
