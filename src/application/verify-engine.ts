import { getAllFileHashes, SCHEMA_VERSION } from "../db";
import {
  buildDecisionSurface,
  DECISION_SURFACE_VERSION,
  readDecisionSurface,
  readIndexRevision,
} from "./decision-surface";
import type { DecisionSurfaceDocument } from "./decision-surface";
import { hydrateEditRows } from "./edit-rows";
import { withQueryRows } from "./index-engine";
import type { QueryBindValue } from "./query-engine";
import { getQueryRecipeParams } from "./query-recipes";
import { resolveRecipeParams } from "./recipe-params";

/**
 * `codemap verify` engine — checks citations against a decision surface and the
 * current index.
 *
 * Contract: [`.agents`/architecture → decision surface](../../docs/architecture.md#decision-surface-signal-ids-and-evidence-hashes).
 * Spec: [#324](https://github.com/stainless-code/codemap/issues/324) (parent),
 * [#338](https://github.com/stainless-code/codemap/issues/338) (this slice).
 *
 * The surface (#337) already carries everything a re-run needs: the recipe, its
 * verbatim SQL, the normalised params, the declared identity and each row's
 * `signal_id` / `evidence_hash`. Verify therefore hashes nothing of its own —
 * it re-runs the recorded statement through {@link buildDecisionSurface} and
 * compares `evidence_hash` values, so surface and verification can never drift
 * apart.
 *
 * Three states, as the spec defines them:
 *
 * - `valid` — the row is present and its evidence hash is unchanged.
 * - `stale` — the row is present but its evidence changed (an edit, a move).
 * - `unknown` — the id is not in the surface, or the re-run no longer returns
 *   it. {@link VerifiedCitation.reason} separates the three: `not-in-surface`
 *   catches invented ids, `missing` catches rows that disappeared, and
 *   `malformed` catches a broken `sig_` token in scanned text that looks
 *   like an id but is not one.
 */

/** Citation verdicts. Anything other than `valid` fails the run. */
export const CITATION_STATUSES = ["valid", "stale", "unknown"] as const;
export type CitationStatus = (typeof CITATION_STATUSES)[number];

/** Why an `unknown` citation could not be anchored. */
export type CitationUnknownReason = "not-in-surface" | "missing" | "malformed";

/** One citation and where it was written. */
export interface CitedSignal {
  signal_id: string;
  /** `true` when the cited token looks like a `signal_id` but is not one (scanned text only). */
  malformed?: boolean;
  /** Where the id was cited from: `--cite` (CLI) or `cite` (tool), `text`, or the `--doc` path; deduped, order preserved. */
  sources: string[];
}

/** One citation after verification. */
export interface VerifiedCitation {
  signal_id: string;
  status: CitationStatus;
  /** Present only for `unknown`. */
  reason?: CitationUnknownReason;
  /** The surface row's recipe id (`null` for ad-hoc SQL), when it was in the surface. */
  recipe_id?: string | null;
  /** The surface row's `row_key`, when it was in the surface. */
  row_key?: string;
  /** Where the id was cited from. */
  sources: string[];
}

export interface VerifyCounts {
  total: number;
  valid: number;
  stale: number;
  unknown: number;
}

/** The `--json` payload — stable, greppable, CI-checkable. */
export interface VerifyReport {
  surface: string;
  surface_version: number;
  /** `true` when every citation is `valid`. */
  ok: boolean;
  counts: VerifyCounts;
  citations: VerifiedCitation[];
}

/**
 * A citation token is a `signal_id` as it appears in prose or a review:
 * `sig_` plus exactly 32 lowercase hex chars. Markdown needs no special format —
 * `` `sig_…` ``, `[codemap:sig_…]` and a bare id all scan the same.
 *
 * A broken id in scanned text — a truncated, lengthened or uppercased id, or
 * one with a character changed — is reported `unknown` with reason
 * `malformed` instead of being skipped, as far as it can be told from a word.
 * "Looks like an id" is `sig_` (any case) at a word boundary, then 8
 * or more hex characters, or 16 or more characters that are almost all hex.
 * Ordinary words (`sig_handler`, `sig_verify256`) are not reported. `--cite` /
 * `cite` keep their error for a malformed id instead — only scanned text
 * reports one as a verdict.
 */
const CITATION_TOKEN = /(?<![0-9A-Za-z]|[0-9A-Za-z]_)sig_\w{8,}/gi;

/** A valid `signal_id`: `sig_` plus exactly 32 lowercase hex. */
const VALID_SIGNAL_ID = /^sig_[0-9a-f]{32}$/;

/** `true` when `fragment` (after `sig_`) reads like a broken id, not a word. */
function isIdLikeFragment(fragment: string): boolean {
  const hex = fragment.replace(/[^0-9a-f]/gi, "").length;
  if (hex === fragment.length) return hex >= 8;
  return fragment.length >= 16 && hex / fragment.length >= 0.9;
}

/** One `sig_` token scanned out of text, marked when it is not a valid id. */
export interface ScannedCitation {
  signal_id: string;
  /** `true` when the token looks like an id but is not one. */
  malformed: boolean;
}

