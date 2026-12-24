import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { ImpactResult } from "../application/impact-engine";
import type { CallPathHop, Neighbour } from "../application/trace-engine";

const indexTs = join(import.meta.dir, "..", "index.ts");
const LIMIT_MS = 60_000;

const FILES: Record<string, string> = {
  "package.json":
    '{"name":"app","workspaces":["packages/*"],"devDependencies":{"@testing-library/react":"16"}}',
  "tsconfig.json": '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}',
  "src/canvas.ts": [
    "const render = (a: number) => leaf(a);",
    "export const draw = () => render(1);",
    "export function leaf(a: number) { return a; }",
  ].join("\n"),
  "src/store.ts":
    "export class Store { screen() { return 1; } routes() { return 2; } }",
  "src/library.ts": [
    'import { render, screen } from "@testing-library/react";',
    "export function check() { return render(screen()); }",
  ].join("\n"),
  "src/renamed.ts": [
    'import { screen as render } from "@testing-library/react";',
    "export function checkRenamed() { return render(); }",
  ].join("\n"),
  "src/old.js": [
    'const { render } = require("@testing-library/react");',
    "exports.checkOld = function checkOld() { return render(3); };",
  ].join("\n"),
  "src/old-lines.js": [
    "const {",
    "  screen: { deep },",
    "  screen: render = deep,",
    "  ...rest",
    '} = require("@testing-library/react");',
    "exports.checkLines = function checkLines() { return render(4); };",
  ].join("\n"),
  "src/old-member.js": [
    "const {",
    "  render,",
    '} = require("@testing-library/react").pure;',
    "exports.checkMember = function checkMember() { return render(5); };",
  ].join("\n"),
  "src/old-own.js": [
    "const {",
    "  leaf,",
    "} = require('./canvas');",
    "const {",
    "  render,",
    "} = leaf;",
    'const library = require("@testing-library/react");',
    "exports.useLeaf = function useLeaf() { return leaf(library, render); };",
  ].join("\n"),
  "src/unknown.ts": [
    'import { cleanup } from "@testing-library/react";',
    "export function reset() { return cleanup(); }",
  ].join("\n"),
  "src/run.ts":
    "export function run(routes: () => number) { return routes(); }",
  "packages/ui/package.json": '{"name":"@app/ui","main":"dist/index.js"}',
  "packages/ui/src/index.ts": "export function paint() { return 1; }",
  "src/page.ts": [
    'import { paint } from "@app/ui";',
    "export function page() { return paint(); }",
  ].join("\n"),
  "src/missing.ts": [
    'import { paint } from "./generated";',
    "export function fromMissing() { return paint(); }",
  ].join("\n"),
  "src/missing-alias.ts": [
    'import { paint } from "@/generated";',
    "export function fromAlias() { return paint(); }",
  ].join("\n"),
  "src/act.ts": "export function act() {}",
  "src/library-act.ts": [
    'import { act } from "@testing-library/react";',
    "export function useAct() { return act(); }",
  ].join("\n"),
};

const INSTALLED: Record<string, string> = {
  "node_modules/@testing-library/react/package.json":
    '{"name":"@testing-library/react","version":"16.0.0","main":"index.js"}',
  "node_modules/@testing-library/react/index.js":
    "exports.render = () => 1; exports.screen = () => 2;",
};

