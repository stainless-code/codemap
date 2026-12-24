import { resolve } from "node:path";

import { getMeta, SCHEMA_VERSION } from "../db";
import type { CodemapDatabase } from "../db";
import { hashContent } from "../hash";
import { OUTCOME_ALIASES } from "../outcome-aliases";
import { pathEscapesProjectRoot } from "../path-containment";
import { CODEMAP_VERSION } from "../version";
import { computeIndexFreshness } from "./index-freshness";
import type { IndexFreshness } from "./index-freshness";
import {
  QUERY_RECIPES,
  getQueryRecipeSql,
  getQueryRecipeParams,
} from "./query-recipes";
import { resolveRecipeParams } from "./recipe-params";
import type { ResolutionCoverage } from "./resolution-coverage";
import { getIndexedContentHash, readSymbolSource } from "./show-engine";

const START_HERE_RECIPE_LIMIT = 4;
const DEFAULT_MARKER_LIMIT = 20;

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
  sample_markers?: {
    file_path: string;
    line_number: number;
    kind: string;
    content: string;
  }[];
  start_here?: ContextStartHere;
  map_id?: string;
  codebase_map?: ContextCodebaseMap;
  recipes: { id: string; description: string }[];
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
  classified_as: string;
  hint: string;
  index_summary: ContextIndexSummary;
  recipes: ContextRecipeStarter[];
  hub_leaders: ContextHubLeader[];
  churn_hint?: string;
}

export interface BuildContextEnvelopeOpts {
  compact: boolean;
  intent: string | null;
  include_snippets?: boolean;
  include_codebase_map?: boolean;
}

export function buildCliEntryHints(): ContextCliEntryHint[] {
  const hints: ContextCliEntryHint[] = [];
  for (const [alias, recipeArgs] of Object.entries(OUTCOME_ALIASES)) {
    hints.push({
      surface: "cli",
      id: alias,
      maps_to: `query --recipe ${recipeArgs.join(" ")}`,
    });
  }
  const mcpNotes: Partial<
    Record<(typeof SESSION_START_MCP_TOOLS)[number], string>
  > = {
    context: "session bootstrap; map_id + cli_entry_hints",
    show: "exact symbol lookup",
    query_recipe: "bundled SQL recipes",
    trace: "call path + snippets",
    explore: "callers and callees of several symbols",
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

export function buildMcpInstructionsCodebaseMapAppendix(
  db: CodemapDatabase,
): string {
  const fileCount = countFiles(db);
  const { hub_limit } = resolveContextBudget(fileCount);
  const hub_paths = readFanInHubs(db, hub_limit).map((hub) => hub.to_path);
  const map_id = computeMapId({
    hub_paths,
    index_summary: readIndexSummary(db),
    schema_version: SCHEMA_VERSION,
    file_count: fileCount,
    last_indexed_commit: getMeta(db, "last_indexed_commit") ?? null,
  });
  return formatCodebaseMapMcpAppendix(map_id, hub_paths);
}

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
      matched_recipes: ["churn-complexity", "symbols-by-crap-score", "fan-in"],
      hint: "churn-complexity ranks files by git churn × complexity (distinct from the `most-imported` alias → fan-in).",
    };
  }
  if (/refactor|rename|restructur|extract|move\b/.test(t)) {
    return {
      classified_as: "refactor",
      matched_recipes: [
        "churn-complexity",
        "fan-in",
        "fan-out",
        "find-barrel-files",
        "deprecated-symbols",
      ],
      hint: "churn-complexity lists files by git churn × complexity; fan-in and fan-out list importer / import counts.",
    };
  }
  if (/bug|fix|debug|error|crash|broken|regress/.test(t)) {
    return {
      classified_as: "debug",
      matched_recipes: ["fan-in", "deprecated-symbols"],
      hint: "`sample_markers` (TODO/FIXME) and deprecated-symbols; fan-in lists files by importer count.",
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
        "exported-functions-without-callers",
        "unimported-exports",
      ],
      hint: "exported-functions-without-callers lists exported functions with no found callers; coverage_pct is the measured value, or null when coverage was not measured for the function.",
    };
  }
  if (/test|coverage|spec|mock/.test(t)) {
    return {
      classified_as: "test",
      matched_recipes: ["files-largest", "fan-in", "symbols-by-crap-score"],
      hint: "fan-in lists files by importer count; symbols-by-crap-score lists symbols by complexity and measured coverage.",
    };
  }
  if (/add|implement|create|new feature|introduce|build/.test(t)) {
    return {
      classified_as: "feature",
      matched_recipes: ["find-barrel-files", "fan-out"],
      hint: "find-barrel-files shows where exports are collected; fan-out shows the dependency reach of starting points.",
    };
  }
  if (/explore|understand|read|tour|map|overview/.test(t)) {
    return {
      classified_as: "explore",
      matched_recipes: ["index-summary", "fan-in", "files-largest", "fan-out"],
      hint: "Start with index-summary for shape, fan-in for hubs, then drill into files-largest.",
    };
  }
  return {
    classified_as: "other",
    matched_recipes: ["index-summary", "fan-in", "files-largest"],
    hint: "No specific category matched — the index-summary / fan-in / files-largest triple is a safe default.",
  };
}

