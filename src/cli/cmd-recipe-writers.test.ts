import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { fixtureGitEnv } from "../test-helpers/git-env";

const indexTs = join(import.meta.dir, "..", "index.ts");

let root: string;

function codemap(...args: string[]) {
  const proc = Bun.spawnSync([process.execPath, indexTs, ...args], {
    cwd: root,
    env: { ...fixtureGitEnv(), CODEMAP_ROOT: root },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    out: proc.stdout.toString(),
    err: proc.stderr.toString(),
  };
}

function index(files: Record<string, string>): void {
  for (const [name, source] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), source);
  }
  expect(codemap("--full").exitCode).toBe(0);
}

const read = (name: string) => readFileSync(join(root, name), "utf8");

function rows(recipe: string, params?: string): Record<string, unknown>[] {
  const result = codemap(
    "query",
    "--json",
    "--recipe",
    recipe,
    ...(params === undefined ? [] : ["--params", params]),
  );
  expect(result.exitCode).toBe(0);
  return (JSON.parse(result.out) as Record<string, unknown>[]).map(
    ({ actions: _actions, ...row }) => row,
  );
}

function apply(recipe: string, params?: string) {
  return codemap(
    "apply",
    recipe,
    "--yes",
    "--force",
    "--json",
    ...(params === undefined ? [] : ["--params", params]),
  );
}

const unused = (file: string) =>
  rows("unused-imports")
    .filter((row) => row.file_path === file)
    .flatMap((row) => JSON.parse(row.unused_names as string) as string[]);

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "codemap-writers-")));
  writeFileSync(join(root, "package.json"), "{}\n");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("unused-imports over several lines", () => {
  const lib = `export const a = 1;
export const b = 2;
export const c = 3;
export default function d() {}
`;

  it("removes the unused names and keeps the rest of the statement", () => {
    index({
      "src/lib.ts": lib,
      "src/some.ts": `import {
  a,
  b,
  c
} from "./lib";
export const use = [a, c];
`,
      "src/last.ts": `import {
  a,
  b
} from "./lib";
export const use = a;
`,
      "src/default.ts": `import d, {
  a, b,
  c,
} from "./lib";
export const use = [b];
d();
`,
      "src/all.ts": `import {
  a,
  b,
} from "./lib";
export const use = 1;
`,
      "src/crlf.ts": `import {\r\n  a,\r\n  b,\r\n} from "./lib";\r\nexport const use = b;\r\n`,
    });

    expect(apply("unused-imports").exitCode).toBe(0);

    expect(read("src/some.ts")).toBe(`import {
  a,

  c
} from "./lib";
export const use = [a, c];
`);
    expect(read("src/last.ts")).toBe(`import {
  a,

} from "./lib";
export const use = a;
`);
    expect(read("src/default.ts")).toBe(`import d, {
  b,

} from "./lib";
export const use = [b];
d();
`);
    expect(read("src/all.ts")).toBe(`



export const use = 1;
`);
    expect(read("src/crlf.ts")).toBe(
      `import {\r\n\r\n  b,\r\n} from "./lib";\r\nexport const use = b;\r\n`,
    );
    expect(rows("unused-imports")).toEqual([]);
  });

  it("removes an unused default and keeps the named ones", () => {
    index({
      "src/lib.ts": lib,
      "src/a.ts": `import d, {
  a,
} from "./lib";
export const use = a;
`,
    });

    expect(apply("unused-imports").exitCode).toBe(0);

    expect(read("src/a.ts")).toBe(`import {
  a,
} from "./lib";
export const use = a;
`);
  });

  it("leaves a statement with a comment or other code beside it alone", () => {
    const comment = `import {
  a, // kept for later
  b,
} from "./lib";
export const use = b;
`;
    const beside = `import {
  a,
  b,
} from "./lib"; use(b);
function use(value: number) {}
`;
    index({
      "src/lib.ts": lib,
      "src/comment.ts": comment,
      "src/beside.ts": beside,
    });

    expect(rows("unused-imports")).toEqual([]);
  });
});