describe.each([
  ["not installed", FILES],
  ["installed", { ...FILES, ...INSTALLED }],
])("names of a library that is %s", (_, files) => {
  let root: string;

  function json<T>(...args: string[]): T {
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
    return JSON.parse(proc.stdout.toString()) as T;
  }

  const walk = (target: string, direction: string, ...args: string[]) =>
    json<ImpactResult>(
      "impact",
      target,
      "--json",
      "--direction",
      direction,
      ...args,
    )
      .matches.map((m) => `${m.depth} ${m.name}`)
      .toSorted();
  const callers = (target: string, ...args: string[]) =>
    walk(target, "up", ...args);

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "codemap-library-names-")));
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), `${text}\n`);
    }
  }, LIMIT_MS);

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it(
    "are no calls of a project function",
    () => {
      expect(callers("render")).toEqual(["1 draw"]);
      expect(callers("render", "--in", "src/canvas.ts")).toEqual(["1 draw"]);
      expect(callers("leaf", "--depth", "0")).toEqual([
        "1 render",
        "1 useLeaf",
        "2 draw",
      ]);
    },
    LIMIT_MS,
  );

  it(
    "lead nowhere on the way down",
    () => {
      const all = ["--depth", "0"];
      expect(walk("check", "down", ...all)).toEqual(["1 render", "1 screen"]);
      for (const name of ["checkOld", "checkLines", "checkMember"]) {
        expect(walk(name, "down", ...all), name).toEqual(["1 render"]);
      }
      expect(walk("draw", "down", ...all)).toEqual(["1 render", "2 leaf"]);
    },
    LIMIT_MS,
  );

  it(
    "are no calls of a method",
    () => {
      expect(callers("screen")).toEqual([]);
      expect(callers("screen", "--in", "src/store.ts")).toEqual([]);
    },
    LIMIT_MS,
  );

  it(
    "are found by name when the project has no definition",
    () => {
      expect(callers("cleanup")).toEqual(["1 reset"]);
    },
    LIMIT_MS,
  );

  it(
    "don't hide callers behind an import that can lead to the function",
    () => {
      const all = ["1 fromAlias", "1 fromMissing", "1 page"];
      expect(callers("paint")).toEqual(all);
      expect(callers("paint", "--in", "packages/ui/src/index.ts")).toEqual(all);
    },
    LIMIT_MS,
  );

  it(
    "join no path in trace",
    () => {
      const path = (from: string, to: string) =>
        json<{ path: CallPathHop[] }>("trace", "--from", from, "--to", to).path;
      expect(path("check", "render")).toEqual([]);
      expect(path("check", "leaf")).toEqual([]);
      expect(path("checkLines", "leaf")).toEqual([]);
      expect(path("draw", "leaf")).toHaveLength(2);
      expect(path("page", "paint")).toHaveLength(1);
      expect(path("reset", "cleanup")).toHaveLength(1);
    },
    LIMIT_MS,
  );

  it(
    "are left out of node and explore",
    () => {
      for (const command of ["node", "explore"]) {
        const rows = Object.values(
          json<Record<string, unknown>>(command, "render"),
        ).flatMap((value) => (Array.isArray(value) ? value : []));
        const calledBy = rows
          .filter((row: Neighbour) => row.edge === "called_by")
          .map((row: Neighbour) => row.name);
        expect(calledBy, command).toEqual(["draw"]);
      }
    },
    LIMIT_MS,
  );

  it(
    "don't hide an unused function from untested-and-dead",
    () => {
      const dead = json<{ name: string }[]>(
        "query",
        "--json",
        "-r",
        "untested-and-dead",
      );
      expect(dead.map((row) => row.name)).toContain("act");
    },
    LIMIT_MS,
  );

  it(
    "of a parameter are no calls of a method",
    () => {
      expect(callers("routes")).toEqual([]);
      expect(callers("routes", "--in", "src/store.ts")).toEqual([]);
    },
    LIMIT_MS,
  );
});

it(
  "index-summary counts no library call as one with a target",
  () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "codemap-summary-")));
    try {
      writeFileSync(join(root, "package.json"), '{"name":"app"}\n');
      writeFileSync(join(root, "own.js"), "exports.leaf = () => 1;\n");
      writeFileSync(
        join(root, "old.js"),
        [
          'const { render } = require("@testing-library/react");',
          'const { leaf } = require("./own");',
          "render();",
          "leaf();",
        ].join("\n"),
      );
      const proc = Bun.spawnSync(
        [process.execPath, indexTs, "query", "--json", "-r", "index-summary"],
        { env: { ...process.env, CODEMAP_ROOT: root }, stdout: "pipe" },
      );
      // require (once), render and leaf; only leaf has a target.
      expect(JSON.parse(proc.stdout.toString())).toMatchObject([
        { calls: 3, calls_with_target: 1, calls_unresolved: 0 },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  LIMIT_MS,
);
