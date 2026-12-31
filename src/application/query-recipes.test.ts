import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

installCodemapTestTeardown();

import { resolveCodemapConfig } from "../config";
import {
  closeDb,
  createTables,
  FILE_MENTIONS_DDL,
  MODULE_OBJECT_USES_DDL,
  HITS_DDL,
  openDb,
} from "../db";
import { getDatabasePath, initCodemap } from "../runtime";
import {
  _resetRecipesCacheForTests,
  buildRecipeScope,
  getQueryRecipeActions,
  getQueryRecipeCatalogEntry,
  getQueryRecipeIdentity,
  getQueryRecipeSql,
  isMentionsOnlyRecipe,
  listQueryRecipeCatalog,
  listQueryRecipeIds,
  resolveProjectRecipesDir,
  unknownQueryRecipeMessage,
} from "./query-recipes";
import { resolveStateDir } from "./state-dir";

let projectRoot: string;

beforeEach(() => {
  projectRoot = mkdtempSync(join(tmpdir(), "query-recipes-"));
  initCodemap(resolveCodemapConfig(projectRoot, undefined));
  _resetRecipesCacheForTests();
});

afterEach(() => {
  rmSync(projectRoot, { recursive: true, force: true });
  _resetRecipesCacheForTests();
});

describe("a renamed recipe", () => {
  it.each([
    ["churn-complexity-hotspots", "churn-complexity"],
    ["clone-hotspots", "files-by-duplicated-tokens"],
    ["find-leftover-console", "find-console-calls"],
    ["high-cognitive-complexity", "functions-by-cognitive-complexity"],
    ["high-crap-score", "symbols-by-crap-score"],
    ["stale-imports", "unused-imports"],
    ["untested-and-dead", "exported-functions-without-callers"],
    ["worst-covered-exports", "exports-by-coverage"],
  ])("%s is no alias: the error names %s", (old, renamed) => {
    expect(getQueryRecipeSql(old)).toBeUndefined();
    expect(getQueryRecipeSql(renamed)).toBeDefined();
    expect(unknownQueryRecipeMessage(old)).toBe(
      `codemap: "${old}" is now called "${renamed}".`,
    );
  });
});

const EVERY_COLUMN = undefined;
const declaredIdentity = (id: string): readonly string[] | undefined => {
  const identity = getQueryRecipeIdentity(id);
  return identity && "except" in identity ? undefined : identity;
};

const ROW_IDENTITIES = {
  "call-path": "file_path caller_name callee_name via",
  "churn-complexity": "file_path parent_name symbol_name",
  "circular-imports": "file_path",
  clones: "file_path token_length",
  "copies-of-file": "copy_file",
  "deprecated-symbols": "file_path name kind used_in",
  duplicates: "file_path name kind",
  "env-var-audit": "env_var",
  "exported-functions-without-callers": "file_path name",
  "exports-by-coverage": "file_path name",
  "fan-in": "to_path",
  "fan-out": "from_path",
  "files-by-coverage": "file_path",
  "files-by-duplicated-tokens": "file_path",
  "files-by-untested-churn": "file_path",
  "files-largest": "file_path",
  "find-await-in-loop": "file_path function awaited_expression",
  "find-barrel-files": "file_path",
  "find-by-param-type": "file_path owner_kind owner_name name",
  "find-call-sites": "file_path caller_name caller_scope callee_name",
  "find-console-calls": EVERY_COLUMN,
  "find-decorator-usage": "file_path target_kind target_name name",
  "find-dynamic-imports": "file_path source_kind source_text",
  "find-export-sites": "file_path name kind",
  "find-import-sites": "file_path source imported_name local_name",
  "find-jsx-usages": "file_path component_name",
  "find-references": EVERY_COLUMN,
  "find-skipped-tests": "file_path kind name status",
  "find-swallowed-errors":
    "file_path catch_param catch_is_empty catch_logs_only",
  "find-symbol-references": "file_path kind is_write scope_kind scope_owner",
  "find-text": "file_path text",
  "functions-by-cognitive-complexity": "file_path parent_name name",
  "importers-of-file": "file_path kind",
  "index-summary": EVERY_COLUMN,
  "large-functions": "file_path parent_name name",
  "migrate-deprecated": "file_path before_pattern after_pattern location_kind",
  "migrate-import-source": EVERY_COLUMN,
  "migrate-jsx-prop": EVERY_COLUMN,
  "package-mismatches": "file_path package finding",
  "package-usage": "package name",
  "public-api": "name kind",
  "rename-preview": "file_path before_pattern after_pattern location_kind",
  "rule-violations": "file_path kind rule_name matched_value matched_via",
  "symbols-by-crap-score": "file_path parent_name name",
  "tests-by-file": "file_path framework",
  "type-ancestors": "ancestor_file_path ancestor_name relation",
  "type-descendants": "descendant_file_path descendant_name relation",
  "unimported-exports": "file_path name kind re_export_source",
  "unread-enum-members": "file_path name",
  "unreached-files": "file_path",
  "unused-imports": "file_path source unused_names",
  "visibility-tags": "file_path name kind visibility",
};