/**
 * Every id-like `sig_` token in `text`, deduped, in first-appearance order.
 * Valid ids carry `malformed: false`; broken ones carry `malformed: true`
 * for {@link classifyCitations} to report.
 */
export function parseCitationTokens(text: string): ScannedCitation[] {
  const seen = new Set<string>();
  const tokens: ScannedCitation[] = [];
  for (const match of text.matchAll(CITATION_TOKEN)) {
    let end = match[0].length;
    // Trailing underscores close Markdown emphasis, except in inline code.
    if (text[match.index + end] !== "`") {
      while (match[0][end - 1] === "_") end--;
    }
    const token = match[0].slice(0, end);
    if (seen.has(token)) continue;
    seen.add(token);
    const malformed = !VALID_SIGNAL_ID.test(token);
    if (malformed && !isIdLikeFragment(token.slice(4))) continue;
    tokens.push({ signal_id: token, malformed });
  }
  return tokens;
}

/** Every valid `signal_id` in `text`, deduped, in first-appearance order. */
export function parseCitationIds(text: string): string[] {
  return parseCitationTokens(text)
    .filter((token) => !token.malformed)
    .map((token) => token.signal_id);
}

/**
 * Merge citations from every input into one entry per id, keeping the order
 * they were first cited and every source that mentioned them.
 */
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

/** Sorted evidence hashes for one `signal_id`, copied so inputs stay unmutated. */
function sortedHashes(hashes: Iterable<string>): string[] {
  return [...hashes].sort();
}

/** Group surface rows by `signal_id`, keeping every row's evidence hash. */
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

/**
 * Classify every citation against the surface and the re-run's evidence map.
 * Pure: no I/O, no DB — the re-run happens in {@link rerunSurfaceRows}.
 *
 * Several rows may share one `signal_id` (rows that differ only outside the
 * identity columns), so both sides compare the sorted collection of evidence
 * hashes under each id — a reordered but unchanged replay stays `valid`,
 * while a changed member of the collection is `stale`.
 */
