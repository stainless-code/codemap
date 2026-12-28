import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { createRenameProject } from "../test-helpers/rename-project";

let project: ReturnType<typeof createRenameProject>;

beforeEach(() => {
  project = createRenameProject();
});

afterEach(() => {
  project.remove();
});

type Files = Record<string, string>;

async function apply(recipe: string, params: string, files: Files) {
  await project.index(files);
  const run = await project.run([
    "apply",
    recipe,
    "--params",
    params,
    "--yes",
    "--force",
    "--json",
  ]);
  const payload = JSON.parse(run.out);
  const after = project.read(Object.keys(files));
  return {
    exitCode: run.exitCode,
    error: payload.error as string | undefined,
    conflicts: (payload.conflicts ?? []).map(
      (row: { reason: string }) => row.reason,
    ),
    listed: (payload.skipped_uses ?? []).map(
      (use: { file_path: string; line_start: number }) =>
        `${use.file_path}:${use.line_start}`,
    ),
    changed: Object.fromEntries(
      Object.entries(after).filter(([path, text]) => text !== files[path]),
    ),
  };
}

const lines = (...text: string[]) => `${text.join("\n")}\n`;
const lib = lines(
  "/** @deprecated */",
  "export function now() { return 1; }",
  "export function clock() { return 2; }",
);

