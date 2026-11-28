import { afterEach, describe, expect, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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
    expect(result.resolution_coverage).toEqual(unresolvableGolden);
  });

  test("healthy fixture matches the coverage golden", async () => {
    const { result } = await indexFixture("healthy-imports");
    expect(result.resolution_coverage).toEqual(healthyGolden);
  });

  test("excluded local files and node_modules targets are not counted as resolved", async () => {
    const root = realpathSync(
      mkdtempSync(join(tmpdir(), "codemap-excluded-imports-")),
    );
    temporaryDirs.push(root);
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, "vendor"), { recursive: true });
    mkdirSync(join(root, "node_modules/pkg"), { recursive: true });
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ name: "excluded-imports-fixture" }),
    );
    const vendors = ["a", "b", "c", "d", "e", "f"];
    for (const name of vendors) {
      writeFileSync(
        join(root, `vendor/${name}.ts`),
        `export const ${name} = 1;\n`,
      );
    }
    writeFileSync(
      join(root, "src/entry.ts"),
      [
        ...vendors.map((name) => `import "../vendor/${name}";`),
        `import "pkg";`,
        `import "./isolated";`,
        "export const entry = 1;",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(root, "src/isolated.ts"),
      "export function isolatedFn(): number {\n  return 1;\n}\n",
    );
    writeFileSync(
      join(root, "node_modules/pkg/package.json"),
      JSON.stringify({ name: "pkg", main: "index.js" }),
    );
    writeFileSync(
      join(root, "node_modules/pkg/index.js"),
      "module.exports = 1;\n",
    );

    const cm = await createCodemap({ root });
    const result = await cm.index({ mode: "full", quiet: true });
    const coverage = result.resolution_coverage;
    // 6 vendor imports (excluded dir), 1 installed package, 1 indexed sibling.
    expect(coverage).toMatchObject({
      total: 8,
      resolved: 1,
      external: 1,
      not_indexed: 6,
      unresolved: 0,
      unresolved_ratio: 0.857,
      top_unresolved: [],
    });
    expect(coverage.top_not_indexed.map((row) => row.specifier)).toEqual([
      "../vendor/a",
      "../vendor/b",
      "../vendor/c",
      "../vendor/d",
      "../vendor/e",
    ]);
    const edges = cm.query(
      "SELECT from_path, to_path FROM dependencies ORDER BY to_path",
    ) as { from_path: string; to_path: string }[];
    expect(edges).toEqual([
      { from_path: "src/entry.ts", to_path: "src/isolated.ts" },
    ]);
    expect(readImpactWarning("isolatedFn")).toContain("6 of 7");
  });
});

describe("resolution coverage — empty graph warnings", () => {
  test("failed inherited tsconfig aliases warn on an empty impact walk", async () => {
    const root = copyFixture("unresolvable-imports");
    writeFileSync(
      join(root, "tsconfig.base.json"),
      '{ /* Local aliases */ "compilerOptions": { "paths": { "@app/*": ["./src/*"], }, }, }',
    );
    writeFileSync(join(root, "tsconfig.json"), '{"extends":"./tsconfig.base"}');
    // A same-named directory must not shadow tsconfig.base.json.
    mkdirSync(join(root, "tsconfig.base"));
    rmSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, "src"));
    writeFileSync(
      join(root, "src/entry.ts"),
      ["a", "b", "c", "d", "e"]
        .map((name) => `import "@app/${name}";\n`)
        .join(""),
    );
    writeFileSync(
      join(root, "src/isolated.ts"),
      "export function isolatedFn() {}",
    );

    const cm = await createCodemap({ root });
    const result = await cm.index({ mode: "full", quiet: true });
    expect(result.resolution_coverage).toMatchObject({
      total: 5,
      resolved: 0,
      external: 0,
      unresolved: 5,
      unresolved_ratio: 1,
    });

    const db = openDb();
    try {
      const impact = findImpact(db, { target: "isolatedFn" });
      expect(impact.matches).toEqual([]);
      expect(impact.warning).toContain("5 of 5");
    } finally {
      closeDb(db, { readonly: true });
    }
  });

  test("later base paths replace earlier ones even with a cyclic base", async () => {
    const root = copyFixture("unresolvable-imports");
    const shared = join(root, "node_modules/shared-config");
    mkdirSync(shared, { recursive: true });
    writeFileSync(join(shared, "package.json"), '{"tsconfig":"base.json"}');
    writeFileSync(
      join(shared, "base.json"),
      '{"compilerOptions":{"paths":{"@shared/*":["./src/*"]}}}',
    );
    writeFileSync(
      join(root, "tsconfig.earlier.json"),
      '{"compilerOptions":{"paths":{"@earlier/*":["./src/*"]}}}',
    );
    writeFileSync(
      join(root, "tsconfig.cycle.json"),
      '{"extends":"./tsconfig.json"}',
    );
    writeFileSync(
      join(root, "tsconfig.json"),
      '{"extends":["./tsconfig.earlier.json","shared-config","./tsconfig.cycle.json"]}',
    );
    rmSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, "src"));
    writeFileSync(
      join(root, "src/entry.ts"),
      'import "@earlier/missing";\nimport "@shared/missing";\n',
    );

    const cm = await createCodemap({ root });
    const result = await cm.index({ mode: "full", quiet: true });
    expect(result.resolution_coverage).toMatchObject({
      external: 1,
      unresolved: 1,
      top_unresolved: [{ specifier: "@shared/missing", count: 1 }],
    });
  });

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