export function defaultStartHereClassification(): ReturnType<
  typeof classifyIntent
> {
  const explore = classifyIntent("explore this codebase");
  return { ...explore, classified_as: "default" };
}

export function normalizeContextIntent(
  intent: string | null | undefined,
): string | null {
  if (intent === null || intent === undefined) return null;
  const trimmed = intent.trim();
  return trimmed === "" ? null : trimmed;
}

export function buildContextEnvelope(
  db: CodemapDatabase,
  projectRoot: string,
  opts: BuildContextEnvelopeOpts,
): ContextEnvelope {
  const userIntent = normalizeContextIntent(opts.intent);
  const intentClassification =
    userIntent !== null ? classifyIntent(userIntent) : null;
  const fileCount = countFiles(db);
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

    const hubLeaderRows = readFanInHubs(db, budget.hub_limit);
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
      "file_churn is empty — run `codemap` (git history) or `ingest_churn` / `codemap ingest-churn <json>` / config `churn.file` before `churn-complexity`.";
  }
  return start;
}

export interface FanInHubRow {
  to_path: string;
  fan_in: number;
}

export function readFanInHubs(
  db: CodemapDatabase,
  limit: number,
): FanInHubRow[] {
  const base = getQueryRecipeSql("fan-in");
  if (base === undefined) return [];
  const declared = getQueryRecipeParams("fan-in");
  if (declared?.some((param) => param.name === "row_limit")) {
    const resolved = resolveRecipeParams({
      recipeId: "fan-in",
      declared,
      provided: { row_limit: limit },
    });
    if (!resolved.ok) return [];
    return db.query(base).all(...resolved.values) as FanInHubRow[];
  }
  const defaults = resolveRecipeParams({
    recipeId: "fan-in",
    declared,
    provided: undefined,
  });
  if (!defaults.ok) return [];
  const { sql, params } = capRecipeSqlLimit(base, limit);
  return db.query(sql).all(...defaults.values, ...params) as FanInHubRow[];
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

function stripTrailingSqlLineComments(sql: string): string {
  return sql
    .split("\n")
    .map((line) => line.replace(/--[^\n]*$/, "").trimEnd())
    .join("\n");
}

/** Only these counts: the `index-summary` recipe also walks every call. */
function readIndexSummary(db: CodemapDatabase): ContextIndexSummary {
  return db
    .query<ContextIndexSummary>(
      `SELECT
         (SELECT COUNT(*) FROM files) AS files,
         (SELECT COUNT(*) FROM symbols) AS symbols,
         (SELECT COUNT(*) FROM imports) AS imports,
         (SELECT COUNT(*) FROM components) AS components,
         (SELECT COUNT(*) FROM dependencies) AS dependencies,
         (SELECT COUNT(*) FROM file_churn) AS file_churn`,
    )
    .get()!;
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
        line_start: opts.lineStart,
        line_end: opts.lineStart,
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

function countFiles(db: CodemapDatabase): number {
  return db.query<{ n: number }>("SELECT COUNT(*) AS n FROM files").get()!.n;
}
