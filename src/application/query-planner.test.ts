import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

installCodemapTestTeardown();

import { resolveCodemapConfig } from "../config";
import * as resolverModule from "../resolver";
import { configureResolver } from "../resolver";
import { initCodemap } from "../runtime";
import { buildQueryPlan } from "./query-planner";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "codemap-query-planner-"));
  write("package.json", "{}\n");
  write(
    "src/lib/permissions.ts",
    [
      'import { helper } from "./helpers";',
      "export function usePermissions(): string {",
      "  return helper();",
      "}",
      "",
    ].join("\n"),
  );
  write(
    "src/lib/helpers.ts",
    'export function helper(): string {\n  return "ok";\n}\n',
  );
  initCodemap(resolveCodemapConfig(root, undefined));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function write(relPath: string, text: string): void {
  const path = join(root, relPath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, "utf8");
}

/**
 * Stand-in for `oxc-resolver` that records every specifier the planner asks
 * about. Nothing is resolved unless `resolve` says so, so a test can assert
 * which specifiers the prefilter let through.
 */
function stubResolver(
  seen: string[],
  resolve: (specifier: string) => string | null = () => null,
) {
  return spyOn(resolverModule, "getRuntimeModuleResolver").mockReturnValue({
    resolveModuleSpecifier: (_importer: string, specifier: string) => {
      seen.push(specifier);
      return resolve(specifier);
    },
    conditionsFor: () => [],
    createLocalModuleResolver: () => {
      throw new Error("the planner only resolves specifiers");
    },
    refreshModuleResolution: () => {},
    syncResolverInputs: () => {},
  } as never);
}

function planFileAnchor(filePath: string) {
  return buildQueryPlan({
    anchor: "file",
    params: { file_path: filePath },
    root,
    databasePath: join(root, "state", "index.db"),
  });
}

describe("query-planner — importer prefilter", () => {
  it("does not resolve a relative specifier that cannot name the target", () => {
    write(
      "src/lib/other.ts",
      [
        'import { usePermissions } from "./permissions";',
        "export const other = usePermissions;",
        "",
      ].join("\n"),
    );
    // Extensionless, and unrelated to the anchor: `./docs` used to pass the
    // prefilter on its shape alone, so every relative import in the include set
    // reached the resolver. `./schema.graphql` is the dotted case, which must
    // cost no `statSync` either.
    write(
      "src/lib/nosy.ts",
      [
        'import { doc } from "./docs";',
        'import { schema } from "./schema.graphql";',
        "export const nosy = [doc, schema];",
        "",
      ].join("\n"),
    );
    const seen: string[] = [];
    const spy = stubResolver(seen, (specifier) =>
      specifier === "./permissions" ? "src/lib/permissions.ts" : null,
    );
    try {
      const plan = planFileAnchor("src/lib/permissions.ts");
      expect(plan.mode).toBe("scoped");
      expect(plan.files).toContain("src/lib/other.ts");
      expect(plan.files).not.toContain("src/lib/nosy.ts");
      // The hinted sibling import is resolved; the two unrelated ones never
      // reach the resolver.
      expect(seen).toContain("./permissions");
      expect(seen).not.toContain("./docs");
      expect(seen).not.toContain("./schema.graphql");
    } finally {
      spy.mockRestore();
    }
  });
});