describe("bundled recipes", () => {
  it("each say which columns name the row, or that all of them do", () => {
    expect(
      Object.fromEntries(
        listQueryRecipeIds().map((id) => [id, declaredIdentity(id)?.join(" ")]),
      ),
    ).toStrictEqual(ROW_IDENTITIES);
  });

  it("have every column that names the row in their result", () => {
    const db = openDb();
    try {
      createTables(db);
    } finally {
      closeDb(db);
    }
    const index = new Database(getDatabasePath(), { readonly: true });
    index.run(HITS_DDL);
    index.run(FILE_MENTIONS_DDL);
    index.run(MODULE_OBJECT_USES_DDL);
    try {
      const missing = listQueryRecipeIds().flatMap((id) => {
        const { columnNames } = index.query(getQueryRecipeSql(id) ?? "");
        return (declaredIdentity(id) ?? [])
          .filter((column) => !columnNames.includes(column))
          .map((column) => `${id}: ${column}`);
      });
      expect(missing).toEqual([]);
    } finally {
      index.close();
    }
  });
});

describe("resolveProjectRecipesDir", () => {
  it("returns undefined when .codemap/recipes/ is absent", () => {
    expect(resolveProjectRecipesDir(projectRoot)).toBeUndefined();
  });

  it("returns the directory path when present", () => {
    const recipesDir = join(projectRoot, ".codemap", "recipes");
    mkdirSync(recipesDir, { recursive: true });
    expect(resolveProjectRecipesDir(projectRoot)).toBe(recipesDir);
  });

  it("returns undefined when .codemap/recipes is a file (not directory)", () => {
    mkdirSync(join(projectRoot, ".codemap"), { recursive: true });
    writeFileSync(join(projectRoot, ".codemap", "recipes"), "not a dir");
    expect(resolveProjectRecipesDir(projectRoot)).toBeUndefined();
  });

  it("honors a custom --state-dir for recipes discovery", () => {
    const recipesDir = join(projectRoot, ".cm", "recipes");
    mkdirSync(recipesDir, { recursive: true });
    expect(resolveProjectRecipesDir(projectRoot)).toBeUndefined();
    expect(resolveProjectRecipesDir(projectRoot, ".cm")).toBe(recipesDir);
  });
});

describe("query-recipes shim — project recipes via runtime root", () => {
  it("bundled-only when no .codemap/recipes/ exists", () => {
    const ids = listQueryRecipeIds();
    expect(ids).toContain("fan-out");
    expect(ids).toContain("deprecated-symbols");
    expect(ids.length).toBeGreaterThan(0);
  });

  it("loads project-local recipes from .codemap/recipes/<id>.sql", () => {
    const recipesDir = join(projectRoot, ".codemap", "recipes");
    mkdirSync(recipesDir, { recursive: true });
    writeFileSync(
      join(recipesDir, "internal-flaky-tests.sql"),
      "SELECT path FROM files WHERE 1=0\n",
    );
    _resetRecipesCacheForTests();

    expect(listQueryRecipeIds()).toContain("internal-flaky-tests");
    expect(getQueryRecipeSql("internal-flaky-tests")).toContain("WHERE 1=0");
  });

  it("loads project recipes from a custom state-dir via initCodemap", () => {
    const stateRoot = resolveStateDir({ root: projectRoot, cliFlag: ".cm" });
    const recipesDir = join(stateRoot, "recipes");
    mkdirSync(recipesDir, { recursive: true });
    writeFileSync(
      join(recipesDir, "custom-state-recipe.sql"),
      "SELECT 'cm' AS marker\n",
    );
    initCodemap(
      resolveCodemapConfig(projectRoot, undefined, { stateDir: stateRoot }),
    );
    _resetRecipesCacheForTests();

    expect(listQueryRecipeIds()).toContain("custom-state-recipe");
    expect(getQueryRecipeSql("custom-state-recipe")).toContain("'cm'");
  });

  it("doesn't fall back to .codemap/recipes when a custom state-dir has no recipes", () => {
    const defaultDir = join(projectRoot, ".codemap", "recipes");
    mkdirSync(defaultDir, { recursive: true });
    writeFileSync(join(defaultDir, "other-state-recipe.sql"), "SELECT 1\n");
    const stateRoot = resolveStateDir({ root: projectRoot, cliFlag: ".cm" });
    initCodemap(
      resolveCodemapConfig(projectRoot, undefined, { stateDir: stateRoot }),
    );
    _resetRecipesCacheForTests();

    expect(listQueryRecipeIds()).not.toContain("other-state-recipe");
  });

  it("picks up a recipes folder that appears while the process runs", () => {
    expect(listQueryRecipeIds()).not.toContain("late-recipe");
    const recipesDir = join(projectRoot, ".codemap", "recipes");
    mkdirSync(recipesDir, { recursive: true });
    writeFileSync(join(recipesDir, "late-recipe.sql"), "SELECT 1\n");
    expect(listQueryRecipeIds()).toContain("late-recipe");
  });

  it("project recipe shadows bundled — getQueryRecipeSql returns project version", () => {
    const recipesDir = join(projectRoot, ".codemap", "recipes");
    mkdirSync(recipesDir, { recursive: true });
    writeFileSync(
      join(recipesDir, "fan-out.sql"),
      "SELECT 'project override' AS marker\n",
    );
    _resetRecipesCacheForTests();

    const sql = getQueryRecipeSql("fan-out");
    expect(sql).toContain("project override");
    expect(getQueryRecipeActions("fan-out")).toBeUndefined();
  });

  it("listQueryRecipeCatalog includes project recipes alongside bundled", () => {
    const recipesDir = join(projectRoot, ".codemap", "recipes");
    mkdirSync(recipesDir, { recursive: true });
    writeFileSync(join(recipesDir, "owner-fanout.sql"), "SELECT 1 AS x\n");
    _resetRecipesCacheForTests();

    const catalog = listQueryRecipeCatalog();
    const ids = catalog.map((c) => c.id);
    expect(ids).toContain("owner-fanout");
    expect(ids).toContain("fan-out");
  });
});

