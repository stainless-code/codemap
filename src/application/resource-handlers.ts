import { closeDb, HITS_DDL, indexedFileLookup, openDb } from "../db";
import type { CodemapDatabase } from "../db";
import { toProjectPath } from "../repo-paths";
import { getProjectRoot } from "../runtime";
import {
  assembleAgentContent,
  assembleSkillIndex,
  assembleSkillTopic,
  listSkillTopics,
  readMcpInstructions,
} from "./agent-content";
import { MODULE_ROW } from "./coverage-engine";
import { withCompleteIndex } from "./index-guard";
import { readFreshLookup, withQueryFreshness } from "./query-freshness";
import {
  brokenRecipeError,
  RecipeError,
  getQueryRecipeCatalogEntry,
  listQueryRecipeCatalog,
} from "./query-recipes";
import { enrichWithRecency } from "./recipe-recency";
import { buildShowResult, findSymbolsByName } from "./show-engine";

export interface ResourcePayload {
  mimeType: string;
  text: string;
}

let schemaCache: ResourcePayload | undefined;
let schemaCatalogCache: SchemaCatalogRow[] | undefined;
let skillCache: ResourcePayload | undefined;
let skillFullCache: ResourcePayload | undefined;
const skillTopicCache = new Map<string, ResourcePayload>();
let ruleCache: ResourcePayload | undefined;
let mcpInstructionsCache: ResourcePayload | undefined;

export function _resetResourceCachesForTests(): void {
  schemaCache = undefined;
  schemaCatalogCache = undefined;
  skillCache = undefined;
  skillFullCache = undefined;
  skillTopicCache.clear();
  ruleCache = undefined;
  mcpInstructionsCache = undefined;
}

export function readResource(uri: string): ResourcePayload | undefined {
  if (uri === "codemap://recipes") return readRecipesCatalog();
  if (uri.startsWith("codemap://recipes/")) {
    const id = uri.slice("codemap://recipes/".length);
    return readOneRecipe(id);
  }
  if (uri === "codemap://schema") return readSchema();
  if (uri === "codemap://skill") return readSkill();
  if (uri === "codemap://skill/full") return readSkillFull();
  if (uri.startsWith("codemap://skill/")) {
    return readSkillTopic(uri.slice("codemap://skill/".length));
  }
  if (uri === "codemap://rule") return readRule();
  if (uri === "codemap://mcp-instructions") return readInstructions();
  if (uri.startsWith("codemap://files/")) {
    const path = decodeURIComponent(uri.slice("codemap://files/".length));
    return readFileResource(path);
  }
  if (uri.startsWith("codemap://symbols/")) {
    return readSymbolsResource(uri);
  }
  return undefined;
}

export async function readResourceGuarded(
  uri: string,
): Promise<ResourcePayload | undefined> {
  if (uri.startsWith("codemap://files/")) {
    return readFreshResource("codemap://files", uri);
  }
  if (uri.startsWith("codemap://symbols/")) {
    return readFreshResource("codemap://symbols", uri);
  }
  if (uri === "codemap://schema") {
    return withCompleteIndex("codemap://schema", () => readResource(uri), {
      anyCoverage: true,
    });
  }
  return readResource(uri);
}

function readFreshResource(
  label: string,
  uri: string,
): Promise<ResourcePayload | undefined> {
  return readFreshLookup(label, (freshness) => {
    const resource = readResource(uri);
    if (resource === undefined || !freshness?.warning) return resource;
    const payload: unknown = JSON.parse(resource.text);
    return {
      ...resource,
      text: JSON.stringify(withQueryFreshness(payload, freshness)),
    };
  });
}

interface ResourceEntry {
  uri: string;
  description: string;
}

export function listFixedResources(): ResourceEntry[] {
  return [
    {
      uri: "codemap://recipes",
      description:
        "Every recipe of this project: id, one sentence, params. One recipe with its SQL and what to know about its rows: `codemap://recipes/<id>`.",
    },
    {
      uri: "codemap://schema",
      description:
        "DDL of every table in the codemap index (default `.codemap/index.db`; cached after first read from sqlite_schema), and of the temporary table `hits`.",
    },
    {
      uri: "codemap://skill",
      description:
        "Topic index of the codemap skill: one line per topic with when to fetch it and how. Same text as `codemap skill`.",
    },
    {
      uri: "codemap://skill/full",
      description:
        "Full text of the assembled codemap skill. Same text as `codemap skill --full`.",
    },
    ...listSkillTopics().map((topic) => ({
      uri: `codemap://skill/${topic.id}`,
      description: `Codemap skill topic \`${topic.id}\`: ${topic.when}`,
    })),
    {
      uri: "codemap://rule",
      description:
        "Full text of the assembled codemap rule (always-on priming for agents in the indexed project).",
    },
    {
      uri: "codemap://mcp-instructions",
      description: "The text that the MCP server sends at the start.",
    },
  ];
}

