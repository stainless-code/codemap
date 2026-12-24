import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveCodemapConfig } from "../config";
import {
  closeDb,
  createTables,
  insertDependencies,
  insertFile,
  insertSymbols,
  openDb,
  setMeta,
} from "../db";
import type { DependencyRow, SymbolRow } from "../db";
import { OUTCOME_ALIASES } from "../outcome-aliases";
import { initCodemap } from "../runtime";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";
import {
  buildCliEntryHints,
  buildContextEnvelope,
  buildMcpInstructionsCodebaseMapAppendix,
  capRecipeSqlLimit,
  classifyIntent,
  composeStartHere,
  computeMapId,
  defaultStartHereClassification,
  formatCodebaseMapMcpAppendix,
  normalizeContextIntent,
  resolveContextBudget,
  SESSION_START_MCP_TOOLS,
} from "./context-engine";
import * as indexEngine from "./index-engine";
import { MCP_TOOL_NAMES } from "./mcp-tool-allowlist";

installCodemapTestTeardown();

let benchDir: string;

beforeEach(() => {
  benchDir = mkdtempSync(join(tmpdir(), "context-engine-"));
  mkdirSync(join(benchDir, ".codemap"), { recursive: true });
  mkdirSync(join(benchDir, "src"), { recursive: true });
  writeFileSync(
    join(benchDir, "src", "hub.ts"),
    "export function hubFn(x: number): string {\n  return String(x);\n}\nexport class HubClass {}\n",
  );
  initCodemap(resolveCodemapConfig(benchDir, undefined));
});

afterEach(() => {
  rmSync(benchDir, { recursive: true, force: true });
});

function withSeededDb<T>(fn: (db: ReturnType<typeof openDb>) => T): T {
  const db = openDb();
  try {
    createTables(db);
    seedContextFixture(db);
    return fn(db);
  } finally {
    closeDb(db);
  }
}

function seedContextFixture(db: ReturnType<typeof openDb>): void {
  insertFile(db, {
    path: "src/hub.ts",
    content_hash: "h1",
    size: 100,
    line_count: 20,
    language: "typescript",
    last_modified: 1,
    indexed_at: 1,
  });
  insertFile(db, {
    path: "src/leaf.ts",
    content_hash: "h2",
    size: 50,
    line_count: 10,
    language: "typescript",
    last_modified: 1,
    indexed_at: 1,
  });
  insertFile(db, {
    path: "src/other.ts",
    content_hash: "h3",
    size: 50,
    line_count: 10,
    language: "typescript",
    last_modified: 1,
    indexed_at: 1,
  });

  const hubSymbols: SymbolRow[] = [
    {
      file_path: "src/hub.ts",
      name: "hubFn",
      kind: "function",
      line_start: 1,
      line_end: 5,
      signature: "export function hubFn(x: number): string",
      is_exported: 1,
      is_default_export: 0,
      members: null,
      doc_comment: null,
      value: null,
      parent_name: null,
      visibility: null,
      complexity: null,
      name_column_start: 0,
      name_column_end: 0,
      scope_local_id: 0,
      body_line_count: null,
      param_count: null,
      nesting_depth: null,
      return_type: null,
      is_async: 0,
      is_generator: 0,
    },
    {
      file_path: "src/hub.ts",
      name: "HubClass",
      kind: "class",
      line_start: 7,
      line_end: 12,
      signature: "export class HubClass",
      is_exported: 1,
      is_default_export: 0,
      members: null,
      doc_comment: null,
      value: null,
      parent_name: null,
      visibility: null,
      complexity: null,
      name_column_start: 0,
      name_column_end: 0,
      scope_local_id: 0,
      body_line_count: null,
      param_count: null,
      nesting_depth: null,
      return_type: null,
      is_async: 0,
      is_generator: 0,
    },
  ];
  insertSymbols(db, hubSymbols);

  const deps: DependencyRow[] = [
    { from_path: "src/leaf.ts", to_path: "src/hub.ts" },
    { from_path: "src/other.ts", to_path: "src/hub.ts" },
    { from_path: "src/other.ts", to_path: "src/leaf.ts" },
  ];
  insertDependencies(db, deps);

  db.run(
    "INSERT INTO markers (file_path, line_number, kind, content) VALUES ('src/leaf.ts', 3, 'TODO', 'wire tests'), ('src/leaf.ts', 8, 'NOTE', 'later'), ('src/other.ts', 2, 'FIXME', 'crash here')",
  );
}