describe("query-recipes shim — catalog source / shadows / body fields (Tracer 4)", () => {
  it("bundled entries carry source: 'bundled' and no shadows flag", () => {
    const fanOut = listQueryRecipeCatalog().find((c) => c.id === "fan-out");
    expect(fanOut?.source).toBe("bundled");
    expect(fanOut?.shadows).toBeUndefined();
  });

  it("bundled entries carry body when sibling .md exists", () => {
    const fanOut = listQueryRecipeCatalog().find((c) => c.id === "fan-out");
    expect(fanOut?.body).toBeDefined();
    expect(fanOut?.body).toContain(
      "Files by how many files they import, highest first",
    );
  });

  it("project entries carry source: 'project' (no bundled clash → no shadows)", () => {
    const recipesDir = join(projectRoot, ".codemap", "recipes");
    mkdirSync(recipesDir, { recursive: true });
    writeFileSync(join(recipesDir, "internal-fizz.sql"), "SELECT 1\n");
    _resetRecipesCacheForTests();

    const fizz = listQueryRecipeCatalog().find((c) => c.id === "internal-fizz");
    expect(fizz?.source).toBe("project");
    expect(fizz?.shadows).toBeUndefined();
  });

  it("project recipe shadowing bundled carries shadows: true", () => {
    const recipesDir = join(projectRoot, ".codemap", "recipes");
    mkdirSync(recipesDir, { recursive: true });
    writeFileSync(
      join(recipesDir, "fan-out.sql"),
      "SELECT 'project override' AS marker\n",
    );
    _resetRecipesCacheForTests();

    const fanOut = listQueryRecipeCatalog().find((c) => c.id === "fan-out");
    expect(fanOut?.source).toBe("project");
    expect(fanOut?.shadows).toBe(true);
  });
});

describe("getQueryRecipeCatalogEntry (single-id lookup)", () => {
  it("returns the same entry shape as listQueryRecipeCatalog for known id", () => {
    const fromList = listQueryRecipeCatalog().find((c) => c.id === "fan-out");
    const fromGet = getQueryRecipeCatalogEntry("fan-out");
    expect(fromGet).toEqual(fromList);
  });

  it("returns undefined for unknown id", () => {
    expect(getQueryRecipeCatalogEntry("no-such-recipe")).toBeUndefined();
  });
});

describe("query-recipes shim — params metadata", () => {
  it("bundled parametrised recipe carries params in the catalog", () => {
    const entry = getQueryRecipeCatalogEntry("find-import-sites");
    expect(
      entry?.params?.map(({ name, type, required }) => ({
        name,
        type,
        required,
      })),
    ).toEqual([
      { name: "imported_name", type: "string", required: true },
      { name: "module", type: "string", required: false },
    ]);
    expect(entry?.params?.[0]?.description).toContain("module exports");
  });
});

describe("buildRecipeScope", () => {
  it("leaves unknown recipes and invalid params for the run to report", () => {
    expect(buildRecipeScope("no-such-recipe", undefined)).toBeUndefined();
    expect(buildRecipeScope("find-references", undefined)).toBeUndefined();
    expect(buildRecipeScope("find-references", { name: "x" })).toBeDefined();
  });
});

describe("isMentionsOnlyRecipe", () => {
  it("holds only for recipes whose rows no other file can change", () => {
    const READS_OTHER_FILES =
      /\b(?:bindings|dependencies|type_heritage|resolved_path|re_export_chains|RECURSIVE)\b/i;
    const mentionsOnly = listQueryRecipeCatalog().filter((entry) =>
      isMentionsOnlyRecipe(entry, undefined),
    );
    expect(mentionsOnly.map((entry) => entry.id)).toContain("find-references");

    const exceptions = mentionsOnly.filter((entry) =>
      READS_OTHER_FILES.test(entry.sql),
    );
    expect(exceptions.map((entry) => entry.id)).toEqual(["find-import-sites"]);
    expect(isMentionsOnlyRecipe(exceptions[0]!, { module: "./a" })).toBe(false);
  });
});
