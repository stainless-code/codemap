import { getAllFileHashes, SCHEMA_VERSION } from "../db";
import {
  buildDecisionSurface,
  DECISION_SURFACE_VERSION,
  readDecisionSurface,
  readIndexRevision,
} from "./decision-surface";
import type { DecisionSurfaceDocument } from "./decision-surface";
import { hydrateEditRows } from "./edit-rows";
import { findHitsOfRecipe, withHits } from "./hits-table";
import { withQueryRows } from "./index-engine";
import type { QueryBindValue } from "./query-engine";
import { getQueryRecipeParams } from "./query-recipes";
import { resolveRecipeParams } from "./recipe-params";
import type { RecipeParam } from "./recipes-loader";

/**
 * Contract: [`.agents`/architecture → decision surface](../../docs/architecture.md#decision-surface-signal-ids-and-evidence-hashes).
 * Spec: [#324](https://github.com/stainless-code/codemap/issues/324) (parent),
 * [#338](https://github.com/stainless-code/codemap/issues/338) (this slice).
 *
 * Verify therefore hashes nothing of its own — it re-runs the recorded
 * statement through {@link buildDecisionSurface} and compares
 * `evidence_hash` values, so surface and verification can never drift
 * apart.
 */

export const CITATION_STATUSES = ["valid", "stale", "unknown"] as const;
export type CitationStatus = (typeof CITATION_STATUSES)[number];

export type CitationUnknownReason = "not-in-surface" | "missing" | "malformed";

export interface CitedSignal {
  signal_id: string;
  malformed?: boolean;
  sources: string[];
}

export interface VerifiedCitation {
  signal_id: string;
  status: CitationStatus;
  reason?: CitationUnknownReason;
  recipe_id?: string | null;
  row_key?: string;
  sources: string[];
}

export interface VerifyCounts {
  total: number;
  valid: number;
  stale: number;
  unknown: number;
}

export interface VerifyReport {
  surface: string;
  surface_version: number;
  ok: boolean;
  counts: VerifyCounts;
  citations: VerifiedCitation[];
}

const CITATION_TOKEN = /(?<![0-9A-Za-z]|[0-9A-Za-z]_)sig_\w{8,}/gi;

function isIdLikeFragment(fragment: string): boolean {
  const hex = fragment.replace(/[^0-9a-f]/gi, "").length;
  if (hex === fragment.length) return hex >= 8;
  return fragment.length >= 16 && hex / fragment.length >= 0.9;
}

export interface ScannedCitation {
  signal_id: string;
  malformed: boolean;
}

export function parseCitationTokens(text: string): ScannedCitation[] {
  const seen = new Set<string>();
  const tokens: ScannedCitation[] = [];
  for (const match of text.matchAll(CITATION_TOKEN)) {
    let end = match[0].length;
    if (text[match.index + end] !== "`") {
      while (match[0][end - 1] === "_") end--;
    }
    const token = match[0].slice(0, end);
    if (seen.has(token)) continue;
    seen.add(token);
    const malformed = !VERIFY_SIGNAL_ID.test(token);
    if (malformed && !isIdLikeFragment(token.slice(4))) continue;
    tokens.push({ signal_id: token, malformed });
  }
  return tokens;
}

export function parseCitationIds(text: string): string[] {
  return parseCitationTokens(text)
    .filter((token) => !token.malformed)
    .map((token) => token.signal_id);
}

export function collectCitations(
  entries: readonly {
    signal_id: string;
    source: string;
    malformed?: boolean;
  }[],
): CitedSignal[] {
  const byId = new Map<string, CitedSignal>();
  for (const entry of entries) {
    const existing = byId.get(entry.signal_id);
    if (existing === undefined) {
      byId.set(entry.signal_id, {
        signal_id: entry.signal_id,
        ...(entry.malformed === true ? { malformed: true } : {}),
        sources: [entry.source],
      });
      continue;
    }
    if (!existing.sources.includes(entry.source)) {
      existing.sources.push(entry.source);
    }
  }
  return [...byId.values()];
}

function sortedHashes(hashes: Iterable<string>): string[] {
  return [...hashes].sort();
}

function surfaceEvidenceById(
  surface: DecisionSurfaceDocument,
): Map<string, { row_key: string; hashes: string[] }> {
  const byId = new Map<string, { row_key: string; hashes: string[] }>();
  for (const row of surface.rows) {
    const entry = byId.get(row.signal_id);
    if (entry === undefined) {
      byId.set(row.signal_id, {
        row_key: row.row_key,
        hashes: [row.evidence_hash],
      });
      continue;
    }
    entry.hashes.push(row.evidence_hash);
  }
  for (const entry of byId.values()) entry.hashes = sortedHashes(entry.hashes);
  return byId;
}