describe("unused-imports and React", () => {
  const react = {
    "node_modules/react/package.json": `{"name":"react"}\n`,
  };
  const component = `import React, { useState } from "react";
export const C = () => <div />;
`;
  const tsconfig = (jsx: string) =>
    JSON.stringify({ compilerOptions: { jsx } });

  it("keeps it when JSX is compiled the classic way", () => {
    index({
      ...react,
      "classic/tsconfig.json": tsconfig("react"),
      "classic/a.tsx": component,
      "native/tsconfig.json": tsconfig("react-native"),
      "native/a.tsx": component,
      "unset/a.jsx": component,
      "source/tsconfig.json": JSON.stringify({
        compilerOptions: { jsx: "react", jsxImportSource: "react" },
      }),
      "source/a.tsx": component,
      "pragma/tsconfig.json": tsconfig("react-jsx"),
      "pragma/a.tsx": `/** @jsxRuntime classic */\n${component}`,
      "factory/tsconfig.json": tsconfig("react-jsx"),
      "factory/a.tsx": `/** @jsx h */
import { h, render } from "preact";
export const C = () => <div />;
`,
      "plain/tsconfig.json": tsconfig("react"),
      "plain/a.tsx": `import React from "react";\nexport const x = 1;\n`,
    });

    for (const file of [
      "classic/a.tsx",
      "native/a.tsx",
      "unset/a.jsx",
      "source/a.tsx",
      "pragma/a.tsx",
    ]) {
      expect([file, unused(file)]).toEqual([file, ["useState"]]);
    }
    expect(unused("factory/a.tsx")).toEqual(["render"]);
    expect(unused("plain/a.tsx")).toEqual(["React"]);
  });

  it("lists it when a tsconfig says the runtime is automatic", () => {
    index({
      ...react,
      "automatic/tsconfig.json": tsconfig("react-jsx"),
      "automatic/a.tsx": component,
      "preserve/tsconfig.json": tsconfig("preserve"),
      "preserve/a.tsx": component,
      "solution/tsconfig.json": `{"files": [], "references": [{"path": "./tsconfig.app.json"}]}`,
      "solution/tsconfig.app.json": JSON.stringify({
        compilerOptions: { jsx: "react-jsx" },
        include: ["src"],
      }),
      "solution/src/a.tsx": component,
    });

    for (const file of [
      "automatic/a.tsx",
      "preserve/a.tsx",
      "solution/src/a.tsx",
    ]) {
      expect([file, unused(file)]).toEqual([file, ["React", "useState"]]);
    }
  });
});

describe("unused-imports and {@link}", () => {
  it("says which names only a doc comment uses, and keeps them", () => {
    const only = `import { Foo } from "./lib";
/** Like {@link Foo}. */
export const x = 1;
`;
    index({
      "src/lib.ts": `export class Foo {}
export class Bar {}
export class Baz {}
export class Qux {}
`,
      "src/mixed.ts": `import { Foo, Bar, Baz, Qux } from "./lib";
/** See {@link Foo.name | the name} and {@linkcode Qux}. */
export const x = Baz;
// {@link Bar} in a line comment documents nothing.
`,
      "src/only.ts": only,
    });

    const listed = rows("unused-imports").map((row) => [
      row.file_path,
      row.unused_names,
      row.link_only_names,
      row.after_pattern,
    ]);
    expect(listed).toEqual([
      [
        "src/mixed.ts",
        `["Bar","Foo","Qux"]`,
        `["Foo","Qux"]`,
        `import { Foo, Baz, Qux } from "./lib";`,
      ],
      ["src/only.ts", `["Foo"]`, `["Foo"]`, undefined],
    ]);

    expect(apply("unused-imports").exitCode).toBe(0);
    expect(read("src/only.ts")).toBe(only);
  });
});

describe("migrate-deprecated", () => {
  const params = "symbol=oldName,replacement=newName";
  const use = `import { oldName } from "./errors";\noldName();\n`;

  it("refuses a replacement that the imported module doesn't export", () => {
    index({
      "src/errors.ts": `/** @deprecated */\nexport function oldName() {}\n`,
      "src/server.ts": "export function newName() {}\n",
      "src/use.ts": use,
    });

    const result = apply("migrate-deprecated", params);

    expect(result.exitCode).not.toBe(0);
    expect(result.out + result.err).toContain(
      `src/errors.ts does not export \\"newName\\"`,
    );
    expect(read("src/use.ts")).toBe(use);
  });

  it("refuses the same for a member of a namespace import", () => {
    const namespace = `import * as errors from "./errors";\nerrors.oldName();\n`;
    index({
      "src/errors.ts": `/** @deprecated */\nexport function oldName() {}\n`,
      "src/use.ts": namespace,
    });

    expect(apply("migrate-deprecated", params).exitCode).not.toBe(0);
    expect(read("src/use.ts")).toBe(namespace);
  });

  it("accepts one that the module passes on with export *", () => {
    index({
      "src/errors.ts": `export * from "./server";\n/** @deprecated */\nexport function oldName() {}\n`,
      "src/server.ts": "export function newName() {}\n",
      "src/use.ts": use,
    });

    expect(apply("migrate-deprecated", params).exitCode).toBe(0);
    expect(read("src/use.ts")).toBe(
      `import { newName } from "./errors";\nnewName();\n`,
    );
  });
});

describe("migrate-import-source", () => {
  it("also changes export … from", () => {
    index({
      "src/old.ts": "export const a = 1;\nexport const b = 2;\n",
      "src/new.ts": "export const a = 1;\nexport const b = 2;\n",
      "src/barrel.ts": `export { a, b } from "./old";
export * from './old';
export * as all from "./old";
export type {
  A,
} from "./old";
import { a } from "./old";
export { a as again };
`,
    });
    const params = "old_source=./old,new_source=./new";

    const result = apply("migrate-import-source", params);

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.out).skipped_uses).toBeUndefined();
    expect(read("src/barrel.ts")).toBe(`export { a, b } from "./new";
export * from './new';
export * as all from "./new";
export type {
  A,
} from "./new";
import { a } from "./new";
export { a as again };
`);
  });
});