export function listResources(): ResourceEntry[] {
  const out = [
    ...listFixedResources(),
    {
      uri: "codemap://files/{path}",
      description:
        "Per-file roll-up: symbols, imports, exports, coverage. Encode `{path}` URI-style. Reads live (no caching).",
    },
    {
      uri: "codemap://symbols/{name}",
      description:
        "Symbol lookup by exact name. Returns {matches, disambiguation?} envelope. Optional `?in=<path-prefix>` filter (mirrors `show --in`). Reads live (no caching).",
    },
  ];
  for (const entry of listQueryRecipeCatalog()) {
    out.push({
      uri: `codemap://recipes/${entry.id}`,
      description: entry.description,
    });
  }
  return out;
}

function readRecipesCatalog(): ResourcePayload {
  return {
    mimeType: "application/json",
    text: JSON.stringify(
      listQueryRecipeCatalog().map(({ id, description, params = [] }) => ({
        id,
        description,
        params: params.map(({ name, type, required, default: value }) => ({
          name,
          type,
          required,
          default: value,
        })),
      })),
    ),
  };
}

function readOneRecipe(id: string): ResourcePayload | undefined {
  const entry = getQueryRecipeCatalogEntry(id);
  if (entry === undefined) {
    const broken = brokenRecipeError(id);
    if (broken !== undefined) throw new RecipeError(broken);
    return undefined;
  }
  const [enriched] = enrichWithRecency([entry]);
  return {
    mimeType: "application/json",
    text: JSON.stringify(enriched),
  };
}

export interface SchemaCatalogRow {
  name: string;
  ddl: string;
}