export function classifyCitations(opts: {
  surface: DecisionSurfaceDocument;
  current: ReadonlyMap<string, readonly string[]>;
  cited: readonly CitedSignal[];
}): VerifiedCitation[] {
  const surfaceRows = surfaceEvidenceById(opts.surface);
  return opts.cited.map((citation) => {
    if (citation.malformed === true) {
      return {
        signal_id: citation.signal_id,
        status: "unknown",
        reason: "malformed",
        sources: [...citation.sources],
      };
    }
    const row = surfaceRows.get(citation.signal_id);
    if (row === undefined) {
      return {
        signal_id: citation.signal_id,
        status: "unknown",
        reason: "not-in-surface",
        sources: [...citation.sources],
      };
    }
    const anchor = {
      recipe_id: opts.surface.recipe.id,
      row_key: row.row_key,
      sources: [...citation.sources],
    };
    const currentHashes = opts.current.get(citation.signal_id);
    if (currentHashes === undefined) {
      return {
        signal_id: citation.signal_id,
        status: "unknown",
        reason: "missing",
        ...anchor,
      };
    }
    return {
      signal_id: citation.signal_id,
      status: sameHashes(row.hashes, sortedHashes(currentHashes))
        ? "valid"
        : "stale",
      ...anchor,
    };
  });
}

function sameHashes(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((hash, i) => hash === b[i]);
}

export function buildVerifyReport(opts: {
  surface: string;
  surface_version: number;
  citations: readonly VerifiedCitation[];
}): VerifyReport {
  const counts: VerifyCounts = {
    total: opts.citations.length,
    valid: 0,
    stale: 0,
    unknown: 0,
  };
  for (const citation of opts.citations) counts[citation.status]++;
  return {
    surface: opts.surface,
    surface_version: opts.surface_version,
    ok: counts.stale === 0 && counts.unknown === 0,
    counts,
    citations: [...opts.citations],
  };
}

export function citationExitCode(report: VerifyReport): 0 | 1 {
  return report.ok ? 0 : 1;
}

export function loadSurfaceForVerify(path: string): DecisionSurfaceDocument {
  let surface: DecisionSurfaceDocument;
  try {
    surface = readDecisionSurface(path);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.startsWith("codemap")) throw err;
    throw new Error(
      `codemap verify: cannot read decision surface "${path}": ${message}`,
    );
  }
  const problem = validateSurfaceForVerify(surface);
  if (problem !== null) throw new Error(problem);
  return surface;
}

export function describeVersion(version: unknown): string {
  return typeof version === "object" && version !== null
    ? "(not a number)"
    : String(version);
}

export function validateSurfaceForVerify(
  surface: DecisionSurfaceDocument,
): string | null {
  if (surface.version !== DECISION_SURFACE_VERSION) {
    return `codemap verify: decision surface version ${describeVersion(surface.version)} is not ${DECISION_SURFACE_VERSION}. Regenerate it with \`codemap query --surface\`.`;
  }
  if (
    typeof surface.recipe !== "object" ||
    surface.recipe === null ||
    Array.isArray(surface.recipe)
  ) {
    return "codemap verify: decision surface has no `recipe`.";
  }
  if (typeof surface.recipe.id !== "string" && surface.recipe.id !== null) {
    return "codemap verify: decision surface has no valid `recipe.id` (expected a string recipe id, or `null` for ad-hoc SQL).";
  }
  if (
    typeof surface.recipe.sql !== "string" ||
    surface.recipe.sql.trim() === ""
  ) {
    return "codemap verify: decision surface has no `recipe.sql` to re-run.";
  }
  if (
    surface.recipe.identity !== undefined &&
    surface.recipe.identity !== null
  ) {
    const identity = surface.recipe.identity as unknown;
    if (
      !Array.isArray(identity) ||
      !identity.every((name) => typeof name === "string")
    ) {
      return "codemap verify: decision surface `recipe.identity` must be null or an array of column names.";
    }
  }
  if (!Array.isArray(surface.rows)) {
    return "codemap verify: decision surface has no `rows` array.";
  }
  for (const [index, row] of surface.rows.entries()) {
    if (!isValidSurfaceRow(row)) {
      return `codemap verify: decision surface row ${index} is malformed (expected an object with string \`signal_id\`, \`evidence_hash\` and \`row_key\`, a \`row\` object and a \`files\` array).`;
    }
  }
  if (
    typeof surface.params !== "object" ||
    surface.params === null ||
    Array.isArray(surface.params) ||
    !Object.values(surface.params).every((value) => typeof value === "string")
  ) {
    return "codemap verify: decision surface `params` must be an object mapping parameter names to strings.";
  }
  const paramOrder = readRecordedParamOrder(surface);
  if (
    paramOrder !== undefined &&
    (!Array.isArray(paramOrder) ||
      !paramOrder.every((name) => typeof name === "string"))
  ) {
    return "codemap verify: decision surface `param_order` must be an array of parameter names.";
  }
  const schemaVersion = surface.index?.schema_version;
  if (schemaVersion !== SCHEMA_VERSION) {
    return `codemap verify: decision surface was written for index schema ${describeVersion(schemaVersion)}, this build uses ${SCHEMA_VERSION}. Regenerate it with \`codemap query --surface\`.`;
  }
  return null;
}