describe("migrate-deprecated", () => {
  const migrate = (files: Files, params = "symbol=now,replacement=clock") =>
    apply("migrate-deprecated", params, files);

  it("changes whole names, and every use on every line", async () => {
    const run = await migrate({
      "a.ts": lines(
        "/** @deprecated */",
        "export function now() { return 1; }",
        "export function nowish() { return 2; }",
        "export function clock() { return 3; }",
      ),
      "b.ts": lines(
        'import { nowish, now } from "./a";',
        "export const x = nowish() + now();",
        "export const y = now();",
        "export const z = now() + now();",
        "export const f = [now];",
      ),
    });
    expect(run).toMatchObject({ exitCode: 0, listed: [] });
    expect(run.changed).toEqual({
      "b.ts": lines(
        'import { nowish, clock } from "./a";',
        "export const x = nowish() + clock();",
        "export const y = clock();",
        "export const z = clock() + clock();",
        "export const f = [clock];",
      ),
    });
  });

  it("handles aliases, shorthand, namespaces and `export *`", async () => {
    const run = await migrate({
      "a.ts": lib,
      "index.ts": 'export * from "./a";\n',
      "b.ts": lines(
        'import { now, now as n } from "./index";',
        'import * as L from "./a";',
        "export const o = { now, n };",
        "export const p = L.now() + L?.now() + n();",
      ),
    });
    expect(run).toMatchObject({ exitCode: 0, listed: [] });
    expect(run.changed).toEqual({
      "b.ts": lines(
        'import { clock, clock as n } from "./index";',
        'import * as L from "./a";',
        "export const o = { now: clock, n };",
        "export const p = L.clock() + L?.clock() + n();",
      ),
    });
  });

  it("puts a path like Date.now everywhere and keeps the import", async () => {
    const run = await migrate(
      {
        "a.ts": lib,
        "b.ts": lines(
          'import def, { now, now as n } from "./a";',
          'import * as L from "./a";',
          "export const o = { now, n };",
          "export const p = L.now() + n() + def() + now();",
          "export { now as late };",
        ),
      },
      "symbol=now,replacement=Date.now",
    );
    expect(run).toMatchObject({ exitCode: 0, listed: ["b.ts:1", "b.ts:5"] });
    expect(run.changed).toEqual({
      "b.ts": lines(
        'import def, { now, now as n } from "./a";',
        'import * as L from "./a";',
        "export const o = { now: Date.now, n: Date.now };",
        "export const p = Date.now() + Date.now() + def() + Date.now();",
        "export { now as late };",
      ),
    });
  });

  it("uses an import of the replacement that is already there", async () => {
    const run = await migrate({
      "a.ts": lib,
      "b.ts": lines(
        'import { clock, now } from "./a";',
        "export const x = clock() + now();",
      ),
    });
    expect(run).toMatchObject({ exitCode: 0, listed: ["b.ts:1"] });
    expect(run.changed).toEqual({
      "b.ts": lines(
        'import { clock, now } from "./a";',
        "export const x = clock() + clock();",
      ),
    });
  });

  for (const [name, text, listed] of [
    [
      "a local variable has the new name",
      ['import { now } from "./a";', "const clock = now();", "clock;"],
      ["b.ts:1", "b.ts:2"],
    ],
    [
      "another module gives the new name",
      [
        'import { now } from "./a";',
        'import { clock } from "./other";',
        "now(); clock();",
      ],
      ["b.ts:1", "b.ts:3"],
    ],
    [
      "the file exports the old name",
      ['import { now } from "./a";', "export { now };", "now();"],
      ["b.ts:1", "b.ts:2", "b.ts:3"],
    ],
    [
      "a namespace exports the old name",
      [
        'import { now } from "./a";',
        "declare namespace N { export { now }; }",
        "now();",
      ],
      ["b.ts:1", "b.ts:2", "b.ts:3"],
    ],
    [
      "it is a default import",
      ['import now from "./dflt";', "now();"],
      ["b.ts:1", "b.ts:2"],
    ],
    [
      "a barrel does not export the new name",
      ['import { now } from "./named";', "now();"],
      ["b.ts:1", "b.ts:2", "named.ts:1"],
    ],
  ] as const) {
    it(`leaves a file whole and lists it when ${name}`, async () => {
      const run = await migrate({
        "a.ts": lib,
        "other.ts": "export const clock = () => 3;\n",
        ...(name.includes("default")
          ? {
              "dflt.ts":
                "/** @deprecated */\nexport default function now() { return 1; }\n",
            }
          : {}),
        ...(name.includes("barrel")
          ? { "named.ts": 'export { now } from "./a";\n' }
          : {}),
        "b.ts": lines(...text),
      });
      expect(run).toMatchObject({ exitCode: 0, changed: {}, listed });
    });
  }

  it("leaves the declaration, its exports and the replacement alone", async () => {
    const text = [
      "/** @deprecated */",
      "function now(n = 0): number {",
      "  return n ? now(n - 1) : 1;",
      "}",
      "export function clock() {",
      "  return now();",
      "}",
      "export const x = now();",
      "export { now };",
      "export default now;",
    ];
    const run = await migrate({ "a.ts": lines(...text) });
    expect(run).toMatchObject({ exitCode: 0, listed: ["a.ts:6"] });
    expect(run.changed).toEqual({
      "a.ts": lines(...text.with(7, "export const x = clock();")),
    });
  });

  it("does not touch another symbol with the same name", async () => {
    const run = await migrate({
      "a.ts": lib,
      "b.ts": "const now = () => 5;\nnow();\n",
      "c.ts": 'import { now } from "lib";\nnow();\n',
    });
    expect(run).toMatchObject({ exitCode: 0, changed: {}, listed: [] });
  });

  for (const [params, message] of [
    ["symbol=now,replacement=a b", "is not a name"],
    ["symbol=now,replacement=new", "is a reserved word"],
    ["symbol=now,replacement=now", "is already the name"],
    ["symbol=nope,replacement=clock", 'no symbol named "nope"'],
    ["symbol=clock,replacement=now", "a.ts:3 is not @deprecated"],
    ["symbol=run,replacement=clock", "k.ts:2 is a method"],
    ["symbol=T,replacement=U", "k.ts:5 has the same name"],
  ] as const) {
    it(`refuses ${params}`, async () => {
      const run = await migrate(
        {
          "a.ts": lib,
          "k.ts": lines(
            "export class K {",
            "  /** @deprecated */ run() {}",
            "}",
            "/** @deprecated */ export const T = 1;",
            "export type T = number;",
          ),
        },
        params,
      );
      expect(run.error).toContain(message);
      expect(run).toMatchObject({ exitCode: 1, changed: {} });
    });
  }
});

