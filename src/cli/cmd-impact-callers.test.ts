import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ImpactResult } from "../application/impact-engine";

const indexTs = join(import.meta.dir, "..", "index.ts");

let root: string;

function codemap(...args: string[]): string {
  const proc = Bun.spawnSync([process.execPath, indexTs, ...args], {
    env: { ...process.env, CODEMAP_ROOT: root },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(
      `codemap ${args.join(" ")} exited ${proc.exitCode}: ${proc.stderr.toString()}`,
    );
  }
  return proc.stdout.toString();
}

function impact(target: string, ...args: string[]): ImpactResult {
  return JSON.parse(
    codemap("impact", target, "--json", ...args),
  ) as ImpactResult;
}

const up = (target: string, depth: number, ...args: string[]) =>
  impact(target, "--direction", "up", "--depth", String(depth), ...args);

const down = (target: string, ...args: string[]) =>
  impact(target, "--direction", "down", ...args);

const rows = (result: ImpactResult) =>
  result.matches
    .map((m) => `${m.depth} ${m.name} ${m.file_path}`)
    .sort((a, b) => a.localeCompare(b));

const FILES: Record<string, string> = {
  "t.ts": "export function target(){return 1}",
  "top1.ts": "import { target } from './t'; target();",
  "top2.ts": "import { target } from './t'; target();",
  "top3.ts": "import { target } from './t'; target();",
  "run1.ts":
    "import { target } from './t'; export function run(){ return target(); }",
  "run2.ts":
    "import { target } from './t'; export function run(){ return target(); }",
  "use1.ts": "import { run } from './run1'; export function first(){ run(); }",
  "other.ts": [
    "export function run(){ return 0 }",
    "export function bystander(){ run(); }",
  ].join("\n"),

  "methods.ts": [
    "import { leaf } from './leaf';",
    "export class A {",
    "  save(){ leaf(); }",
    "}",
    "export class B {",
    "  save(){ leaf(); }",
    "}",
  ].join("\n"),
  "leaf.ts": "export function leaf(){}",

  "dup1.ts": "export function dup(){ inner1(); }\nfunction inner1(){}",
  "dup2.ts": "export function dup(){ inner2(); }\nfunction inner2(){}",
  "of1.ts": "import { dup } from './dup1'; export function usesOne(){ dup(); }",
  "of2.ts": "import { dup } from './dup2'; export function usesTwo(){ dup(); }",
  "alias.ts":
    "import { dup as other } from './dup1'; export function aliased(){ other(); }",
  "barrel.ts": "export { dup as renamed } from './dup1';",
  "rexp.ts":
    "import { renamed } from './barrel'; export function reexported(){ renamed(); }",
  "ns.ts":
    "import * as one from './dup1'; export function namespaced(){ one.dup(); }",
  "shadow.ts": [
    "export function dup(){ return 2 }",
    "export function shadowed(){ dup(); }",
  ].join("\n"),
  "pkg1.ts": "import { leaf } from './leaf'; export function wrap(){ leaf(); }",
  "pkg2.ts": "export function wrap(){ return 2 }",
  "consumer.ts":
    "import { wrap } from '@acme/core'; export function consumer(){ wrap(); }",

  "sink.ts": "export function sink(){}",
  "deep.ts": "export function deep(){}",
  "go1.ts": "import { deep } from './deep'; export function go(){ deep(); }",
  "go2.ts": "import { sink } from './sink'; export function go(){ sink(); }",
  "start.ts": "import { go } from './go2'; export function start(){ go(); }",

  "cjs.js": "const { dup } = require('./dup1');\nfunction legacy(){ dup(); }",

  "both.ts": [
    "import { dup } from './dup1';",
    "import { dup as second } from './dup2';",
    "export function both(){ dup(); second(); }",
  ].join("\n"),
};

const path = (from: string, to: string) =>
  (
    JSON.parse(
      codemap(
        "query",
        "--json",
        "-r",
        "call-path",
        "--params",
        `from=${from},to=${to}`,
      ),
    ) as { caller_name: string; callee_name: string; file_path: string }[]
  ).map((hop) => `${hop.caller_name} ${hop.callee_name} ${hop.file_path}`);

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "impact-callers-")));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "package.json"), "{}");
  for (const [name, source] of Object.entries(FILES)) {
    writeFileSync(join(root, "src", name), `${source}\n`);
  }
  codemap("--full");
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const TARGET_CALLERS = [
  "1 <module> src/top1.ts",
  "1 <module> src/top2.ts",
  "1 <module> src/top3.ts",
  "1 run src/run1.ts",
  "1 run src/run2.ts",
];