function isValidSurfaceRow(row: unknown): boolean {
  if (typeof row !== "object" || row === null || Array.isArray(row)) {
    return false;
  }
  const record = row as Record<string, unknown>;
  if (typeof record.signal_id !== "string") return false;
  if (typeof record.evidence_hash !== "string") return false;
  if (typeof record.row_key !== "string") return false;
  if (
    typeof record.row !== "object" ||
    record.row === null ||
    Array.isArray(record.row)
  ) {
    return false;
  }
  if (!Array.isArray(record.files)) return false;
  return record.files.every(
    (file) =>
      typeof file === "object" &&
      file !== null &&
      !Array.isArray(file) &&
      typeof (file as Record<string, unknown>).path === "string" &&
      ((file as Record<string, unknown>).content_hash === null ||
        typeof (file as Record<string, unknown>).content_hash === "string"),
  );
}

export type ResolvedSurfaceBinds =
  | {
      ok: true;
      params?: readonly RecipeParam[];
      values: QueryBindValue[];
    }
  | { ok: false; error: string };

function readRecordedParamOrder(surface: DecisionSurfaceDocument): unknown {
  return (surface as { param_order?: unknown }).param_order;
}

function permutationOf(
  value: unknown,
  names: readonly string[],
): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  if (value.length !== names.length) return undefined;
  if (!value.every((item): item is string => typeof item === "string")) {
    return undefined;
  }
  const declared = new Set(names);
  const seen = new Set<string>();
  for (const name of value) {
    if (!declared.has(name) || seen.has(name)) return undefined;
    seen.add(name);
  }
  return value;
}

export function resolveSurfaceBinds(
  surface: DecisionSurfaceDocument,
): ResolvedSurfaceBinds {
  const recorded = Object.keys(surface.params);
  const recipeId = surface.recipe.id;
  if (recipeId === null) {
    if (recorded.length > 0) {
      return {
        ok: false,
        error: `codemap verify: the surface records params (${recorded.join(", ")}) for ad-hoc SQL, which has no declared params to bind them to. Regenerate it with \`codemap query --surface\`.`,
      };
    }
    return { ok: true, values: [] };
  }

  const declared = getQueryRecipeParams(recipeId);
  if (declared === undefined) {
    if (recorded.length > 0) {
      return {
        ok: false,
        error: `codemap verify: recipe "${recipeId}" is not available (or declares no params), so the surface's params (${recorded.join(", ")}) cannot be bound. Regenerate it with \`codemap query --surface\`.`,
      };
    }
    return { ok: true, values: [] };
  }

  let ordered = declared;
  const recordedOrder = readRecordedParamOrder(surface);
  if (recordedOrder !== undefined) {
    const names = declared.map((param) => param.name);
    const order = permutationOf(recordedOrder, names);
    if (order === undefined) {
      return {
        ok: false,
        error: `codemap verify: the surface's recorded parameter order (${JSON.stringify(recordedOrder)}) does not match recipe "${recipeId}"'s declared params (${names.join(", ")}), so the recorded statement cannot be bound safely. Regenerate it with \`codemap query --surface\`.`,
      };
    }
    const byName = new Map(declared.map((param) => [param.name, param]));
    ordered = order.map((name) => byName.get(name)!);
  } else if (declared.length > 1) {
    return {
      ok: false,
      error: `codemap verify: the surface does not record a parameter order for recipe "${recipeId}", which declares ${declared.length} params (${declared.map((param) => param.name).join(", ")}), so the recorded statement cannot be rebound safely (its placeholder order is unknown). Regenerate it with \`codemap query --surface\`.`,
    };
  }

  const resolved = resolveRecipeParams({
    recipeId,
    declared: ordered,
    provided: surface.params,
  });
  if (!resolved.ok) {
    return {
      ok: false,
      error: `codemap verify: the surface's params do not match recipe "${recipeId}": ${resolved.error}`,
    };
  }
  return { ok: true, params: ordered, values: resolved.values };
}

export const VERIFY_SIGNAL_ID = /^sig_[0-9a-f]{32}$/;

