import { resolve } from "node:path";

import { getMeta, SCHEMA_VERSION } from "../db";
import type { CodemapDatabase } from "../db";
import { hashContent } from "../hash";
import { OUTCOME_ALIASES } from "../outcome-aliases";
import { pathEscapesProjectRoot } from "../path-containment";
import { CODEMAP_VERSION } from "../version";
import { computeIndexFreshness } from "./index-freshness";
import type { IndexFreshness } from "./index-freshness";
import { QUERY_RECIPES, getQueryRecipeSql } from "./query-recipes";
import type { ResolutionCoverage } from "./resolution-coverage";
import { getIndexedContentHash, readSymbolSource } from "./show-engine";

/** Max recipe cards in `start_here.recipes`. */
const START_HERE_RECIPE_LIMIT = 4;
const DEFAULT_MARKER_LIMIT = 20;

/** Session-start MCP tools cited in `cli_entry_hints` (matches mcp-instructions.md). */
export const SESSION_START_MCP_TOOLS = [
  "context",
  "show",
  "query_recipe",
  "trace",
  "explore",
  "node",
  "validate",
] as const;

export interface ContextCliEntryHint {
  surface: "cli" | "mcp";
  id: string;
  maps_to: string;
  note?: string;
}

export interface ContextCodebaseMap {
  hub_paths: string[];
  cli_entry_hints: ContextCliEntryHint[];
}

export interface MapIdCanonical {
  hub_paths: string[];
  index_summary: ContextIndexSummary;
  schema_version: number;
  file_count: number;
  last_indexed_commit: string | null;
}

export interface ContextBudget {
  hub_limit: number;
  signatures_per_hub: number;
  signature_max_chars: number;
  marker_limit: number;
}

/**
 * Scale hub/signature payload from indexed file count — pairs with roadmap
 * adaptive output budgets for large trees.
 */
export function resolveContextBudget(fileCount: number): ContextBudget {
  if (fileCount <= 500) {
    return {
      hub_limit: 5,
      signatures_per_hub: 3,
      signature_max_chars: 120,
      marker_limit: DEFAULT_MARKER_LIMIT,
    };
  }
  if (fileCount <= 5000) {
    return {
      hub_limit: 3,
      signatures_per_hub: 2,
      signature_max_chars: 80,
      marker_limit: 15,
    };
  }
  return {
    hub_limit: 2,
    signatures_per_hub: 1,
    signature_max_chars: 60,
    marker_limit: 10,
  };
}

/**
 * Snapshot envelope emitted by `codemap context`. Stable JSON shape any agent
 * or CLI can pipe into a prompt without parsing prose.
 */
export interface ContextEnvelope {
  codemap: {
    cli_version: string;
    schema_version: number;
  };
  project: {
    root: string;
    file_count: number;
    last_indexed_commit: string | null;
    languages: { language: string; files: number }[];
  };
  /** Top fan-in files at the bundled `fan-in` recipe default limit; prefer `start_here.hub_leaders` for signatures. */
  hubs?: { to_path: string; fan_in: number }[];
  /**
   * Marker sample capped by `resolveContextBudget(file_count).marker_limit`.
   * Default ordering is alphabetical by `(file_path, line_number)`; debug intent
   * biases toward FIXME/TODO kinds. Not a recency signal — for time-ordered
   * output query `markers` directly, joining `files.last_modified`.
   */
  sample_markers?: {
    file_path: string;
    line_number: number;
    kind: string;
    content: string;
  }[];
  /**
   * Session-start shortcuts: intent-ranked recipe cards + hub files with export
   * signatures. Replaces a common show → explore chain after bootstrap.
   */
  start_here?: ContextStartHere;
  /** Hash-stable fingerprint of hub paths + index summary + schema (omit when compact / opt-out). */
  map_id?: string;
  /** Routing card: top hub paths + codemap CLI/MCP entry hints (omit when compact / opt-out). */
  codebase_map?: ContextCodebaseMap;
  recipes: { id: string; description: string }[];
  /**
   * Import resolution coverage at the last index run (also mirrored in
   * `index_freshness.resolution_coverage`). Graph queries degrade when
   * unresolved imports dominate — see `top_unresolved`.
   */
  resolution_coverage: ResolutionCoverage | null;
  index_freshness: IndexFreshness;
  intent?: {
    input: string;
    classified_as: string;
    matched_recipes: string[];
    hint: string;
  };
}