function loadSchemaCatalogRows(db: CodemapDatabase): SchemaCatalogRow[] {
  const rows = db
    .query(
      "SELECT name, sql FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all() as { name: string; sql: string | null }[];
  return [
    ...rows
      .filter((r) => r.sql !== null)
      .map((r) => ({ name: r.name, ddl: r.sql! })),
    { name: "hits", ddl: HITS_DDL },
  ];
}

function readSchema(): ResourcePayload {
  if (schemaCache !== undefined) return schemaCache;
  const rows = buildSchemaCatalog();
  schemaCache = {
    mimeType: "application/json",
    text: JSON.stringify(rows),
  };
  return schemaCache;
}

function readSkill(): ResourcePayload {
  if (skillCache !== undefined) return skillCache;
  skillCache = {
    mimeType: "text/markdown",
    text: assembleSkillIndex(),
  };
  return skillCache;
}

function readSkillFull(): ResourcePayload {
  if (skillFullCache !== undefined) return skillFullCache;
  skillFullCache = {
    mimeType: "text/markdown",
    text: assembleAgentContent("skill"),
  };
  return skillFullCache;
}

function readSkillTopic(topic: string): ResourcePayload | undefined {
  const cached = skillTopicCache.get(topic);
  if (cached !== undefined) return cached;
  const text = assembleSkillTopic(topic);
  if (text === undefined) return undefined;
  const payload: ResourcePayload = { mimeType: "text/markdown", text };
  skillTopicCache.set(topic, payload);
  return payload;
}

function readRule(): ResourcePayload {
  if (ruleCache !== undefined) return ruleCache;
  ruleCache = {
    mimeType: "text/markdown",
    text: assembleAgentContent("rule"),
  };
  return ruleCache;
}

function readInstructions(): ResourcePayload {
  if (mcpInstructionsCache !== undefined) return mcpInstructionsCache;
  mcpInstructionsCache = {
    mimeType: "text/markdown",
    text: readMcpInstructions(),
  };
  return mcpInstructionsCache;
}

export function fileResourceUri(path: string): string {
  return `codemap://files/${encodeURIComponent(path)}`;
}

export function unknownFileResourceError(path: string): string {
  return `codemap: unknown file resource "${fileResourceUri(path)}".`;
}

export function symbolResourceUri(name: string, inPath?: string): string {
  const base = `codemap://symbols/${encodeURIComponent(name)}`;
  if (inPath !== undefined && inPath.length > 0) {
    return `${base}?in=${encodeURIComponent(inPath)}`;
  }
  return base;
}

export function unknownSymbolResourceError(
  name: string,
  inPath?: string,
): string {
  return `codemap: unknown symbol resource "${symbolResourceUri(name, inPath)}".`;
}

function normalizeIndexedPath(db: CodemapDatabase, path: string): string {
  return toProjectPath(getProjectRoot(), path, {
    knownPaths: indexedFileLookup(db),
  });
}

export function buildFileRollup(
  path: string,
): Record<string, unknown> | undefined {
  const db = openDb();
  try {
    return buildFileRollupPayload(db, normalizeIndexedPath(db, path));
  } finally {
    closeDb(db, { readonly: true });
  }
}

export function buildSchemaCatalog(): SchemaCatalogRow[] {
  if (schemaCatalogCache !== undefined) return schemaCatalogCache;
  const db = openDb();
  try {
    schemaCatalogCache = loadSchemaCatalogRows(db);
    return schemaCatalogCache;
  } finally {
    closeDb(db, { readonly: true });
  }
}

function buildFileRollupPayload(
  db: CodemapDatabase,
  path: string,
): Record<string, unknown> | undefined {
  const file = db
    .query("SELECT path, language, line_count FROM files WHERE path = ?")
    .get(path) as
    | { path: string; language: string; line_count: number }
    | null
    | undefined;
  if (file === undefined || file === null) return undefined;

  const symbols = db
    .query(
      `SELECT name, kind, line_start, line_end, signature, is_exported,
                is_default_export, parent_name, visibility, doc_comment
         FROM symbols
         WHERE file_path = ?
         ORDER BY line_start ASC`,
    )
    .all(path);

  const imports = db
    .query(
      `SELECT source, resolved_path, specifiers, is_type_only, line_number
         FROM imports
         WHERE file_path = ?
         ORDER BY line_number ASC`,
    )
    .all(path) as {
    source: string;
    resolved_path: string | null;
    specifiers: string;
    is_type_only: number;
    line_number: number;
  }[];

  const exports = db
    .query(
      `SELECT name, kind, is_default, re_export_source
         FROM exports
         WHERE file_path = ?
         ORDER BY name ASC`,
    )
    .all(path);

  const coverage = db
    .query(
      `SELECT name, line_start, coverage_pct, hit_statements, total_statements
         FROM coverage
         WHERE file_path = ?
         ORDER BY line_start ASC`,
    )
    .all(path) as {
    name: string;
    line_start: number;
    coverage_pct: number | null;
    hit_statements: number;
    total_statements: number;
  }[];

  const importsParsed = imports.map((i) => ({
    source: i.source,
    resolved_path: i.resolved_path,
    specifiers: safeParseSpecifiers(i.specifiers),
    is_type_only: i.is_type_only === 1,
    line_number: i.line_number,
  }));

  const measured = coverage.flatMap(({ name, coverage_pct }) =>
    coverage_pct === null ? [] : [{ name, coverage_pct }],
  );
  const measuredSymbols = measured.filter((c) => c.name !== MODULE_ROW).length;
  const avg =
    measured.length === 0
      ? null
      : Math.round(
          (measured.reduce((a, c) => a + c.coverage_pct, 0) / measured.length) *
            10,
        ) / 10;

  const payload = {
    path: file.path,
    language: file.language,
    line_count: file.line_count,
    symbols,
    imports: importsParsed,
    exports,
    coverage:
      coverage.length === 0
        ? null
        : {
            measured_symbols: measuredSymbols,
            avg_coverage_pct: avg,
            per_symbol: coverage,
          },
  };

  return payload;
}

function readFileResource(path: string): ResourcePayload | undefined {
  const db = openDb();
  try {
    const payload = buildFileRollupPayload(db, normalizeIndexedPath(db, path));
    if (payload === undefined) return undefined;
    return {
      mimeType: "application/json",
      text: JSON.stringify(payload),
    };
  } finally {
    closeDb(db, { readonly: true });
  }
}

export function buildSymbolLookup(
  name: string,
  inPath?: string,
): Record<string, unknown> | undefined {
  if (name.length === 0) return undefined;
  const db = openDb();
  try {
    const matches = findSymbolsByName(db, {
      name,
      inPath:
        inPath !== undefined && inPath.length > 0
          ? normalizeIndexedPath(db, inPath)
          : inPath,
    });
    return buildShowResult(matches) as unknown as Record<string, unknown>;
  } finally {
    closeDb(db, { readonly: true });
  }
}

export function decodeEscapes(value: string): string {
  return value.replace(/(?:%[0-9a-f]{2})+/gi, (escapes) => {
    try {
      return decodeURIComponent(escapes);
    } catch {
      return escapes;
    }
  });
}

function readSymbolsResource(uri: string): ResourcePayload | undefined {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return undefined;
  }
  const name = decodeEscapes(parsed.pathname.replace(/^\//, ""));
  if (name.length === 0) return undefined;

  let inPath: string | undefined;
  const query = parsed.search.startsWith("?")
    ? parsed.search.slice(1)
    : parsed.search;
  for (const part of query.split("&")) {
    const eq = part.indexOf("=");
    const key = eq < 0 ? part : part.slice(0, eq);
    if (key === "in") {
      inPath = decodeEscapes(eq < 0 ? "" : part.slice(eq + 1));
      break;
    }
  }
  const payload = buildSymbolLookup(name, inPath);
  if (payload === undefined) return undefined;

  return {
    mimeType: "application/json",
    text: JSON.stringify(payload),
  };
}

function safeParseSpecifiers(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}
