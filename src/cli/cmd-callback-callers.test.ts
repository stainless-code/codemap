/**
 * Calls made inside unnamed callbacks belong to the nearest enclosing named
 * function, so every call-graph walker (`impact`, `trace`, `node`, the
 * `call-path` / `symbol-neighborhood` / `find-call-sites` recipes) sees them.
 * Module-level callbacks belong to `<module>`.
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

import type { ImpactResult } from "../application/impact-engine";
import type {
  CallPathHop,
  SymbolNeighborhoodRow,
} from "../application/trace-engine";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

installCodemapTestTeardown();

const indexTs = join(import.meta.dir, "..", "index.ts");

let root: string;

function codemap(args: string[]): string {
  const proc = Bun.spawnSync([process.execPath, indexTs, ...args], {
    env: { ...process.env, CODEMAP_ROOT: root },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
    killSignal: "SIGKILL",
  });
  if (proc.exitCode !== 0) {
    throw new Error(
      `codemap ${args.join(" ")} exited ${proc.exitCode ?? proc.signalCode}: ${proc.stderr.toString()}`,
    );
  }
  return proc.stdout.toString();
}

function impactNames(target: string, direction: "up" | "down"): string[] {
  const result = JSON.parse(
    codemap(["impact", target, "--direction", direction, "--json"]),
  ) as ImpactResult;
  return result.matches.map((m) => m.name ?? "");
}

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "callback-callers-")));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "package.json"), "{}");
  writeFileSync(
    join(root, "src", "a.ts"),
    [
      "export function helper(x: number) { return x; }",
      "export function outer(xs: number[]) { return xs.map((x) => helper(x)); }",
      "export function top(xs: number[]) { return outer(xs); }",
      "function describeLike(f: (x: number) => number) { return f(1); }",
      "describeLike((x) => helper(x));",
      "",
    ].join("\n"),
  );
  codemap(["--full"]);
}, 60_000);

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("calls inside callbacks", () => {
  it("impact up from helper names outer, not <anonymous>", () => {
    expect(impactNames("helper", "up")).toContain("outer");
  });

  it("impact down from outer reaches helper", () => {
    expect(impactNames("outer", "down")).toContain("helper");
  });

  it("trace from top reaches helper through outer in two hops", () => {
    const out = JSON.parse(
      codemap(["trace", "--from", "top", "--to", "helper"]),
    ) as { path: CallPathHop[] };
    expect(out.path.map((row) => row.callee_name)).toEqual(["outer", "helper"]);
    expect(out.path[0]?.caller_name).toBe("top");
  });

  it("node neighborhood for outer contains helper", () => {
    const out = JSON.parse(codemap(["node", "outer"])) as {
      neighborhood: SymbolNeighborhoodRow[];
    };
    expect(out.neighborhood.map((row) => row.name)).toContain("helper");
  });

  it("call-path recipe routes outer to helper", () => {
    const rows = JSON.parse(
      codemap([
        "query",
        "--json",
        "--recipe",
        "call-path",
        "--params",
        "from=outer,to=helper",
      ]),
    ) as CallPathHop[];
    expect(rows.map((row) => row.callee_name)).toContain("helper");
    expect(rows[0]?.caller_name).toBe("outer");
  });

  it("symbol-neighborhood recipe reaches helper from outer", () => {
    const rows = JSON.parse(
      codemap([
        "query",
        "--json",
        "--recipe",
        "symbol-neighborhood",
        "--params",
        "name=outer",
      ]),
    ) as SymbolNeighborhoodRow[];
    expect(rows.map((row) => row.name)).toContain("helper");
  });

  it("find-call-sites names outer and <module> as callers of helper", () => {
    const rows = JSON.parse(
      codemap([
        "query",
        "--json",
        "--recipe",
        "find-call-sites",
        "--params",
        "callee=helper",
      ]),
    ) as { caller_name: string }[];
    const callers = rows.map((row) => row.caller_name);
    expect(callers).toContain("outer");
    expect(callers).toContain("<module>");
    expect(callers).not.toContain("<anonymous>");
  });
});