export interface ContextRecipeStarter {
  id: string;
  description: string;
  tool: "query_recipe";
}

export interface ContextHubSignature {
  name: string;
  kind: string;
  signature: string;
  /** First source line at `line_start` when `include_snippets` is requested. */
  snippet?: string;
  stale?: boolean;
  missing?: boolean;
}

export interface ContextHubLeader {
  file_path: string;
  fan_in: number;
  signatures: ContextHubSignature[];
}

export interface ContextIndexSummary {
  files: number;
  symbols: number;
  imports: number;
  components: number;
  dependencies: number;
  file_churn: number;
}

export interface ContextStartHere {
  /** User intent category, or `"default"` when no `--for` / MCP `intent` was supplied. */
  classified_as: string;
  hint: string;
  index_summary: ContextIndexSummary;
  recipes: ContextRecipeStarter[];
  hub_leaders: ContextHubLeader[];
  /** Set when `file_churn` is empty — nudges git index or `ingest-churn` / `churn.file`. */
  churn_hint?: string;
}

export interface BuildContextEnvelopeOpts {
  compact: boolean;
  intent: string | null;
  /** One-line export previews on hub leader signatures (CLI `--include-snippets`, MCP/HTTP `include_snippets`). */
  include_snippets?: boolean;
  /** When false, omit `map_id` and `codebase_map` (default true when not `compact`). */
  include_codebase_map?: boolean;
}

/** Static codemap CLI/MCP routing rows for `codebase_map.cli_entry_hints`. */
export function buildCliEntryHints(): ContextCliEntryHint[] {
  const hints: ContextCliEntryHint[] = [];
  for (const [alias, recipeId] of Object.entries(OUTCOME_ALIASES)) {
    hints.push({
      surface: "cli",
      id: alias,
      maps_to: `query --recipe ${recipeId}`,
    });
  }
  const mcpNotes: Partial<
    Record<(typeof SESSION_START_MCP_TOOLS)[number], string>
  > = {
    context: "session bootstrap; map_id + cli_entry_hints",
    show: "exact symbol lookup",
    query_recipe: "bundled SQL recipes",
    trace: "call path + snippets",
    explore: "multi-symbol neighborhood",
    node: "one-hop symbol card",
    validate: "per-file index drift",
  };
  for (const tool of SESSION_START_MCP_TOOLS) {
    const note = mcpNotes[tool];
    hints.push({
      surface: "mcp",
      id: tool,
      maps_to: tool,
      ...(note !== undefined ? { note } : {}),
    });
  }
  return hints;
}

/** First 16 hex chars of SHA-256 over canonical JSON (sorted hub_paths). */
export function computeMapId(canonical: MapIdCanonical): string {
  const payload = {
    hub_paths: [...canonical.hub_paths].sort(),
    index_summary: canonical.index_summary,
    schema_version: canonical.schema_version,
    file_count: canonical.file_count,
    last_indexed_commit: canonical.last_indexed_commit,
  };
  return hashContent(JSON.stringify(payload)).slice(0, 16);
}

export function buildCodebaseMap(opts: {
  hubLeaders: ContextHubLeader[];
  include: boolean;
  compact: boolean;
}): ContextCodebaseMap | undefined {
  if (opts.compact || !opts.include) return undefined;
  return {
    hub_paths: opts.hubLeaders.map((h) => h.file_path),
    cli_entry_hints: buildCliEntryHints(),
  };
}

/** MCP initialize appendix — map_id + top hubs; full map via `context` tool. */
export function formatCodebaseMapMcpAppendix(
  map_id: string,
  hub_paths: string[],
): string {
  const top = hub_paths.slice(0, 3);
  const hubLine =
    top.length > 0
      ? `top hubs: ${top.map((p) => `\`${p}\``).join(", ")}`
      : "top hubs: (none indexed)";
  return [
    "",
    "## Codebase map (indexed project)",
    "",
    `map_id: \`${map_id}\``,
    hubLine,
    "",
    "Full routing table and fresh map_id: call MCP tool `context` (or `codemap context --json`).",
  ].join("\n");
}