function composeOpts(): { fileCount: number; projectRoot: string } {
  return { fileCount: 3, projectRoot: benchDir };
}

describe("normalizeContextIntent", () => {
  it("returns null for empty or whitespace-only strings", () => {
    expect(normalizeContextIntent(null)).toBeNull();
    expect(normalizeContextIntent(undefined)).toBeNull();
    expect(normalizeContextIntent("")).toBeNull();
    expect(normalizeContextIntent("   ")).toBeNull();
  });

  it("trims non-empty intent strings", () => {
    expect(normalizeContextIntent("  refactor auth  ")).toBe("refactor auth");
  });
});

describe("resolveContextBudget", () => {
  it("uses full caps on small repos", () => {
    expect(resolveContextBudget(100).hub_limit).toBe(5);
    expect(resolveContextBudget(100).signatures_per_hub).toBe(3);
    expect(resolveContextBudget(100).marker_limit).toBe(20);
    expect(resolveContextBudget(500).hub_limit).toBe(5);
  });

  it("tightens caps on mid-size repos", () => {
    expect(resolveContextBudget(501).hub_limit).toBe(3);
    expect(resolveContextBudget(501).marker_limit).toBe(15);
    expect(resolveContextBudget(5000).hub_limit).toBe(3);
    expect(resolveContextBudget(5000).signatures_per_hub).toBe(2);
  });

  it("tightens caps on large repos", () => {
    expect(resolveContextBudget(6000).hub_limit).toBe(2);
    expect(resolveContextBudget(6000).signature_max_chars).toBe(60);
    expect(resolveContextBudget(6000).marker_limit).toBe(10);
  });
});

describe("capRecipeSqlLimit", () => {
  it("rewrites a trailing LIMIT clause", () => {
    const capped = capRecipeSqlLimit("SELECT 1 LIMIT 15", 5);
    expect(capped.sql).toBe("SELECT 1 LIMIT ?");
    expect(capped.params).toEqual([5]);
  });

  it("appends LIMIT when the recipe SQL has none", () => {
    const capped = capRecipeSqlLimit("SELECT 1", 3);
    expect(capped.sql).toBe("SELECT 1 LIMIT ?");
    expect(capped.params).toEqual([3]);
  });

  it("ignores trailing line comments before LIMIT", () => {
    const capped = capRecipeSqlLimit(
      "SELECT to_path FROM dependencies\nLIMIT 15 -- top hubs",
      2,
    );
    expect(capped.sql).toContain("LIMIT ?");
    expect(capped.params).toEqual([2]);
  });
});

describe("classifyIntent", () => {
  it("maps hotspot/churn intents to refactor-priority recipe cards", () => {
    const c = classifyIntent("which files churn often and are complex");
    expect(c.classified_as).toBe("refactor-priority");
    expect(c.matched_recipes[0]).toBe("churn-complexity-hotspots");
  });
});