export function classifyCitations(opts: {
  surface: DecisionSurfaceDocument;
  /** `signal_id` → current `evidence_hash` values, from the re-run. */
  current: ReadonlyMap<string, readonly string[]>;
  cited: readonly CitedSignal[];
}): VerifiedCitation[] {
  const surfaceRows = surfaceEvidenceById(opts.surface);
  return opts.cited.map((citation) => {
    // A broken token in scanned text is unknown before any surface lookup:
    // it can never anchor, and must fail the run rather than be skipped.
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

/** Element-wise equality of two already-sorted hash collections. */
function sameHashes(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((hash, i) => hash === b[i]);
}

/** Counts + the `ok` flag — the report without its citations. */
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

/**
 * `0` when every citation is `valid`, `1` when any is `stale` or `unknown`.
 * Usage and config errors are `2` — see `cmd-verify.ts`.
 */
export function citationExitCode(report: VerifyReport): 0 | 1 {
  return report.ok ? 0 : 1;
}

/**
 * Load a surface for verification: JSON read (version-checked by
 * {@link readDecisionSurface}) plus the checks only a consumer needs. Returns
 * the parsed document, or throws with the reason a caller should report as a
 * usage/config error.
 */
export function loadSurfaceForVerify(path: string): DecisionSurfaceDocument {
  let surface: DecisionSurfaceDocument;
  try {
    surface = readDecisionSurface(path);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // `readDecisionSurface` already speaks in `codemap:` terms for version
    // problems; only a filesystem / JSON failure needs the verb added.
    if (message.startsWith("codemap")) throw err;
    throw new Error(
      `codemap verify: cannot read decision surface "${path}": ${message}`,
    );
  }
  const problem = validateSurfaceForVerify(surface);
  if (problem !== null) throw new Error(problem);
  return surface;
}

/** Text for a version that came from JSON; `String()` can throw on objects. */
export function describeVersion(version: unknown): string {
  return typeof version === "object" && version !== null
    ? "(not a number)"
    : String(version);
}

/**
 * Shape + index-schema checks. A surface written by a build with a different
 * `SCHEMA_VERSION` cannot be re-run meaningfully: column sets and identity
 * columns may have moved, so the comparison would report false stales. That is
 * a config error, never a citation verdict — regenerate the surface.
 */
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

/** One surface row with the shape verify reads (`signal_id` + evidence). */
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
  | { ok: true; values: QueryBindValue[] }
  | { ok: false; error: string };

/**
 * The parameter order a surface records for its replay, if it carries one.
 *
 * Every surface written by `codemap query --surface` records a `param_order`
 * array naming every declared param in the order `?` placeholders were bound
 * when the surface was written. It is still read defensively — a surface
 * written by a build before the field existed (or hand-cut) may lack it —
 * and any shape other than an exact permutation of the declared names is a
 * config error, never a guess.
 */
function readRecordedParamOrder(surface: DecisionSurfaceDocument): unknown {
  return (surface as { param_order?: unknown }).param_order;
}

/** `true` when `value` is an array of strings naming each declared param once. */
function isPermutationOf(value: unknown, names: readonly string[]): boolean {
  if (!Array.isArray(value)) return false;
  if (value.length !== names.length) return false;
  if (!value.every((item): item is string => typeof item === "string")) {
    return false;
  }
  const declared = new Set(names);
  const seen = new Set<string>();
  for (const name of value) {
    if (!declared.has(name) || seen.has(name)) return false;
    seen.add(name);
  }
  return true;
}

/**
 * Bind values for the surface's recorded params, in the order the recorded
 * SQL's `?` placeholders were bound when the surface was written.
 *
 * The surface stores params by name, not position. A surface that records
 * its `param_order` replays in that order even if the recipe's declaration
 * has since been reordered. A surface without `param_order` can still be
 * replayed when the order cannot matter (zero or one declared param); for
 * two or more it must be refused — binding in the current declaration order
 * could silently swap values, turning an unchanged citation `unknown`. A
 * param the recipe no longer declares, a required param that vanished, or
 * params recorded for ad-hoc SQL (no declaration at all) equally means the
 * surface cannot be re-run as written — a config error (`exit 2`), never a
 * citation verdict.
 */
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
    if (!isPermutationOf(recordedOrder, names)) {
      return {
        ok: false,
        error: `codemap verify: the surface's recorded parameter order (${JSON.stringify(recordedOrder)}) does not match recipe "${recipeId}"'s declared params (${names.join(", ")}), so the recorded statement cannot be bound safely. Regenerate it with \`codemap query --surface\`.`,
      };
    }
    const order = recordedOrder as string[];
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
  return { ok: true, values: resolved.values };
}

/** A `--cite` value must be exactly one `signal_id` — no prose, no partial. */
export const VERIFY_SIGNAL_ID = /^sig_[0-9a-f]{32}$/;

/** The CLI error when verify runs with nothing to check. */
export const VERIFY_NO_INPUT_ERROR =
  "codemap verify: nothing to check. Pass --cite <signal_id> and/or --doc <path>.";

/** The CLI error when scanned text holds no citation token. */
export const VERIFY_NO_TOKENS_ERROR =
  "codemap verify: no citation tokens found. Pass --cite <signal_id>, or cite findings in the --doc with their `sig_` id.";

/** The `verify` tool error when called with nothing to check. */
export const VERIFY_TOOL_NO_INPUT_ERROR =
  "codemap verify: nothing to check. Pass `cite` and/or `text` to check.";

/** The `verify` tool error when scanned text holds no citation token. */
export const VERIFY_TOOL_NO_TOKENS_ERROR =
  "codemap verify: no citation tokens found. Pass `cite`, or cite findings in `text` with their `sig_` id.";

/**
 * The error for one malformed citation value, or `null` when it is a
 * `signal_id`. The CLI keeps its `--cite` spelling; the `verify` tool
 * names its `cite` input instead (issue #339).
 */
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

/**
 * Collect cited ids from inline inputs: `cite` values verbatim (each
 * `signal_id`-validated) plus every id-like `sig_` token scanned out of
 * `text` the way the CLI scans a `--doc` (source `text`) — a broken token
 * is carried as `malformed` for {@link classifyCitations} to report, never
 * skipped. The MCP/HTTP `verify` tool
 * only; the CLI's `--doc` file reading stays in `cmd-verify.ts` and feeds
 * {@link collectCitations} directly. Errors name the tool's inputs (`cite` /
 * `text`), never the CLI's flags (issue #339).
 */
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

/**
 * Verify citations against a surface: re-run the surface's statement on the
 * current index, classify each citation, and build the report. One
 * implementation for `codemap verify` and the MCP/HTTP `verify` tool
 * (issue #339) — `label` becomes the report's `surface` field (the CLI
 * passes the artifact path; the tools leave it `""` — no file exists over
 * MCP/HTTP, parent spec #324).
 */
export function verifySurface(opts: {
  surface: DecisionSurfaceDocument;
  cited: readonly CitedSignal[];
  /** `git rev-parse HEAD`; callers pass it so the engine stays git-agnostic. */
  commit: string;
  /** What the report records in `surface`. */
  label: string;
}): VerifySurfaceResult {
  const rerun = rerunSurfaceRows({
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

/**
 * Re-run the surface's statement with its recorded params against the current
 * index, read-only, and return `signal_id` → sorted `evidence_hash` values
 * for the rows it returns today (several rows can share one id). Hashes come
 * from {@link buildDecisionSurface}, the same builder `--surface` writes with.
 */
export function rerunSurfaceRows(opts: {
  surface: DecisionSurfaceDocument;
  /** `git rev-parse HEAD`; callers pass it so the engine stays git-agnostic. */
  commit: string;
}): RerunSurfaceRowsResult {
  const binds = resolveSurfaceBinds(opts.surface);
  if (!binds.ok) return binds;
  try {
    const doc = withQueryRows(
      opts.surface.recipe.sql,
      binds.values,
      (rows, db) =>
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
