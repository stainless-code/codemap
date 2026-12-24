import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

installCodemapTestTeardown();

import { resolveCodemapConfig } from "../config";
import { createTables } from "../db";
import * as resolverModule from "../resolver";
import { configureResolver } from "../resolver";
import { initCodemap } from "../runtime";
import { openCodemapDatabase } from "../sqlite-db";
import { buildQueryPlan, createGonePathMatcher } from "./query-planner";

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

/** Stand-in for `oxc-resolver` that records every specifier the planner asks about. */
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
      expect(elapsed).toBeLessThan(2000);
    } finally {
      spy.mockRestore();
    }
  });

  it("scans a run of line-comment slashes in linear time", () => {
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
    write("src/lib/local.ts", 'import ".";\nexport const local = 1;\n');
    write("src/lib/index.ts", "export const lib = 1;\n");
    rmSync(join(root, "src/lib/index.ts"));
    configureResolver(root, null);
    const plan = planFileAnchor("src/lib/index.ts");
    expect(plan.mode).toBe("scoped");
    expect(plan.files).toContain("src/lib/local.ts");
  });
});

describe("query-planner — full reasons", () => {
  it("reports full for a name no file need spell out (`default`)", () => {
    const plan = buildQueryPlan({
      anchor: "symbol",
      params: { name: "default" },
      mentionsOnly: true,
      root,
      databasePath: join(root, "state", "index.db"),
    });
    expect(plan.mode).toBe("full");
    expect(plan.fullReason).toBe("name-not-searchable");
  });

  it("reports full when a mentioned name is too common to scope", () => {
    const includedFiles = Array.from({ length: 800 }, (_, i) =>
      i === 0 ? "src/lib/permissions.ts" : `src/lib/fake-${i}.ts`,
    );
    const plan = buildQueryPlan({
      anchor: "symbol",
      params: { name: "usePermissions" },
      mentionsOnly: true,
      includedFiles,
      root,
      databasePath: join(root, "state", "index.db"),
    });
    expect(plan.mode).toBe("full");
    expect(plan.fullReason).toBe("name-too-common");
  });

  it("reports full when every file anchor was rejected", () => {
    const plan = planFileAnchor("src/lib/gone.ts");
    expect(plan.mode).toBe("full");
    expect(plan.fullReason).toBe("anchors-rejected");
    expect(plan.files).toEqual([]);
  });

  it("reports full when a deleted anchor's importer uses an unmappable specifier", () => {
    write(
      "src/lib/uses-deleted.ts",
      'import { x } from "totally-unmapped-pkg";\nimport "./gone";\nexport const usesDeleted = x;\n',
    );
    configureResolver(root, null);
    const plan = planFileAnchor("src/lib/gone.ts");
    expect(plan.mode).toBe("full");
    expect(plan.fullReason).toBe("unresolved-imports");
  });

  it("re-admits a deleted anchor the index still holds rows for", () => {
    const databasePath = join(root, "state", "index.db");
    mkdirSync(join(root, "state"), { recursive: true });
    const db = openCodemapDatabase(databasePath);
    try {
      createTables(db);
      db.run(
        "INSERT INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at) VALUES (?, 'h', 1, 1, 'ts', 1, 1)",
        ["src/lib/gone.ts"],
      );
      db.run("INSERT INTO dependencies (from_path, to_path) VALUES (?, ?)", [
        "src/lib/gone.ts",
        "src/lib/helpers.ts",
      ]);
    } finally {
      db.close();
    }
    const plan = buildQueryPlan({
      anchor: "file",
      params: { file_path: "src/lib/gone.ts" },
      root,
      databasePath,
      autoIndex: false,
    });
    expect(plan.mode).toBe("scoped");
    expect(plan.files).toContain("src/lib/gone.ts");
  });

  it("does not fold a non-ASCII prefix letter the way SQLite LIKE does not", () => {
    write("src/lib/école.ts", "export const ecole = 1;\n");
    const plan = buildQueryPlan({
      anchor: "file",
      params: { file_prefix: "src/lib/Éc" },
      plan: { scope: "neighbours", prefixParams: ["file_prefix"] },
      root,
      databasePath: join(root, "state", "index.db"),
    });
    expect(plan.files).not.toContain("src/lib/école.ts");
    expect(plan.notes).toContainEqual({
      kind: "prefix-empty",
      value: "src/lib/Éc",
    });
  });

  it("records unmappable specifiers as `specifier (importer)`, source files only", () => {
    const matcher = createGonePathMatcher(root, new Set(["src/lib/gone.ts"]));
    expect(
      matcher.matchingAnchor("src/lib/uses.ts", "totally-unmapped-pkg"),
    ).toBeNull();
    expect(matcher.unmappable).toEqual([
      "totally-unmapped-pkg (src/lib/uses.ts)",
    ]);
    expect(
      matcher.matchingAnchor("data.json", "other-unmapped-pkg"),
    ).toBeNull();
    expect(matcher.unmappable).toEqual([
      "totally-unmapped-pkg (src/lib/uses.ts)",
    ]);
  });
});

describe("query-planner — deleted directory imports", () => {
  it("follows a `#/*` tsconfig alias to a deleted file", () => {
    write(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          baseUrl: ".",
          paths: { "#/*": ["src/*"] },
        },
      }),
    );
    const matcher = createGonePathMatcher(root, new Set(["src/lib/gone.ts"]));
    expect(matcher.matchingAnchor("src/app/uses.ts", "#/lib/gone")).toBe(
      "src/lib/gone.ts",
    );
  });

  it("ignores a `..` specifier that would escape the project root", () => {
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
