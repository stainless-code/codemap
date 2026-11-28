import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

installCodemapTestTeardown();

const repoRoot = join(import.meta.dir, "..", "..");
const indexTs = join(repoRoot, "src", "index.ts");
const fixtures = join(repoRoot, "fixtures", "golden", "resolution");
let bunBin: string | null = null;
const tempDirs: string[] = [];
let brokenRoot = "";
let healthyRoot = "";

async function runCli(
  args: string[],
  opts: { env?: Record<string, string> } = {},
): Promise<{ exitCode: number; out: string; err: string }> {
  if (bunBin === null) {
    throw new Error(
      "cmd-resolution-coverage.test: bunBin not initialised by beforeAll.",
    );
  }
  const proc = Bun.spawn([bunBin, indexTs, ...args], {
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    env: { ...process.env, ...opts.env },
  });
  const exitCode = await proc.exited;
  const out = await new Response(proc.stdout).text();
  const err = await new Response(proc.stderr).text();
  return { exitCode, out, err };
}

function envFor(root: string): Record<string, string> {
  return { CODEMAP_ROOT: root, CODEMAP_STATE_DIR: join(root, ".state") };
}

function copyFixture(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `codemap-cli-${name}-`));
  cpSync(join(fixtures, name), dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

beforeAll(async () => {
  bunBin = Bun.which("bun");
  if (!bunBin || !existsSync(indexTs)) {
    throw new Error(
      `cmd-resolution-coverage.test: cannot locate Bun (${bunBin}) or src entry (${indexTs}).`,
    );
  }
  brokenRoot = copyFixture("unresolvable-imports");
  healthyRoot = copyFixture("healthy-imports");
  for (const root of [brokenRoot, healthyRoot]) {
    const idx = await runCli(["--full"], { env: envFor(root) });
    if (idx.exitCode !== 0) {
      throw new Error(`fixture index failed for ${root}: ${idx.err}`);
    }
  }
}, 120_000);

describe("CLI resolution coverage — unresolvable fixture", () => {
  it("index output reports resolved / external / unresolved counts and top specifiers", async () => {
    const r = await runCli(["--full"], { env: envFor(brokenRoot) });
    expect(r.exitCode).toBe(0);
    expect(r.out).toContain("Resolution coverage");
    expect(r.out).toMatch(/resolved:\s+2/);
    expect(r.out).toMatch(/external:\s+2/);
    expect(r.out).toMatch(/unresolved:\s+10/);
    expect(r.out).toContain("Top unresolved specifiers");
    expect(r.out).toContain("./missing-a");
    expect(r.out).toContain("83.3%");
  }, 60_000);

  it("context carries coverage in the envelope and freshness", async () => {
    const r = await runCli(["context"], { env: envFor(brokenRoot) });
    expect(r.exitCode).toBe(0);
    const envelope = JSON.parse(r.out) as {
      resolution_coverage?: Record<string, unknown>;
      index_freshness?: { resolution_coverage?: Record<string, unknown> };
    };
    expect(envelope.resolution_coverage).toMatchObject({
      resolved: 2,
      external: 2,
      unresolved: 10,
      unresolved_ratio: 0.833,
    });
    expect(envelope.index_freshness?.resolution_coverage).toEqual(
      envelope.resolution_coverage,
    );
  }, 60_000);

  it("impact warns when the empty result sits on a mostly unresolved graph", async () => {
    const r = await runCli(["impact", "isolatedFn", "--json"], {
      env: envFor(brokenRoot),
    });
    expect(r.exitCode).toBe(0);
    const payload = JSON.parse(r.out) as {
      matches: unknown[];
      warning?: string;
    };
    expect(payload.matches).toEqual([]);
    expect(payload.warning).toContain("unresolved");
    expect(payload.warning).toContain("10 of 12");
  }, 60_000);

  it("trace warns when the call path is empty", async () => {
    const r = await runCli(
      ["trace", "--from", "isolatedFn", "--to", "missingFn", "--compact"],
      { env: envFor(brokenRoot) },
    );
    expect(r.exitCode).toBe(0);
    const payload = JSON.parse(r.out) as {
      path: unknown[];
      warning?: string;
    };
    expect(payload.path).toEqual([]);
    expect(payload.warning).toContain("unresolved");
  }, 60_000);

  it("impact prints the warning in the default terminal renderer", async () => {
    const r = await runCli(["impact", "isolatedFn"], {
      env: envFor(brokenRoot),
    });
    expect(r.exitCode).toBe(0);
    expect(r.out).toContain("# impact symbol:isolatedFn");
    expect(r.err).toContain("warning:");
    expect(r.err).toContain("10 of 12");
  }, 60_000);

  it("affected keeps the array contract and warns on stderr", async () => {
    const r = await runCli(["affected", "src/isolated.ts", "--json"], {
      env: envFor(brokenRoot),
    });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.out)).toEqual([]);
    expect(r.err).toContain("unresolved");
    expect(r.err).toContain("10 of 12");
  }, 60_000);
});

describe("CLI resolution coverage — healthy fixture", () => {
  it("context reports a zero unresolved ratio", async () => {
    const r = await runCli(["context"], { env: envFor(healthyRoot) });
    expect(r.exitCode).toBe(0);
    const envelope = JSON.parse(r.out) as {
      resolution_coverage?: Record<string, unknown>;
    };
    expect(envelope.resolution_coverage).toMatchObject({
      resolved: 2,
      external: 0,
      unresolved: 0,
      unresolved_ratio: 0,
      top_unresolved: [],
    });
  }, 60_000);

  it("empty impact, trace and affected results carry no warning", async () => {
    const impact = await runCli(["impact", "isolatedFn", "--json"], {
      env: envFor(healthyRoot),
    });
    expect(impact.exitCode).toBe(0);
    expect(
      (JSON.parse(impact.out) as { warning?: string }).warning,
    ).toBeUndefined();

    const trace = await runCli(
      ["trace", "--from", "isolatedFn", "--to", "missingFn", "--compact"],
      { env: envFor(healthyRoot) },
    );
    expect(trace.exitCode).toBe(0);
    expect(
      (JSON.parse(trace.out) as { warning?: string }).warning,
    ).toBeUndefined();

    const affected = await runCli(["affected", "src/isolated.ts", "--json"], {
      env: envFor(healthyRoot),
    });
    expect(affected.exitCode).toBe(0);
    expect(JSON.parse(affected.out)).toEqual([]);
    expect(affected.err).not.toContain("unresolved");
  }, 90_000);
});

afterAll(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});