/** Build MCP instructions appendix from an open index (after MCP bootstrap). */
export function buildMcpInstructionsCodebaseMapAppendix(
  db: CodemapDatabase,
  projectRoot: string,
): string {
  const envelope = buildContextEnvelope(db, projectRoot, {
    compact: false,
    intent: null,
    include_codebase_map: true,
  });
  if (envelope.map_id === undefined || envelope.codebase_map === undefined) {
    return "\n\n## Codebase map\n\nCall MCP tool `context` for the full bootstrap envelope.\n";
  }
  return formatCodebaseMapMcpAppendix(
    envelope.map_id,
    envelope.codebase_map.hub_paths,
  );
}

/**
 * Map a free-text intent into a coarse category and a list of recipe ids
 * worth running first. Pure regex matching — agents can override or ignore it.
 */
export function classifyIntent(intent: string): {
  classified_as: string;
  matched_recipes: string[];
  hint: string;
} {
  const t = intent.toLowerCase();
  if (
    /hotspot|churn|refactor priority|risky to refactor|high.?churn|change.?often/.test(
      t,
    )
  ) {
    return {
      classified_as: "refactor-priority",
      matched_recipes: [
        "churn-complexity-hotspots",
        "refactor-risk-ranking",
        "high-complexity-untested",
        "fan-in",
      ],
      hint: "churn-complexity-hotspots ranks files by git churn × complexity (distinct from `hotspots` alias → fan-in); pair with refactor-risk-ranking and snippet before large edits.",
    };
  }
  if (/refactor|rename|restructur|extract|move\b/.test(t)) {
    return {
      classified_as: "refactor",
      matched_recipes: [
        "churn-complexity-hotspots",
        "fan-in",
        "fan-out",
        "barrel-files",
        "deprecated-symbols",
      ],
      hint: "churn-complexity-hotspots surfaces high-churn × high-complexity files; inspect fan-in / fan-out before moving symbols.",
    };
  }
  if (/bug|fix|debug|error|crash|broken|regress/.test(t)) {
    return {
      classified_as: "debug",
      matched_recipes: ["markers-by-kind", "fan-in", "deprecated-symbols"],
      hint: "Markers (TODO/FIXME) and deprecated-symbols often hint at known gotchas; fan-in shows the blast radius of a change.",
    };
  }
  if (
    /delete dead|dead code|coverage confirmed|confirmed dead|remove unused/.test(
      t,
    )
  ) {
    return {
      classified_as: "cleanup",
      matched_recipes: [
        "coverage-confirmed-dead",
        "untested-and-dead",
        "unimported-exports",
      ],
      hint: "coverage-confirmed-dead splits high (ingested 0%) vs medium (unmeasured); run ingest-coverage before treating rows as measurement-confirmed.",
    };
  }
  if (/test|coverage|spec|mock/.test(t)) {
    return {
      classified_as: "test",
      matched_recipes: ["files-largest", "fan-in", "components-by-hooks"],
      hint: "files-largest and fan-in surface high-leverage code worth testing first.",
    };
  }
  if (/add|implement|create|new feature|introduce|build/.test(t)) {
    return {
      classified_as: "feature",
      matched_recipes: ["barrel-files", "components-by-hooks", "fan-out"],
      hint: "barrel-files shows where new exports usually land; fan-out shows the dependency reach of starting points.",
    };
  }
  if (/explore|understand|read|tour|map|overview/.test(t)) {
    return {
      classified_as: "explore",
      matched_recipes: [
        "index-summary",
        "fan-in",
        "files-largest",
        "barrel-files",
      ],
      hint: "Start with index-summary for shape, fan-in for hubs, then drill into files-largest.",
    };
  }
  return {
    classified_as: "other",
    matched_recipes: ["index-summary", "fan-in", "markers-by-kind"],
    hint: "No specific category matched — the index-summary / fan-in / markers triple is a safe default.",
  };
}

