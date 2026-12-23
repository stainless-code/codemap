/**
 * `call-path`, `trace` and `explore` on graphs with far
 * more paths than nodes (#439). Each run is a child process, so a walk that
 * follows every path is killed at the limit and fails the test instead of
 * hanging the suite.
 */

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

import type {
  CallPathHop,
  ExploreComposeResult,
  TraceComposeResult,
} from "../application/trace-engine";

const indexTs = join(import.meta.dir, "..", "index.ts");

/**
 * The old walks need minutes here. They also take about 1 GB per second, so
 * the limit is no longer than a slow CI runner needs.
 */
const WALK_LIMIT_MS = 15_000;
const TEST_LIMIT_MS = WALK_LIMIT_MS + 5_000;
const LAYERS = 11;
const WIDTH = 6;
const TOP = LAYERS - 1;
const RING = 16;

let root: string;

function codemap(args: string[]): string {
  const proc = Bun.spawnSync([process.execPath, indexTs, ...args], {
    env: { ...process.env, CODEMAP_ROOT: root },
    stdout: "pipe",
    stderr: "pipe",
    timeout: WALK_LIMIT_MS,
    killSignal: "SIGKILL",
  });
  if (proc.exitCode !== 0) {
    throw new Error(
      `codemap ${args.join(" ")} exited ${proc.exitCode ?? proc.signalCode}: ${proc.stderr.toString()}`,
    );
  }
  return proc.stdout.toString();
}

function recipe<T>(id: string, params: string): T[] {
  return JSON.parse(
    codemap(["query", "--json", "--recipe", id, "--params", params]),
  ) as T[];
}

const callPath = (params: string) => recipe<CallPathHop>("call-path", params);

/** `a → b → c`, after checking that each hop starts where the last one ended. */
function route(rows: CallPathHop[]): string {
  rows.forEach((row, i) => {
    expect(row.hop).toBe(i + 1);
    if (i > 0) expect(row.caller_name).toBe(rows[i - 1]!.callee_name);
  });
  return [rows[0]?.caller_name, ...rows.map((row) => row.callee_name)].join(
    " → ",
  );
}

function write(name: string, lines: string[]): void {
  writeFileSync(join(root, "src", `${name}.ts`), lines.join("\n"));
}

/** A module that imports and calls the function of every module in `deps`. */
function writeModule(name: string, deps: string[]): void {
  write(name, [
    ...deps.map((dep) => `import { ${dep} } from "./${dep}";`),
    `export function ${name}() { ${deps.map((dep) => `${dep}();`).join(" ")} }`,
  ]);
}

const layer = (l: number) =>
  Array.from({ length: WIDTH }, (_, w) => `layer${l}_${w}`);
const ring = Array.from({ length: RING }, (_, i) => `ring${i}`);

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "call-path-walk-")));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "package.json"), "{}");
  for (let l = 0; l < LAYERS; l++) {
    for (const name of layer(l)) writeModule(name, l > 0 ? layer(l - 1) : []);
  }
  for (const name of ring) {
    writeModule(
      name,
      ring.filter((other) => other !== name),
    );
  }
  writeModule("missing", []);

  // Two shortest routes from start to finish, and a longer one that sorts first.
  writeModule("finish", []);
  writeModule("midB", ["finish"]);
  writeModule("midA", ["finish"]);
  writeModule("aaa", ["midB"]);
  writeModule("start", ["midB", "aaa", "midA"]);

  // `twin` has two definitions, and the file of `origin` holds one of them.
  write("p", [
    'import { q } from "./q";',
    "export function origin() { q(); }",
    "export function twin() {}",
  ]);
  write("q", [
    'import { origin } from "./p";',
    'import { twin } from "./r";',
    "export function q() { origin(); twin(); }",
  ]);
  write("r", ["export function twin() {}"]);

  codemap(["--full"]);
}, 60_000);

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("call-path on a dense graph", () => {
  for (const via of ["calls", "dependencies", "all"]) {
    const nodes = (names: string[]) =>
      names
        .map((n) => (via === "dependencies" ? `src/${n}.ts` : n))
        .join(" → ");

    it(
      `via=${via} returns nothing when no path exists`,
      () => {
        for (const from of [`layer${TOP}_0`, "ring0"]) {
          expect(callPath(`from=${from},to=missing,via=${via}`)).toEqual([]);
        }
      },
      2 * TEST_LIMIT_MS,
    );

    it(
      `via=${via} returns the first shortest path by name`,
      () => {
        expect(
          route(callPath(`from=layer${TOP}_0,to=layer0_3,via=${via}`)),
        ).toBe(
          nodes([
            ...Array.from({ length: TOP }, (_, i) => `layer${TOP - i}_0`),
            "layer0_3",
          ]),
        );
        expect(route(callPath(`from=ring3,to=ring7,via=${via}`))).toBe(
          nodes(["ring3", "ring7"]),
        );
      },
      2 * TEST_LIMIT_MS,
    );
  }

  it(
    "trace returns an empty path when none exists",
    () => {
      const trace = JSON.parse(
        codemap(["trace", "--from", `layer${TOP}_0`, "--to", "missing"]),
      ) as TraceComposeResult;
      expect(trace.path).toEqual([]);
    },
    TEST_LIMIT_MS,
  );
});

describe("call-path route choice", () => {
  it("takes the first of two shortest call paths by name", () => {
    expect(route(callPath("from=start,to=finish"))).toBe(
      "start → midA → finish",
    );
  });

  it("does not return to a start file that also defines the target", () => {
    expect(route(callPath("from=origin,to=twin,via=dependencies"))).toBe(
      "src/p.ts → src/q.ts → src/r.ts",
    );
  });

  it(
    "does not report a longer cycle as a path from a symbol to itself",
    () => {
      for (const via of ["calls", "dependencies"]) {
        expect(callPath(`from=ring0,to=ring0,via=${via}`)).toEqual([]);
      }
    },
    2 * TEST_LIMIT_MS,
  );
});

describe("explore on a dense graph", () => {
  const calls = (name: string) =>
    (
      JSON.parse(
        codemap(["explore", name, "--depth", "8", "--budget-chars", "100000"]),
      ) as ExploreComposeResult
    ).rows.filter((row) => row.kind !== "file");

  it(
    "returns each call neighbor once, at its nearest depth",
    () => {
      const expected: Record<string, number> = {};
      for (let l = 0; l < LAYERS; l++) {
        if (l === 5) continue;
        for (const name of layer(l)) expected[name] = Math.abs(l - 5);
      }
      const rows = calls("layer5_0");
      expect(
        Object.fromEntries(rows.map((row) => [row.name, row.depth])),
      ).toEqual(expected);
      expect(rows).toHaveLength(Object.keys(expected).length);
    },
    TEST_LIMIT_MS,
  );

  it(
    "finishes on a graph where everything calls everything",
    () => {
      const names = ring.slice(1).toSorted();
      for (const edge of ["called_by", "calls"]) {
        expect(
          calls("ring0")
            .filter((row) => row.edge === edge && row.depth === 1)
            .map((row) => row.name)
            .toSorted(),
        ).toEqual(names);
      }
    },
    2 * TEST_LIMIT_MS,
  );
});