describe("query-planner — specifier scan", () => {
  it("scans a long run of comments in linear time", () => {
    // A lazy comment branch under a star could partition 40 `/*a*/` runs an
    // exponential number of ways before giving up on the non-string.
    write(
      "src/lib/bomb.ts",
      `const value = require${"/*a*/".repeat(40)} foo();\nexport const bomb = value;\n`,
    );
    const spy = stubResolver([]);
    try {
      const start = performance.now();
      const plan = buildQueryPlan({
        anchor: "symbol",
        params: { name: "usePermissions" },
        root,
        databasePath: join(root, "state", "index.db"),
      });
      const elapsed = performance.now() - start;
      expect(plan.mode).toBe("scoped");
      // Exponential backtracking on 40 comments never finishes; a loose bound
      // keeps the test immune to a loaded runner.
      expect(elapsed).toBeLessThan(2000);
    } finally {
      spy.mockRestore();
    }
  });

  it("scans a run of line-comment slashes in linear time", () => {
    // `//[^\r\n]*` could split a slash run into many line comments when the
    // string check fails, so 40 `//` pairs would backtrack exponentially.
    write(
      "src/lib/slashes.ts",
      `const value = require ${"//".repeat(40)}\n.resolve("x");\nexport const slashes = value;\n`,
    );
    const spy = stubResolver([]);
    try {
      const start = performance.now();
      const plan = buildQueryPlan({
        anchor: "symbol",
        params: { name: "usePermissions" },
        root,
        databasePath: join(root, "state", "index.db"),
      });
      expect(plan.mode).toBe("scoped");
      expect(performance.now() - start).toBeLessThan(2000);
    } finally {
      spy.mockRestore();
    }
  });

  it("scans a long whitespace run in linear time", () => {
    // `\s+` under a star could split 60 spaces 2^59 ways before failing.
    write(
      "src/lib/spaces.ts",
      `const value = require${" ".repeat(60)}foo();\nexport const spaces = value;\n`,
    );
    const spy = stubResolver([]);
    try {
      const start = performance.now();
      const plan = buildQueryPlan({
        anchor: "symbol",
        params: { name: "usePermissions" },
        root,
        databasePath: join(root, "state", "index.db"),
      });
      expect(plan.mode).toBe("scoped");
      expect(performance.now() - start).toBeLessThan(2000);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("query-planner — file anchor importers without an index", () => {
  it("walks the reverse closure on disk, through barrel files", () => {
    write(
      "src/lib/base.ts",
      'export function base(): string {\n  return "b";\n}\n',
    );
    // A barrel re-exports the anchor: it imports the target, so it is one hop
    // away and the next hop has to resolve the barrel's own specifier.
    write(
      "src/lib/index.ts",
      'export { base } from "./base";\nexport const lib = 1;\n',
    );
    write(
      "src/app/uses.ts",
      'import { base } from "../lib";\nexport const uses = base;\n',
    );
    write(
      "src/app/uses.test.ts",
      'import { uses } from "./uses";\nexpect(uses).toBeDefined();\n',
    );
    configureResolver(root, null);
    const plan = buildQueryPlan({
      anchor: "file",
      params: { changed_files: "src/lib/base.ts", max_depth: 50 },
      plan: { scope: "importers", depthParam: "max_depth", prefixParams: [] },
      root,
      databasePath: join(root, "state", "index.db"),
    });
    expect(plan.mode).toBe("scoped");
    expect(plan.files).toEqual([
      "src/app/uses.test.ts",
      "src/app/uses.ts",
      "src/lib/base.ts",
      "src/lib/index.ts",
    ]);
  });
});

describe("query-planner — deleted directory imports", () => {
  it('follows `import "."` to a deleted directory\'s index file', () => {
    // `local.ts` imports its own directory, which resolved to `index.ts`
    // before that file was deleted. The resolver reads the filesystem, so it
    // cannot confirm the importer; the specifier is compared with the gone
    // path instead.
    write("src/lib/local.ts", 'import ".";\nexport const local = 1;\n');
    write("src/lib/index.ts", "export const lib = 1;\n");
    rmSync(join(root, "src/lib/index.ts"));
    configureResolver(root, null);
    const plan = planFileAnchor("src/lib/index.ts");
    expect(plan.mode).toBe("scoped");
    expect(plan.files).toContain("src/lib/local.ts");
  });

  it("ignores a `..` specifier that would escape the project root", () => {
    // `local.ts` sits at the root, so `..` normalizes above it. The gone-path
    // comparison must keep rejecting that, or any deleted anchor would match.
    write("local.ts", 'import "..";\nexport const local = 1;\n');
    write("src/lib/uses.ts", 'import "./index";\nexport const uses = 1;\n');
    write("src/lib/index.ts", "export const lib = 1;\n");
    rmSync(join(root, "src/lib/index.ts"));
    configureResolver(root, null);
    const plan = planFileAnchor("src/lib/index.ts");
    expect(plan.mode).toBe("scoped");
    expect(plan.files).toContain("src/lib/uses.ts");
    expect(plan.files).not.toContain("local.ts");
  });
});