describe("migrate-jsx-prop", () => {
  const migrate = (text: string, params = "old_name=id,new_name=testId") =>
    apply("migrate-jsx-prop", params, { "c.tsx": text });

  it("changes only the attribute with exactly this name", async () => {
    const run = await migrate(
      lines(
        'export const A = () => <Foo data-id="q" id="y" />;',
        "export const B = () => (",
        '  <Foo title="id=1" data-id id><Bar id={1} /><Bar id = "2" /></Foo>',
        ");",
        "export const C = (id: string) => <Foo",
        "  id",
        "    ={id}",
        '  xlink:id="z"',
        "/>;",
      ),
    );
    expect(run).toMatchObject({ exitCode: 0, listed: [] });
    expect(run.changed["c.tsx"]).toBe(
      lines(
        'export const A = () => <Foo data-id="q" testId="y" />;',
        "export const B = () => (",
        '  <Foo title="id=1" data-id testId><Bar testId={1} /><Bar testId = "2" /></Foo>',
        ");",
        "export const C = (id: string) => <Foo",
        "  testId",
        "    ={id}",
        '  xlink:id="z"',
        "/>;",
      ),
    );
  });

  it("changes a name with a namespace", async () => {
    const run = await migrate(
      'export const A = <use href="a" xlink:href="b" />;\n',
      "old_name=xlink:href,new_name=data-href",
    );
    expect(run.changed).toEqual({
      "c.tsx": 'export const A = <use href="a" data-href="b" />;\n',
    });
  });

  it("lists an element that has both attributes", async () => {
    const run = await migrate('export const A = <Foo id="1" testId="2" />;\n');
    expect(run).toMatchObject({
      exitCode: 0,
      changed: {},
      listed: ["c.tsx:1"],
    });
  });

  it("refuses a new name that is no attribute", async () => {
    const run = await migrate("<Foo id />;\n", "old_name=id,new_name=a b");
    expect(run.error).toContain('"a b" is not a new attribute name');
    expect(run.changed).toEqual({});
  });
});

describe("migrate-import-source", () => {
  it("changes only the module name, also over several lines", async () => {
    const run = await apply(
      "migrate-import-source",
      "old_source=react,new_source=preact",
      {
        "a.tsx": lines(
          'import react from "react"; import { memo } from "react";',
          "import {",
          "  react as r,",
          "} from 'react';",
          'import dom from "react-dom";',
          'const again = require("react");',
          'export { useState } from "react";',
          'export const later = () => import("react");',
        ),
        "b.js": 'import react from "react";\nexport const a = <b />;\n',
        "c.css": '/* react */ @import "react";\n@import "./react";\n',
      },
    );
    expect(run).toMatchObject({
      exitCode: 0,
      listed: ["a.tsx:8"],
    });
    expect(run.changed).toEqual({
      "a.tsx": lines(
        'import react from "preact"; import { memo } from "preact";',
        "import {",
        "  react as r,",
        "} from 'preact';",
        'import dom from "react-dom";',
        'const again = require("preact");',
        'export { useState } from "preact";',
        'export const later = () => import("react");',
      ),
      "b.js": 'import react from "preact";\nexport const a = <b />;\n',
      "c.css": '/* react */ @import "preact";\n@import "./react";\n',
    });
  });

  it.each([
    ["old_source=old.css,new_source=new.css", "old.css", "new.css", "new.css"],
    [
      "old_source=(a)/old.css,new_source=(b)/new one.css",
      "\\(a\\)/old.css",
      "(b)/new one.css",
      "\\(b\\)/new\\ one.css",
    ],
  ])(
    "changes every form of `@import` with %s",
    async (params, was, is, inUrl) => {
      const sheet = (quoted: string, url: string) =>
        lines(
          `@import url(${url});`,
          `@import "${quoted}"; @import url(${url}) screen;`,
          `@import url( "${quoted}" ) print; /* "old.css" url(old.css) */`,
          `@import URL(  ${url}  );\r`,
          `@import`,
          `  '${quoted}' layer(old.css);`,
          `/* @import "old.css"; */ @import /* "old.css" */ "${quoted}";`,
          `@import url(./old.css);`,
          `a { color: red; } @import url(${url});`,
        );
      const run = await apply("migrate-import-source", params, {
        "a.css": sheet(was, was),
      });
      expect(run.exitCode).toBe(0);
      expect(run.changed).toEqual({ "a.css": sheet(is, inUrl) });
    },
  );

  it("changes `import … = require()` and the script of a component", async () => {
    const run = await apply(
      "migrate-import-source",
      "old_source=./old,new_source=./new",
      {
        "a.ts": 'import old = require("./old"); // "./old"\nold;\n',
        "b.vue": '<script src="./old"></script>\n',
      },
    );
    expect(run.changed).toEqual({
      "a.ts": 'import old = require("./new"); // "./old"\nold;\n',
      "b.vue": '<script src="./new"></script>\n',
    });
  });
});