export const VERIFY_NO_INPUT_ERROR =
  "codemap verify: nothing to check. Pass --cite <signal_id> and/or --doc <path>.";

export const VERIFY_NO_TOKENS_ERROR =
  "codemap verify: no citation tokens found. Pass --cite <signal_id>, or cite findings in the --doc with their `sig_` id.";

export const VERIFY_TOOL_NO_INPUT_ERROR =
  "codemap verify: nothing to check. Pass `cite` and/or `text` to check.";

export const VERIFY_TOOL_NO_TOKENS_ERROR =
  "codemap verify: no citation tokens found. Pass `cite`, or cite findings in `text` with their `sig_` id.";

export function signalIdError(
  cite: string,
  opts?: { tool?: boolean },
): string | null {
  if (VERIFY_SIGNAL_ID.test(cite)) return null;
  if (opts?.tool === true) {
    return `codemap verify: cite "${cite}" is not a signal_id. Cite the \`sig_\` id exactly as the surface records it.`;
  }
  return `codemap verify: --cite "${cite}" is not a signal_id. Cite the \`sig_\` id exactly as the surface records it.`;
}

export type CollectCitationsResult =
  | { ok: true; cited: CitedSignal[] }
  | { ok: false; error: string };

export function collectInlineCitations(opts: {
  cite?: readonly string[] | undefined;
  text?: string | undefined;
}): CollectCitationsResult {
  const cites = opts.cite ?? [];
  const text = opts.text;
  if (cites.length === 0 && text === undefined) {
    return { ok: false, error: VERIFY_TOOL_NO_INPUT_ERROR };
  }
  const entries: {
    signal_id: string;
    source: string;
    malformed?: boolean;
  }[] = [];
  for (const cite of cites) {
    const problem = signalIdError(cite, { tool: true });
    if (problem !== null) return { ok: false, error: problem };
    entries.push({ signal_id: cite, source: "cite" });
  }
  if (text !== undefined) {
    for (const token of parseCitationTokens(text)) {
      entries.push({
        signal_id: token.signal_id,
        source: "text",
        malformed: token.malformed,
      });
    }
  }
  const cited = collectCitations(entries);
  if (cited.length === 0) {
    return { ok: false, error: VERIFY_TOOL_NO_TOKENS_ERROR };
  }
  return { ok: true, cited };
}

export type VerifySurfaceResult =
  | { ok: true; report: VerifyReport }
  | { ok: false; error: string };

export async function verifySurface(opts: {
  surface: DecisionSurfaceDocument;
  cited: readonly CitedSignal[];
  commit: string;
  label: string;
}): Promise<VerifySurfaceResult> {
  const rerun = await rerunSurfaceRows({
    surface: opts.surface,
    commit: opts.commit,
  });
  if (!rerun.ok) return { ok: false, error: rerun.error };
  return {
    ok: true,
    report: buildVerifyReport({
      surface: opts.label,
      surface_version: opts.surface.version,
      citations: classifyCitations({
        surface: opts.surface,
        current: rerun.evidence,
        cited: opts.cited,
      }),
    }),
  };
}

export type RerunSurfaceRowsResult =
  | {
      ok: true;
      evidence: Map<string, readonly string[]>;
      row_count: number;
    }
  | { ok: false; error: string };

export async function rerunSurfaceRows(opts: {
  surface: DecisionSurfaceDocument;
  commit: string;
}): Promise<RerunSurfaceRowsResult> {
  const binds = resolveSurfaceBinds(opts.surface);
  if (!binds.ok) return binds;
  try {
    const hits = await findHitsOfRecipe({
      sql: opts.surface.recipe.sql,
      params: binds.params,
      bindValues: binds.values,
    });
    const doc = withHits(hits, () =>
      withQueryRows(opts.surface.recipe.sql, binds.values, (rows, db) =>
        buildDecisionSurface({
          recipeId: opts.surface.recipe.id,
          sql: opts.surface.recipe.sql,
          identity: opts.surface.recipe.identity ?? undefined,
          params: opts.surface.params,
          param_order: opts.surface.param_order ?? [],
          rows: hydrateEditRows(rows, db, {
            recipeId: opts.surface.recipe.id,
          }),
          fileHashes: getAllFileHashes(db),
          index: readIndexRevision(db, opts.commit),
        }),
      ),
    );
    const evidence = new Map<string, string[]>();
    for (const row of doc.rows) {
      const hashes = evidence.get(row.signal_id) ?? [];
      hashes.push(row.evidence_hash);
      evidence.set(row.signal_id, hashes);
    }
    for (const hashes of evidence.values()) hashes.sort();
    return { ok: true, evidence, row_count: doc.rows.length };
  } catch (err) {
    return {
      ok: false,
      error: `codemap verify: re-running the surface's recipe failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