describe("composeStartHere", () => {
  it("includes intent-ranked recipe cards and hub leaders with signatures", () => {
    withSeededDb((db) => {
      const start = composeStartHere(
        db,
        classifyIntent("refactor auth"),
        composeOpts(),
      );
      expect(start.classified_as).toBe("refactor");
      expect(start.recipes.map((r) => r.id)).toEqual([
        "churn-complexity-hotspots",
        "fan-in",
        "fan-out",
        "find-barrel-files",
      ]);
      expect(start.index_summary.files).toBe(3);
      expect(start.recipes[0]?.tool).toBe("query_recipe");
      expect(start.hub_leaders[0]).toMatchObject({
        file_path: "src/hub.ts",
        fan_in: 2,
      });
      expect(start.hub_leaders[0]?.signatures[0]).toMatchObject({
        name: "hubFn",
        kind: "function",
      });
    });
  });

  it("sets churn_hint when file_churn is empty", () => {
    withSeededDb((db) => {
      const start = composeStartHere(
        db,
        defaultStartHereClassification(),
        composeOpts(),
      );
      expect(start.index_summary.file_churn).toBe(0);
      expect(start.churn_hint).toContain("file_churn is empty");
      expect(start.churn_hint).toContain("ingest_churn");
      expect(start.churn_hint).toContain("churn-complexity-hotspots");
    });
  });

  it("uses explore defaults when no intent is supplied at envelope build time", () => {
    withSeededDb((db) => {
      const start = composeStartHere(
        db,
        defaultStartHereClassification(),
        composeOpts(),
      );
      expect(start.classified_as).toBe("default");
      expect(start.recipes.map((r) => r.id)).toContain("index-summary");
      expect(start.recipes.map((r) => r.id)).toContain("fan-in");
    });
  });

  it("adds one-line snippets when includeSnippets is true", () => {
    withSeededDb((db) => {
      const start = composeStartHere(db, defaultStartHereClassification(), {
        ...composeOpts(),
        includeSnippets: true,
      });
      const hubFn = start.hub_leaders[0]?.signatures.find(
        (s) => s.name === "hubFn",
      );
      expect(hubFn?.snippet).toContain("export function hubFn");
    });
  });

  it("marks stale and missing snippets on hub leaders", () => {
    withSeededDb((db) => {
      db.run(
        "UPDATE files SET content_hash = 'stale-hash' WHERE path = 'src/hub.ts'",
      );
      const staleStart = composeStartHere(
        db,
        defaultStartHereClassification(),
        { ...composeOpts(), includeSnippets: true },
      );
      const staleSig = staleStart.hub_leaders[0]?.signatures.find(
        (s) => s.name === "hubFn",
      );
      expect(staleSig?.snippet).toContain("export function hubFn");
      expect(staleSig?.stale).toBe(true);

      unlinkSync(join(benchDir, "src", "hub.ts"));
      const missingStart = composeStartHere(
        db,
        defaultStartHereClassification(),
        { ...composeOpts(), includeSnippets: true },
      );
      const missingSig = missingStart.hub_leaders[0]?.signatures.find(
        (s) => s.name === "hubFn",
      );
      expect(missingSig?.missing).toBe(true);
      expect(missingSig?.snippet).toBeUndefined();
    });
  });

  it("treats path-escape hub files as missing snippets", () => {
    withSeededDb((db) => {
      insertFile(db, {
        path: "../../../escape.ts",
        content_hash: "he",
        size: 10,
        line_count: 1,
        language: "typescript",
        last_modified: 1,
        indexed_at: 1,
      });
      insertSymbols(db, [
        {
          file_path: "../../../escape.ts",
          name: "escapeFn",
          kind: "function",
          line_start: 1,
          line_end: 1,
          signature: "export function escapeFn()",
          is_exported: 1,
          is_default_export: 0,
          members: null,
          doc_comment: null,
          value: null,
          parent_name: null,
          visibility: null,
          complexity: null,
          name_column_start: 0,
          name_column_end: 0,
          scope_local_id: 0,
          body_line_count: null,
          param_count: null,
          nesting_depth: null,
          return_type: null,
          is_async: 0,
          is_generator: 0,
        },
      ]);
      insertDependencies(db, [
        { from_path: "src/leaf.ts", to_path: "../../../escape.ts" },
      ]);

      const start = composeStartHere(db, defaultStartHereClassification(), {
        ...composeOpts(),
        includeSnippets: true,
      });
      const escapeHub = start.hub_leaders.find((h) =>
        h.file_path.includes("escape.ts"),
      );
      expect(escapeHub?.signatures[0]?.missing).toBe(true);
      expect(escapeHub?.signatures[0]?.snippet).toBeUndefined();
    });
  });

  it("truncates long snippet lines to signature_max_chars", () => {
    writeFileSync(
      join(benchDir, "src", "long.ts"),
      `export function longLine(${Array.from({ length: 40 }, (_, i) => `a${i}: number`).join(", ")}) {}\n`,
    );
    withSeededDb((db) => {
      insertFile(db, {
        path: "src/long.ts",
        content_hash: "hl",
        size: 200,
        line_count: 1,
        language: "typescript",
        last_modified: 1,
        indexed_at: 1,
      });
      insertSymbols(db, [
        {
          file_path: "src/long.ts",
          name: "longLine",
          kind: "function",
          line_start: 1,
          line_end: 1,
          signature: "export function longLine(...)",
          is_exported: 1,
          is_default_export: 0,
          members: null,
          doc_comment: null,
          value: null,
          parent_name: null,
          visibility: null,
          complexity: null,
          name_column_start: 0,
          name_column_end: 0,
          scope_local_id: 0,
          body_line_count: null,
          param_count: null,
          nesting_depth: null,
          return_type: null,
          is_async: 0,
          is_generator: 0,
        },
      ]);
      insertDependencies(db, [
        { from_path: "src/other.ts", to_path: "src/long.ts" },
      ]);

      const start = composeStartHere(db, defaultStartHereClassification(), {
        ...composeOpts(),
        includeSnippets: true,
      });
      const longSig = start.hub_leaders
        .flatMap((h) => h.signatures)
        .find((s) => s.name === "longLine");
      expect(longSig?.snippet?.endsWith("…")).toBe(true);
      expect(longSig!.snippet!.length).toBeLessThanOrEqual(120);
    });
  });

  it("respects adaptive hub limits for large file counts", () => {
    withSeededDb((db) => {
      const start = composeStartHere(db, defaultStartHereClassification(), {
        fileCount: 6000,
        projectRoot: benchDir,
      });
      expect(start.hub_leaders.length).toBeLessThanOrEqual(2);
      expect(start.hub_leaders[0]?.signatures.length).toBeLessThanOrEqual(1);
    });
  });
});

