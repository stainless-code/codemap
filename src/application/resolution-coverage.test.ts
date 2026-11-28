import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import healthyGolden from "../../fixtures/golden/resolution/healthy-imports.json";
import unresolvableGolden from "../../fixtures/golden/resolution/unresolvable-imports.json";
import { createCodemap } from "../api";
import { closeDb, openDb } from "../db";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";
import { executeAffectedTests } from "./affected-engine";
import { findImpact } from "./impact-engine";
import { composeTraceResult } from "./trace-engine";

installCodemapTestTeardown();

const FIXTURES = join(import.meta.dir, "../../fixtures/golden/resolution");

const temporaryDirs: string[] = [];
afterEach(() => {
  for (const dir of temporaryDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function copyFixture(name: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `codemap-${name}-`)));
  cpSync(join(FIXTURES, name), dir, { recursive: true });
  temporaryDirs.push(dir);
  return dir;
}

async function indexFixture(name: string) {
  const root = copyFixture(name);
  const cm = await createCodemap({ root });
  const result = await cm.index({ mode: "full", quiet: true });
  return { root, cm, result };
}

interface CoverageShape {
  total: number;
  resolved: number;
  external: number;
  unresolved: number;
  unresolved_ratio: number;
  top_unresolved: Array<{ specifier: string; count: number }>;
}

function readImpactWarning(target: string): string | undefined {
  const db = openDb();
  try {
    return (findImpact(db, { target }) as { warning?: string }).warning;
  } finally {
    closeDb(db, { readonly: true });
  }
}

describe("resolution coverage — index result", () => {
  test("unresolvable fixture matches the coverage golden", async () => {
    const { result } = await indexFixture("unresolvable-imports");
    expect(
      (result as unknown as { resolution_coverage?: CoverageShape })
        .resolution_coverage,
    ).toEqual(unresolvableGolden);
  });

  test("healthy fixture matches the coverage golden", async () => {
    const { result } = await indexFixture("healthy-imports");
    expect(
      (result as unknown as { resolution_coverage?: CoverageShape })
        .resolution_coverage,
    ).toEqual(healthyGolden);
  });
});

describe("resolution coverage — empty graph warnings", () => {
  test("unresolvable fixture warns on an empty impact walk", async () => {
    const { root } = await indexFixture("unresolvable-imports");
    const db = openDb();
    try {
      const impact = findImpact(db, { target: "isolatedFn" });
      expect(impact.matches).toEqual([]);
      expect(impact.warning).toContain("unresolved");
      expect(impact.warning).toContain("10 of 12");
      expect(impact.warning).toContain("83%");
      expect(impact.warning).toContain("./missing-a (2)");
    } finally {
      closeDb(db, { readonly: true });
    }

    const trace = composeTraceResult({
      root,
      from: "isolatedFn",
      to: "missingFn",
      path: [],
    });
    expect(trace.path).toEqual([]);
    expect(trace.warning).toContain("unresolved");

    const affected = executeAffectedTests({
      root,
      changedPaths: ["src/isolated.ts"],
    });
    expect(affected).toMatchObject({ ok: true, rows: [] });
    if (affected.ok) {
      expect(affected.warning).toContain("unresolved");
    }
  });

  test("healthy fixture attaches no warning to empty graph results", async () => {
    const { root } = await indexFixture("healthy-imports");
    expect(readImpactWarning("isolatedFn")).toBeUndefined();

    const trace = composeTraceResult({
      root,
      from: "isolatedFn",
      to: "missingFn",
      path: [],
    });
    expect(trace.path).toEqual([]);
    expect(trace.warning).toBeUndefined();

    const affected = executeAffectedTests({
      root,
      changedPaths: ["src/isolated.ts"],
    });
    expect(affected).toMatchObject({ ok: true, rows: [] });
    if (affected.ok) {
      expect(affected.warning).toBeUndefined();
    }
  });
});