/** Default session starters when no `--for` / MCP `intent` is supplied. */
export function defaultStartHereClassification(): ReturnType<
  typeof classifyIntent
> {
  const explore = classifyIntent("explore this codebase");
  return { ...explore, classified_as: "default" };
}

/** Trim MCP/CLI intent; whitespace-only matches no-intent (`null`). */
export function normalizeContextIntent(
  intent: string | null | undefined,
): string | null {
  if (intent === null || intent === undefined) return null;
  const trimmed = intent.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * Build the envelope from an open DB. Reads SQLite + optional git for
 * `index_freshness`; `include_snippets: true` adds bounded disk reads for hub
 * leader one-liners (CLI `--include-snippets` / MCP `include_snippets` — ignored when `compact: true`).
 */
export function buildContextEnvelope(
  db: CodemapDatabase,
  projectRoot: string,
  opts: BuildContextEnvelopeOpts,
): ContextEnvelope {
  const userIntent = normalizeContextIntent(opts.intent);
  const intentClassification =
    userIntent !== null ? classifyIntent(userIntent) : null;
  const fileCount = readScalarInt(db, "SELECT COUNT(*) AS n FROM files");
  const lastCommit = getMeta(db, "last_indexed_commit") ?? null;
  const languages = (
    db
      .query(
        "SELECT language, COUNT(*) AS files FROM files GROUP BY language ORDER BY files DESC, language ASC",
      )
      .all() as { language: string; files: number }[]
  ).map((r) => ({ language: r.language, files: r.files }));

  const indexFreshness = computeIndexFreshness(db, {
    include_disk_drift: true,
  });
  const envelope: ContextEnvelope = {
    codemap: {
      cli_version: CODEMAP_VERSION,
      schema_version: SCHEMA_VERSION,
    },
    project: {
      root: projectRoot,
      file_count: fileCount,
      last_indexed_commit: lastCommit,
      languages,
    },
    recipes: Object.entries(QUERY_RECIPES).map(([id, meta]) => ({
      id,
      description: meta.description,
    })),
    resolution_coverage: indexFreshness.resolution_coverage ?? null,
    index_freshness: indexFreshness,
  };

  if (!opts.compact) {
    const budget = resolveContextBudget(fileCount);
    const markerIntentClass = intentClassification?.classified_as ?? null;

    const legacyHubLimit = readRecipeSqlLimit("fan-in") ?? 15;
    const hubLeaderRows = readFanInHubs(db, budget.hub_limit);
    envelope.hubs = readFanInHubs(db, legacyHubLimit).map((row) => ({
      to_path: row.to_path,
      fan_in: row.fan_in,
    }));
    envelope.sample_markers = readSampleMarkers(
      db,
      markerIntentClass,
      budget.marker_limit,
    );

    envelope.start_here = composeStartHere(
      db,
      intentClassification ?? defaultStartHereClassification(),
      {
        fileCount,
        projectRoot,
        includeSnippets: opts.include_snippets === true,
        fanInRows: hubLeaderRows,
      },
    );

    const includeMap = opts.include_codebase_map !== false;
    envelope.codebase_map = buildCodebaseMap({
      hubLeaders: envelope.start_here.hub_leaders,
      include: includeMap,
      compact: false,
    });
    if (envelope.codebase_map !== undefined) {
      envelope.map_id = computeMapId({
        hub_paths: envelope.codebase_map.hub_paths,
        index_summary: envelope.start_here.index_summary,
        schema_version: SCHEMA_VERSION,
        file_count: fileCount,
        last_indexed_commit: lastCommit,
      });
    }
  }

  if (intentClassification !== null && userIntent !== null) {
    envelope.intent = { input: userIntent, ...intentClassification };
  }

  return envelope;
}

/**
 * Compose session-start shortcuts from a classification result. Exported for
 * unit tests.
 */
export function composeStartHere(
  db: CodemapDatabase,
  classification: ReturnType<typeof classifyIntent>,
  opts: {
    fileCount: number;
    projectRoot: string;
    includeSnippets?: boolean;
    fanInRows?: FanInHubRow[];
  },
): ContextStartHere {
  const budget = resolveContextBudget(opts.fileCount);
  const fanInRows = opts.fanInRows ?? readFanInHubs(db, budget.hub_limit);
  const index_summary = readIndexSummary(db);
  const start: ContextStartHere = {
    classified_as: classification.classified_as,
    hint: classification.hint,
    index_summary,
    recipes: composeRecipeStarters(classification.matched_recipes),
    hub_leaders: composeHubLeadersFromRows(db, fanInRows, {
      projectRoot: opts.projectRoot,
      includeSnippets: opts.includeSnippets === true,
      signatureMaxChars: budget.signature_max_chars,
      signaturesPerHub: budget.signatures_per_hub,
    }),
  };
  if (index_summary.file_churn === 0) {
    start.churn_hint =
      "file_churn is empty — run `codemap` (git history) or `ingest_churn` / `codemap ingest-churn <json>` / config `churn.file` before `churn-complexity-hotspots`.";
  }
  return start;
}

export interface FanInHubRow {
  to_path: string;
  fan_in: number;
}

/** Run the registered `fan-in` recipe with an adaptive row cap. */
export function readFanInHubs(
  db: CodemapDatabase,
  limit: number,
): FanInHubRow[] {
  const base = getQueryRecipeSql("fan-in");
  if (base === undefined) return [];
  const { sql, params } = capRecipeSqlLimit(base, limit);
  return db.query(sql).all(...params) as FanInHubRow[];
}

export function capRecipeSqlLimit(
  sql: string,
  limit: number,
): { sql: string; params: number[] } {
  const trimmed = stripTrailingSqlLineComments(sql.trim()).replace(/;\s*$/, "");
  if (/\bLIMIT\s+\d+\s*$/im.test(trimmed)) {
    return {
      sql: trimmed.replace(/\bLIMIT\s+\d+\s*$/im, "LIMIT ?"),
      params: [limit],
    };
  }
  return { sql: `${trimmed} LIMIT ?`, params: [limit] };
}

/** Parse trailing numeric LIMIT from registered recipe SQL (bundled or project). */
export function readRecipeSqlLimit(recipeId: string): number | undefined {
  const base = getQueryRecipeSql(recipeId);
  if (base === undefined) return undefined;
  const trimmed = stripTrailingSqlLineComments(base.trim()).replace(
    /;\s*$/,
    "",
  );
  const match = trimmed.match(/\bLIMIT\s+(\d+)\s*$/im);
  if (match === null) return undefined;
  return Number(match[1]);
}

function stripTrailingSqlLineComments(sql: string): string {
  return sql
    .split("\n")
    .map((line) => line.replace(/--[^\n]*$/, "").trimEnd())
    .join("\n");
}

function readIndexSummary(db: CodemapDatabase): ContextIndexSummary {
  const row = db.query(QUERY_RECIPES["index-summary"]!.sql).get() as
    | Omit<ContextIndexSummary, "file_churn">
    | undefined;
  const file_churn =
    db.query<{ n: number }>("SELECT COUNT(*) AS n FROM file_churn").get()?.n ??
    0;
  return {
    files: row?.files ?? 0,
    symbols: row?.symbols ?? 0,
    imports: row?.imports ?? 0,
    components: row?.components ?? 0,
    dependencies: row?.dependencies ?? 0,
    file_churn,
  };
}

function readSampleMarkers(
  db: CodemapDatabase,
  intentClass: string | null,
  limit: number,
): ContextEnvelope["sample_markers"] {
  if (intentClass === "debug") {
    return db
      .query(
        `SELECT file_path, line_number, kind, content
         FROM markers
         WHERE kind IN ('FIXME', 'TODO', 'HACK', 'BUG')
         ORDER BY
           CASE kind
             WHEN 'FIXME' THEN 0
             WHEN 'BUG' THEN 1
             WHEN 'TODO' THEN 2
             WHEN 'HACK' THEN 3
             ELSE 4
           END,
           file_path ASC,
           line_number ASC
         LIMIT ?`,
      )
      .all(limit) as ContextEnvelope["sample_markers"];
  }

  return db
    .query(
      `SELECT file_path, line_number, kind, content
       FROM markers
       ORDER BY file_path ASC, line_number ASC
       LIMIT ?`,
    )
    .all(limit) as ContextEnvelope["sample_markers"];
}

function composeRecipeStarters(recipeIds: string[]): ContextRecipeStarter[] {
  const starters: ContextRecipeStarter[] = [];
  for (const id of recipeIds) {
    if (starters.length >= START_HERE_RECIPE_LIMIT) break;
    const meta = QUERY_RECIPES[id];
    if (meta === undefined) continue;
    starters.push({
      id,
      description: meta.description,
      tool: "query_recipe",
    });
  }
  return starters;
}

function composeHubLeadersFromRows(
  db: CodemapDatabase,
  fanInRows: FanInHubRow[],
  opts: {
    projectRoot: string;
    includeSnippets: boolean;
    signatureMaxChars: number;
    signaturesPerHub: number;
  },
): ContextHubLeader[] {
  return fanInRows.map((hub) => ({
    file_path: hub.to_path,
    fan_in: hub.fan_in,
    signatures: readHubSignatures(db, hub.to_path, opts),
  }));
}

function readHubSignatures(
  db: CodemapDatabase,
  filePath: string,
  opts: {
    projectRoot: string;
    includeSnippets: boolean;
    signatureMaxChars: number;
    signaturesPerHub: number;
  },
): ContextHubLeader["signatures"] {
  const rows = db
    .query(
      `SELECT name, kind, signature, line_start, line_end
       FROM symbols
       WHERE file_path = ? AND is_exported = 1
       ORDER BY
         CASE kind
           WHEN 'function' THEN 0
           WHEN 'class' THEN 1
           WHEN 'interface' THEN 2
           WHEN 'type' THEN 3
           ELSE 4
         END,
         line_start ASC
       LIMIT ?`,
    )
    .all(filePath, opts.signaturesPerHub) as {
    name: string;
    kind: string;
    signature: string;
    line_start: number;
    line_end: number;
  }[];

  return rows.map((row) => {
    const sig: ContextHubSignature = {
      name: row.name,
      kind: row.kind,
      signature: truncateSignature(row.signature, opts.signatureMaxChars),
    };
    if (opts.includeSnippets) {
      const snippet = readHubExportSnippet({
        projectRoot: opts.projectRoot,
        filePath,
        lineStart: row.line_start,
        indexedContentHash: getIndexedContentHash(db, filePath),
      });
      if (snippet.snippet !== undefined) {
        sig.snippet = truncateSignature(
          snippet.snippet,
          opts.signatureMaxChars,
        );
      }
      if (snippet.stale === true) sig.stale = true;
      if (snippet.missing === true) sig.missing = true;
    }
    return sig;
  });
}

function readHubExportSnippet(opts: {
  projectRoot: string;
  filePath: string;
  lineStart: number;
  indexedContentHash?: string;
}): { snippet?: string; stale?: boolean; missing?: boolean } {
  if (pathEscapesProjectRoot(resolve(opts.projectRoot), opts.filePath)) {
    return { missing: true };
  }
  try {
    const read = readSymbolSource({
      projectRoot: opts.projectRoot,
      match: {
        file_path: opts.filePath,
        name: "",
        kind: "",
        line_start: opts.lineStart,
        line_end: opts.lineStart,
        signature: "",
        is_exported: 1,
        parent_name: null,
        visibility: null,
      },
      indexedContentHash: opts.indexedContentHash,
    });
    if (read.missing === true) return { missing: true };
    const line = read.source?.split("\n")[0];
    if (line === undefined) return { missing: true };
    return {
      snippet: line,
      ...(read.stale === true ? { stale: true } : {}),
    };
  } catch {
    return { missing: true };
  }
}

function truncateSignature(signature: string, maxChars: number): string {
  if (signature.length <= maxChars) return signature;
  return `${signature.slice(0, maxChars - 1)}…`;
}

function readScalarInt(db: CodemapDatabase, sql: string): number {
  const row = db.query(sql).get() as { n?: number } | undefined;
  return row?.n ?? 0;
}