describe("buildCliEntryHints", () => {
  it("includes five outcome aliases and seven session-start MCP tools", () => {
    const hints = buildCliEntryHints();
    const cli = hints.filter((h) => h.surface === "cli");
    const mcp = hints.filter((h) => h.surface === "mcp");
    expect(cli).toHaveLength(Object.keys(OUTCOME_ALIASES).length);
    expect(mcp.map((h) => h.id)).toEqual([...SESSION_START_MCP_TOOLS]);
    expect(cli.find((h) => h.id === "hotspots")?.maps_to).toBe(
      "query --recipe fan-in",
    );
    expect(mcp.find((h) => h.id === "context")?.note).toContain("map_id");
  });

  it("cites only registered MCP tools as session-start tools", () => {
    for (const tool of SESSION_START_MCP_TOOLS) {
      expect(MCP_TOOL_NAMES).toContain(tool);
    }
  });
});

describe("computeMapId", () => {
  it("is stable for the same canonical inputs regardless of hub_paths order", () => {
    const summary = {
      files: 3,
      symbols: 2,
      imports: 0,
      components: 0,
      dependencies: 2,
      file_churn: 0,
    };
    const base = {
      index_summary: summary,
      schema_version: 1,
      file_count: 3,
      last_indexed_commit: "abc123",
    };
    const a = computeMapId({ ...base, hub_paths: ["src/b.ts", "src/a.ts"] });
    const b = computeMapId({ ...base, hub_paths: ["src/a.ts", "src/b.ts"] });
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("formatCodebaseMapMcpAppendix", () => {
  it("lists map_id and top three hub paths", () => {
    const text = formatCodebaseMapMcpAppendix("deadbeefcafebabe", [
      "src/hub.ts",
      "src/other.ts",
      "src/leaf.ts",
      "src/extra.ts",
    ]);
    expect(text).toContain("map_id: `deadbeefcafebabe`");
    expect(text).toContain("`src/hub.ts`");
    expect(text).not.toContain("`src/extra.ts`");
    expect(text).toContain("call MCP tool `context`");
  });

  it("handles empty hub paths", () => {
    const text = formatCodebaseMapMcpAppendix("abc", []);
    expect(text).toContain("top hubs: (none indexed)");
  });
});

describe("buildContextEnvelope", () => {
  it("includes map_id and codebase_map in non-compact mode", () => {
    const revParse = spyOn(indexEngine, "getCurrentCommit").mockReturnValue("");
    try {
      withSeededDb((db) => {
        const envelope = buildContextEnvelope(db, benchDir, {
          compact: false,
          intent: null,
        });
        expect(envelope.map_id).toMatch(/^[0-9a-f]{16}$/);
        expect(envelope.codebase_map?.hub_paths).toEqual(
          envelope.start_here?.hub_leaders.map((h) => h.file_path),
        );
        expect(envelope.codebase_map?.cli_entry_hints.length).toBe(
          Object.keys(OUTCOME_ALIASES).length + SESSION_START_MCP_TOOLS.length,
        );
      });
    } finally {
      revParse.mockRestore();
    }
  });

  it("returns identical map_id for unchanged index", () => {
    const revParse = spyOn(indexEngine, "getCurrentCommit").mockReturnValue("");
    try {
      withSeededDb((db) => {
        const opts = { compact: false, intent: null };
        const first = buildContextEnvelope(db, benchDir, opts);
        const second = buildContextEnvelope(db, benchDir, opts);
        expect(first.map_id).toBe(second.map_id);
      });
    } finally {
      revParse.mockRestore();
    }
  });

  it("changes map_id when hub rankings change", () => {
    const revParse = spyOn(indexEngine, "getCurrentCommit").mockReturnValue("");
    try {
      withSeededDb((db) => {
        const before = buildContextEnvelope(db, benchDir, {
          compact: false,
          intent: null,
        });
        insertDependencies(db, [
          { from_path: "src/hub.ts", to_path: "src/leaf.ts" },
          { from_path: "src/hub.ts", to_path: "src/other.ts" },
        ]);
        const after = buildContextEnvelope(db, benchDir, {
          compact: false,
          intent: null,
        });
        expect(before.map_id).not.toBe(after.map_id);
      });
    } finally {
      revParse.mockRestore();
    }
  });

  it("omits map fields when include_codebase_map is false", () => {
    const revParse = spyOn(indexEngine, "getCurrentCommit").mockReturnValue("");
    try {
      withSeededDb((db) => {
        const envelope = buildContextEnvelope(db, benchDir, {
          compact: false,
          intent: null,
          include_codebase_map: false,
        });
        expect(envelope.start_here).toBeDefined();
        expect(envelope.map_id).toBeUndefined();
        expect(envelope.codebase_map).toBeUndefined();
      });
    } finally {
      revParse.mockRestore();
    }
  });

  it("omits map fields when compact", () => {
    const revParse = spyOn(indexEngine, "getCurrentCommit").mockReturnValue("");
    try {
      withSeededDb((db) => {
        const envelope = buildContextEnvelope(db, benchDir, {
          compact: true,
          intent: null,
          include_codebase_map: true,
        });
        expect(envelope.map_id).toBeUndefined();
        expect(envelope.codebase_map).toBeUndefined();
      });
    } finally {
      revParse.mockRestore();
    }
  });

  it("includes start_here in non-compact mode", () => {
    const head = "cccccccccccccccccccccccccccccccccccccccc";
    const revParse = spyOn(indexEngine, "getCurrentCommit").mockReturnValue(
      head,
    );
    const changedFiles = spyOn(indexEngine, "getChangedFiles").mockReturnValue({
      changed: [],
      deleted: [],
      existingPaths: new Set(),
      sourceCache: new Map(),
      existingHashes: new Map(),
    });

    try {
      withSeededDb((db) => {
        setMeta(db, "last_indexed_commit", head);
        const envelope = buildContextEnvelope(db, benchDir, {
          compact: false,
          intent: null,
        });
        expect(envelope.start_here?.classified_as).toBe("default");
        expect(envelope.start_here?.index_summary.files).toBe(3);
        expect(envelope.start_here?.hub_leaders.length).toBeGreaterThan(0);
        expect(envelope.start_here?.hub_leaders[0]?.file_path).toBe(
          "src/hub.ts",
        );
        expect(envelope.intent).toBeUndefined();
      });
    } finally {
      revParse.mockRestore();
      changedFiles.mockRestore();
    }
  });

  it("biases sample_markers toward FIXME/TODO when debug intent is set", () => {
    const revParse = spyOn(indexEngine, "getCurrentCommit").mockReturnValue("");
    try {
      withSeededDb((db) => {
        const envelope = buildContextEnvelope(db, benchDir, {
          compact: false,
          intent: "fix this crash",
        });
        expect(envelope.intent?.classified_as).toBe("debug");
        expect(envelope.sample_markers?.[0]?.kind).toBe("FIXME");
      });
    } finally {
      revParse.mockRestore();
    }
  });

  it("maps intent to start_here classification and recipe cards", () => {
    const revParse = spyOn(indexEngine, "getCurrentCommit").mockReturnValue("");
    try {
      withSeededDb((db) => {
        const envelope = buildContextEnvelope(db, benchDir, {
          compact: false,
          intent: "refactor the auth module",
        });
        expect(envelope.start_here?.classified_as).toBe("refactor");
        expect(envelope.start_here?.recipes.map((r) => r.id)).toEqual([
          "churn-complexity-hotspots",
          "fan-in",
          "fan-out",
          "find-barrel-files",
        ]);
        expect(envelope.intent?.classified_as).toBe("refactor");
      });
    } finally {
      revParse.mockRestore();
    }
  });

  it("caps hub_leaders at the small-repo budget", () => {
    const revParse = spyOn(indexEngine, "getCurrentCommit").mockReturnValue("");
    try {
      withSeededDb((db) => {
        for (let i = 0; i < 16; i++) {
          const hubPath = `src/extra-hub-${i}.ts`;
          insertFile(db, {
            path: hubPath,
            content_hash: `eh${i}`,
            size: 10,
            line_count: 1,
            language: "typescript",
            last_modified: 1,
            indexed_at: 1,
          });
          insertSymbols(db, [
            {
              file_path: hubPath,
              name: `hubFn${i}`,
              kind: "function",
              line_start: 1,
              line_end: 1,
              signature: `export function hubFn${i}()`,
              is_exported: 1,
              is_default_export: 0,
              members: null,
              doc_comment: null,
              value: null,
              parent_name: null,
              visibility: null,
              complexity: null,
              name_column_start: 0,
              name_column_end: 0,
              scope_local_id: 0,
              body_line_count: null,
              param_count: null,
              nesting_depth: null,
              return_type: null,
              is_async: 0,
              is_generator: 0,
            },
          ]);
          insertDependencies(db, [
            { from_path: "src/leaf.ts", to_path: hubPath },
          ]);
        }

        const envelope = buildContextEnvelope(db, benchDir, {
          compact: false,
          intent: null,
        });
        expect(envelope.start_here!.hub_leaders.length).toBe(5);
      });
    } finally {
      revParse.mockRestore();
    }
  });

  it("ignores include_snippets when compact", () => {
    const revParse = spyOn(indexEngine, "getCurrentCommit").mockReturnValue("");
    try {
      withSeededDb((db) => {
        const envelope = buildContextEnvelope(db, benchDir, {
          compact: true,
          intent: null,
          include_snippets: true,
        });
        expect(envelope.start_here).toBeUndefined();
      });
    } finally {
      revParse.mockRestore();
    }
  });

  it("omits start_here when compact", () => {
    const revParse = spyOn(indexEngine, "getCurrentCommit").mockReturnValue("");
    try {
      withSeededDb((db) => {
        const envelope = buildContextEnvelope(db, benchDir, {
          compact: true,
          intent: "fix crash",
        });
        expect(envelope.start_here).toBeUndefined();
        expect(envelope.intent?.classified_as).toBe("debug");
      });
    } finally {
      revParse.mockRestore();
    }
  });

  it("caps sample_markers at the large-repo marker_limit", () => {
    const revParse = spyOn(indexEngine, "getCurrentCommit").mockReturnValue("");
    try {
      withSeededDb((db) => {
        for (let i = 0; i < 4998; i++) {
          insertFile(db, {
            path: `src/bulk/${i}.ts`,
            content_hash: `hb${i}`,
            size: 1,
            line_count: 1,
            language: "typescript",
            last_modified: 1,
            indexed_at: 1,
          });
        }
        for (let i = 0; i < 25; i++) {
          db.run(
            "INSERT INTO markers (file_path, line_number, kind, content) VALUES (?, ?, 'NOTE', ?)",
            [`src/bulk/${i}.ts`, 1, `marker ${i}`],
          );
        }

        const envelope = buildContextEnvelope(db, benchDir, {
          compact: false,
          intent: null,
        });
        expect(envelope.sample_markers!.length).toBeLessThanOrEqual(10);
      });
    } finally {
      revParse.mockRestore();
    }
  });

  it("caps sample_markers by adaptive marker_limit for large repos", () => {
    const revParse = spyOn(indexEngine, "getCurrentCommit").mockReturnValue("");
    try {
      withSeededDb((db) => {
        for (let i = 0; i < 498; i++) {
          insertFile(db, {
            path: `src/extra/${i}.ts`,
            content_hash: `hx${i}`,
            size: 1,
            line_count: 1,
            language: "typescript",
            last_modified: 1,
            indexed_at: 1,
          });
        }
        for (let i = 0; i < 25; i++) {
          db.run(
            "INSERT INTO markers (file_path, line_number, kind, content) VALUES (?, ?, 'NOTE', ?)",
            [`src/extra/${i}.ts`, 1, `marker ${i}`],
          );
        }

        const envelope = buildContextEnvelope(db, benchDir, {
          compact: false,
          intent: null,
        });
        expect(envelope.sample_markers!.length).toBeLessThanOrEqual(15);
      });
    } finally {
      revParse.mockRestore();
    }
  });

  it("treats whitespace-only intent as no intent", () => {
    const revParse = spyOn(indexEngine, "getCurrentCommit").mockReturnValue("");
    try {
      withSeededDb((db) => {
        const envelope = buildContextEnvelope(db, benchDir, {
          compact: false,
          intent: "   ",
        });
        expect(envelope.start_here?.classified_as).toBe("default");
        expect(envelope.intent).toBeUndefined();
      });
    } finally {
      revParse.mockRestore();
    }
  });

  it("truncates long signatures in hub_leaders", () => {
    withSeededDb((db) => {
      const longSig = `export function wide(${Array.from({ length: 40 }, (_, i) => `arg${i}: number`).join(", ")}): void`;
      insertSymbols(db, [
        {
          file_path: "src/hub.ts",
          name: "wideFn",
          kind: "function",
          line_start: 20,
          line_end: 25,
          signature: longSig,
          is_exported: 1,
          is_default_export: 0,
          members: null,
          doc_comment: null,
          value: null,
          parent_name: null,
          visibility: null,
          complexity: null,
          name_column_start: 0,
          name_column_end: 0,
          scope_local_id: 0,
          body_line_count: null,
          param_count: null,
          nesting_depth: null,
          return_type: null,
          is_async: 0,
          is_generator: 0,
        },
      ]);

      const start = composeStartHere(
        db,
        defaultStartHereClassification(),
        composeOpts(),
      );
      const wide = start.hub_leaders[0]?.signatures.find(
        (s) => s.name === "wideFn",
      );
      expect(wide?.signature.endsWith("…")).toBe(true);
      expect(wide!.signature.length).toBeLessThanOrEqual(120);
    });
  });
});

describe("buildMcpInstructionsCodebaseMapAppendix", () => {
  it("names the map of `context` without looking at calls or changed files", () => {
    const commit = spyOn(indexEngine, "getCurrentCommit").mockReturnValue("");
    const changes = spyOn(indexEngine, "getChangedFiles");
    try {
      withSeededDb((db) => {
        const envelope = buildContextEnvelope(db, benchDir, {
          compact: false,
          intent: null,
        });
        changes.mockClear();
        commit.mockClear();

        const statements: string[] = [];
        const appendix = buildMcpInstructionsCodebaseMapAppendix({
          ...db,
          query(sql) {
            statements.push(sql);
            return db.query(sql);
          },
        });

        expect(appendix).toBe(
          formatCodebaseMapMcpAppendix(
            envelope.map_id!,
            envelope.codebase_map!.hub_paths,
          ),
        );
        expect(statements.length).toBeGreaterThan(0);
        expect(statements.join("\n")).not.toMatch(/\bcalls\b/);
        expect(changes).not.toHaveBeenCalled();
        expect(commit).not.toHaveBeenCalled();
      });
    } finally {
      changes.mockRestore();
      commit.mockRestore();
    }
  });
});