describe("impact: callers that share a name", () => {
  it("lists each file's top level and each file's function", () => {
    const result = up("target", 1);
    expect(rows(result)).toEqual(TARGET_CALLERS);
    expect(result.summary.nodes).toBe(5);
    expect(result.summary.by_kind).toEqual({ symbol: 5 });
  });

  it("goes on only for the function it found, in that function's file", () => {
    expect(rows(up("target", 3))).toEqual([
      ...TARGET_CALLERS,
      "2 first src/use1.ts",
    ]);
  });

  it("counts every caller against --limit and in --summary", () => {
    const limited = up("target", 1, "--limit", "4");
    expect(limited.matches).toHaveLength(4);
    expect(limited.summary.terminated_by).toBe("limit");
    expect(up("target", 1, "--summary").summary.nodes).toBe(5);
  });

  it("keeps a caller whose import can't be followed to one definition", () => {
    expect(rows(up("leaf", 2))).toContain("2 consumer src/consumer.ts");
    expect(rows(down("consumer"))).toContain("2 leaf src/pkg1.ts");
  });

  it("keeps two methods with one name in one file apart", () => {
    expect(
      up("leaf", 1)
        .matches.filter((m) => m.name === "save")
        .map((m) => [m.name, m.file_path, m.line_start]),
    ).toEqual([
      ["save", "src/methods.ts", 3],
      ["save", "src/methods.ts", 6],
    ]);
  });
});

describe("impact: targets that share a name", () => {
  it("--in finds the importers of that definition, under any local name", () => {
    expect(rows(up("dup", 1, "--in", "src/dup1.ts"))).toEqual([
      "1 aliased src/alias.ts",
      "1 both src/both.ts",
      "1 namespaced src/ns.ts",
      "1 reexported src/rexp.ts",
      "1 usesOne src/of1.ts",
    ]);
  });

  it("without --in lists the callers of every definition once", () => {
    expect(rows(up("dup", 1))).toEqual([
      "1 aliased src/alias.ts",
      "1 both src/both.ts",
      "1 legacy src/cjs.js",
      "1 namespaced src/ns.ts",
      "1 reexported src/rexp.ts",
      "1 shadowed src/shadow.ts",
      "1 usesOne src/of1.ts",
      "1 usesTwo src/of2.ts",
    ]);
  });

  it("walks down into the definition that is called", () => {
    expect(down("usesTwo").matches.map((m) => [m.depth, m.name])).toEqual([
      [1, "dup"],
      [2, "inner2"],
    ]);
  });

  it("walks down into both when one function calls both", () => {
    expect(rows(down("both"))).toEqual([
      "1 dup src/both.ts",
      "1 second src/both.ts",
      "2 inner1 src/dup1.ts",
      "2 inner2 src/dup2.ts",
    ]);
  });
});

describe("call-path: functions that share a name", () => {
  it("doesn't join two of them into one path", () => {
    expect(path("start", "deep")).toEqual([]);
    expect(path("start", "sink")).toEqual([
      "start go src/start.ts",
      "go sink src/go2.ts",
    ]);
  });

  it("follows the definition a call resolves to, under any local name", () => {
    expect(path("aliased", "inner1")).toEqual([
      "aliased other src/alias.ts",
      "dup inner1 src/dup1.ts",
    ]);
    expect(path("aliased", "inner2")).toEqual([]);
  });

  it("keeps a hop through an import that can't be followed", () => {
    expect(path("consumer", "leaf")).toEqual([
      "consumer wrap src/consumer.ts",
      "wrap leaf src/pkg1.ts",
    ]);
  });
});
