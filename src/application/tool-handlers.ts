/**
 * Pure transport-agnostic tool handlers — every codemap MCP tool's body
 * extracted so HTTP (`codemap serve`) can dispatch to the
 * exact same logic without depending on the MCP SDK.
 *
 * Contract: each handler takes the args object the MCP `inputSchema`
 * validates and returns a {@link ToolResult}. The MCP wrapper translates
 * `ToolResult` into `{content: [{type, text}]} / isError` envelopes; the
 * HTTP wrapper translates the same `ToolResult` into `(status, body)` with
 * a `Content-Type` derived from `format`.
 *
 * Handlers never throw — caught errors map to `{ok: false, error}`.
 *
 * Schemas (`*Schema`) are exported for both transports to reuse:
 *   - MCP wrapper passes them to `server.registerTool(...)`'s `inputSchema`.
 *   - HTTP wrapper uses them to validate request bodies before dispatch.
 */

import { existsSync } from "node:fs";

import { z } from "zod";

import type { GateConfig } from "../config";
import {
  closeDb,
  createSchema,
  deleteQueryBaseline,
  EPHEMERAL_NO_AUTO_INDEX_MESSAGE,
  listQueryBaselines,
  openDb,
  openReadonlyDb,
  upsertQueryBaseline,
} from "../db";
import { getFilesChangedSince } from "../git-changed";
import type { GroupByMode } from "../group-by";
import { GROUP_BY_MODES } from "../group-by";
import { getCodemapConfig, getProjectRoot, isEphemeralMode } from "../runtime";
import {
  affectedMaxDepth,
  executeAffectedTests,
  joinChangedPaths,
  resolveAffectedChangedPaths,
  summarizeAffected,
} from "./affected-engine";
import type { AffectedSummary } from "./affected-engine";
import type { ApplyJsonPayload } from "./apply-engine";
import { applyRowSchema, applyRowsArraySchema } from "./apply-row-schema";
import {
  ApplyRunError,
  gitCommitAfterApplyIfEligible,
  runApplyFromDiffText,
  runApplyFromRecipe,
  runApplyFromRows,
  runApplyUntilEmpty,
} from "./apply-run";
import {
  collapseAuditEnvelopeForSummary,
  makeWorktreeReindex,
  resolveAuditBaselines,
  runAudit,
  runAuditFromRef,
} from "./audit-engine";
import { buildContextEnvelope } from "./context-engine";
import {
  buildDecisionSurfaceForQuery,
  DECISION_SURFACE_VERSION,
} from "./decision-surface";
import type { DecisionSurfaceDocument } from "./decision-surface";
import { ensureEphemeralIndexInOperation, runExclusive } from "./ephemeral";
import {
  assertBaseSnapshotGateAllowed,
  findScopedGate,
  formatGateResult,
  GATE_FORMATS,
  requireGateBase,
  requiresBaseSnapshot,
  runGates,
} from "./gate-engine";
import type { GateEnvelope, GateFormat } from "./gate-engine";
import { findImpact } from "./impact-engine";
import type { ImpactBackend, ImpactDirection } from "./impact-engine";
import { PartialIndexError } from "./index-coverage";
import { getCurrentCommit } from "./index-engine";
import type { IndexFreshness } from "./index-freshness";
import { computeIndexFreshness } from "./index-freshness";
import { assertReadableIndex, withCompleteIndex } from "./index-guard";
import { IndexLockHeldError } from "./index-lock";
import { ingestChurnFromJsonFile } from "./ingest-churn-run";
import { runIngestCoverageOnDb } from "./ingest-coverage-run";
import type { McpToolName } from "./mcp-tool-allowlist";
import type { BadgeStyle } from "./output-formatters";
import {
  formatAnnotations,
  formatBadge,
  formatBadgeJson,
  formatCodeClimate,
  formatDiff,
  formatDiffJson,
  formatMermaid,
  formatSarif,
  noLocatableFindingsWarning,
} from "./output-formatters";
import {
  baselineQueryIncompatibility,
  compareQueryBaseline,
} from "./query-baseline";
import { executeQuery } from "./query-engine";
import {
  assertSchemaIsCurrent,
  checkIndexFreshness,
  readFreshLookup,
  readPreparedQuery,
} from "./query-freshness";
import {
  buildRecipeScope,
  getQueryRecipeActionsRendered,
  getQueryRecipeIdentity,
  getQueryRecipeParams,
  getQueryRecipeCatalogEntry,
  getQueryRecipeSql,
  unknownQueryRecipeMessage,
} from "./query-recipes";
import { readAnswerNotices } from "./recipe-notices";
import { resolveRecipeParams } from "./recipe-params";
import type {
  RecipeParamValues,
  ResolvedRecipeParamValue,
} from "./recipe-params";
import { tryRecordRecipeRun } from "./recipe-recency";
import { refreshStaleIndex, runExclusiveIndexOperation } from "./run-index";
import { hasIndexAt } from "./scoped-index";
import type { PreparedQueryScope } from "./scoped-index";
import {
  IndexBuildingError,
  withinIndexWait,
  withOneIndexWait,
} from "./server-indexing";
import { buildShowResult, buildSnippetResult } from "./show-engine";
import {
  executeShowLookup,
  resolveShowLookupMode,
  exactLookupScope,
} from "./show-search-mode";
import {
  composeExploreResult,
  composeNodeResult,
  composeTraceResult,
  executeCallPath,
} from "./trace-engine";
import { computeValidateRows, toProjectRelative } from "./validate-engine";
import {
  collectInlineCitations,
  validateSurfaceForVerify,
  verifySurface,
  describeVersion,
} from "./verify-engine";
import { isWatchActive } from "./watcher";

/**
 * Discriminated union every handler returns. `format` distinguishes JSON
 * envelopes (the default — `codemap query --json` shape) from already-
 * formatted text payloads (SARIF doc / GH-annotation lines) so the HTTP
 * wrapper can pick the right `Content-Type` (`application/sarif+json` /
 * `text/plain`) without parsing the payload.
 *
 * Error arm carries an optional `status` so the HTTP transport can map
 * to distinct codes (404 for not-found, 500 for engine-throws); MCP
 * ignores it (everything is `isError: true` on the wire). Default 400
 * — matches the existing CLI `{"error": ...}` semantics where
 * unparseable / invalid input was always the assumption.
 */
export type ToolResult =
  | {
      ok: true;
      format: "json";
      payload: unknown;
      /** Graph-channel warning (imports mostly unresolved). */
      warning?: string;
      /** General warning that is not about the import graph. */
      generalWarning?: string;
      affectedSummary?: AffectedSummary;
    }
  | {
      ok: true;
      format:
        | "sarif"
        | "annotations"
        | "markdown"
        | "mermaid"
        | "diff"
        | "diff-json"
        | "codeclimate";
      payload: string;
      generalWarning?: string;
    }
  | {
      ok: true;
      format: "badge";
      payload: string;
      badgeStyle: BadgeStyle;
      generalWarning?: string;
    }
  | { ok: false; error: string; status?: ErrorStatus };

type ErrorStatus = 400 | 404 | 500 | 503;

export type PreparedToolResult = ToolResult & {
  queryFreshness?: IndexFreshness;
  /** Gate sets this even when there is no freshness to report. */
  freshnessSettled?: boolean;
};

export async function withPreparedQuery(
  query: () => ToolResult,
  scope?: PreparedQueryScope | undefined,
): Promise<PreparedToolResult> {
  try {
    return await readPreparedQuery(withFreshness(query), { scope });
  } catch (error) {
    return indexReadErr(error);
  }
}

/** {@link readFreshLookup} for a tool. */
async function withFreshLookup(
  tool: string,
  answer: () => ToolResult,
  scope?: PreparedQueryScope,
): Promise<PreparedToolResult> {
  try {
    return await readFreshLookup(tool, withFreshness(answer), scope);
  } catch (error) {
    return indexReadErr(error);
  }
}

const withFreshness =
  (answer: () => ToolResult) =>
  (freshness: IndexFreshness | null): PreparedToolResult => ({
    ...answer(),
    ...(freshness === null ? {} : { queryFreshness: freshness }),
  });

/** Gate handler: prepares the index, evaluates under the read lock, and wraps errors. */
export async function withPreparedGate(
  args: GateArgs,
): Promise<PreparedToolResult> {
  try {
    const { envelope, freshness } = await withOneIndexWait(() =>
      runPreparedGate(args),
    );
    const result = gateToolResultFromEnvelope(args.format, envelope);
    return {
      ...result,
      freshnessSettled: true,
      ...(freshness !== null ? { queryFreshness: freshness } : {}),
    };
  } catch (error) {
    return {
      ...err(
        error instanceof Error ? error.message : String(error),
        gateErrorStatus(error),
      ),
      freshnessSettled: true,
    };
  }
}

const ok = (
  payload: unknown,
  warning?: string,
  affectedSummary?: AffectedSummary,
  generalWarning?: string,
): ToolResult => ({
  ok: true,
  format: "json",
  payload,
  ...(warning !== undefined ? { warning } : {}),
  ...(affectedSummary !== undefined ? { affectedSummary } : {}),
  ...(generalWarning !== undefined ? { generalWarning } : {}),
});
const err = (error: string, status: ErrorStatus = 400) => ({
  ok: false as const,
  error,
  status,
});

/** HTTP status for a read the index could not answer. */
export function indexErrorStatus(error: unknown): ErrorStatus {
  if (error instanceof IndexBuildingError) return 503;
  if (error instanceof IndexLockHeldError) return 503;
  // A partial-index refusal is the caller's to fix with `codemap --full`.
  return error instanceof PartialIndexError ? 400 : 500;
}

function indexReadErr(error: unknown) {
  return err(
    error instanceof Error ? error.message : String(error),
    indexErrorStatus(error),
  );
}

/**
 * For tools that need no complete index (ingest, baselines). Without any index
 * they give their own answer.
 */
export async function withAnyIndex(
  tool: McpToolName,
  run: () => ToolResult | Promise<ToolResult>,
): Promise<ToolResult> {
  try {
    return await withCompleteIndex(tool, run, {
      anyCoverage: true,
      mayBeAbsent: true,
    });
  } catch (error) {
    return indexReadErr(error);
  }
}

/** For calls that wait for the index more than once. */
async function withOneWait(
  call: () => Promise<ToolResult>,
): Promise<ToolResult> {
  try {
    return await withOneIndexWait(call);
  } catch (error) {
    return indexReadErr(error);
  }
}

function baselineCompareErr(error: string): ToolResult {
  return err(error, error.includes("no baseline named") ? 404 : 400);
}

/**
 * Resolve `changed_since: <ref>` to a Set of project-relative paths.
 * Memoised per (root, ref) pair so a batch with N items sharing the same
 * ref does one git invocation instead of N.
 */
function makeChangedFilesResolver(
  root: string,
): (ref: string | undefined) => Set<string> | undefined | { error: string } {
  const cache = new Map<string, Set<string>>();
  return (ref) => {
    if (ref === undefined) return undefined;
    const cached = cache.get(ref);
    if (cached) return cached;
    const result = getFilesChangedSince(ref, root);
    if (!result.ok) return { error: result.error };
    cache.set(ref, result.files);
    return result.files;
  };
}

/**
 * Engine helpers (`executeQuery` / `runAudit`) return either a result
 * payload OR `{error}` for in-band failures. Narrows that union cheaply
 * for the tool handlers; centralised so the type-guard logic stays in
 * one place.
 */
function isEnginePayloadError(payload: unknown): payload is { error: string } {
  return (
    payload !== null &&
    typeof payload === "object" &&
    !Array.isArray(payload) &&
    "error" in payload &&
    typeof (payload as { error: unknown }).error === "string"
  );
}

// `git rev-parse HEAD` may legitimately fail (no git, detached worktree,
// etc.); baselines record git_ref = NULL in that case.
function tryGetGitRefSafe(): string | null {
  try {
    const sha = getCurrentCommit();
    return sha || null;
  } catch {
    return null;
  }
}

// Shared schema fragments — exported so MCP `inputSchema` references the
// same Zod objects HTTP body validation will use.
export const groupByEnum = z.enum(
  GROUP_BY_MODES as unknown as readonly [GroupByMode, ...GroupByMode[]],
);

export const formatEnum = z.enum([
  "json",
  "sarif",
  "annotations",
  "mermaid",
  "diff",
  "diff-json",
  "codeclimate",
  "badge",
]);

export const badgeStyleEnum = z.enum(["markdown", "json"]);

export const batchItemSchema = z.union([
  z.string().min(1, "sql must be a non-empty string"),
  z.object({
    sql: z.string().min(1, "sql must be a non-empty string"),
    summary: z.boolean().optional(),
    changed_since: z.string().optional(),
    group_by: groupByEnum.optional(),
  }),
]);

// === query ==================================================================

export const queryArgsSchema = {
  sql: z.string().min(1, "sql must be a non-empty string"),
  summary: z.boolean().optional(),
  changed_since: z.string().optional(),
  group_by: groupByEnum.optional(),
  format: formatEnum.optional(),
  badge_style: badgeStyleEnum.optional(),
  baseline: z.string().min(1).optional(),
};

export interface QueryArgs {
  sql: string;
  summary?: boolean;
  changed_since?: string;
  group_by?: GroupByMode;
  format?:
    | "json"
    | "sarif"
    | "annotations"
    | "mermaid"
    | "diff"
    | "diff-json"
    | "codeclimate"
    | "badge";
  badge_style?: BadgeStyle;
  baseline?: string;
}

export function handleQuery(args: QueryArgs, root: string): ToolResult {
  return withNotices([{ sql: args.sql }], root, answerQuery(args, root));
}

function answerQuery(args: QueryArgs, root: string): ToolResult {
  try {
    const badgeIncompat = badgeStyleIncompatibility(args.format, args);
    if (badgeIncompat !== undefined) return err(badgeIncompat);

    const baselineIncompat = baselineQueryIncompatibility(args);
    if (baselineIncompat !== undefined) return err(baselineIncompat);

    const resolveChanged = makeChangedFilesResolver(root);
    const changed = resolveChanged(args.changed_since);
    if (changed && typeof changed === "object" && "error" in changed) {
      return err(changed.error);
    }
    if (args.baseline !== undefined) {
      const payload = compareQueryBaseline({
        baselineName: args.baseline,
        sql: args.sql,
        changedFiles: changed as Set<string> | undefined,
        summary: args.summary,
        root,
        adHoc: true,
      });
      if ("error" in payload) return baselineCompareErr(payload.error);
      return ok(payload);
    }
    if (args.format !== undefined && args.format !== "json") {
      const incompat = formatToolIncompatibility(args.format, args);
      if (incompat !== undefined) return err(incompat);
      return runFormattedQuery({
        sql: args.sql,
        recipeId: undefined,
        recipeActions: undefined,
        adHoc: true,
        changedFiles: changed as Set<string> | undefined,
        format: args.format,
        badgeStyle: args.badge_style,
        root,
      });
    }
    const payload = executeQuery({
      sql: args.sql,
      summary: args.summary,
      changedFiles: changed as Set<string> | undefined,
      groupBy: args.group_by,
      adHoc: true,
      root,
    });
    if (isEnginePayloadError(payload)) return err(payload.error);
    return ok(payload);
  } catch (e) {
    return err(e instanceof Error ? e.message : String(e), 500);
  }
}

// === query_recipe ===========================================================

export const queryRecipeArgsSchema = {
  recipe: z.string().min(1, "recipe must be a non-empty string"),
  summary: z.boolean().optional(),
  changed_since: z.string().optional(),
  group_by: groupByEnum.optional(),
  format: formatEnum.optional(),
  badge_style: badgeStyleEnum.optional(),
  baseline: z.string().min(1).optional(),
  params: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
    .optional(),
};

export interface QueryRecipeArgs {
  recipe: string;
  summary?: boolean;
  changed_since?: string;
  group_by?: GroupByMode;
  format?:
    | "json"
    | "sarif"
    | "annotations"
    | "mermaid"
    | "diff"
    | "diff-json"
    | "codeclimate"
    | "badge";
  badge_style?: BadgeStyle;
  baseline?: string;
  params?: RecipeParamValues;
}

export function handleQueryRecipe(
  args: QueryRecipeArgs,
  root: string,
): ToolResult {
  return withNotices([args], root, answerQueryRecipe(args, root));
}

interface NoticeArgs {
  recipe?: string | undefined;
  sql?: string | undefined;
  params?: RecipeParamValues | undefined;
  changed_since?: string | undefined;
}

/** Adds what the rows can't say to a successful answer. */
function withNotices(
  queries: readonly NoticeArgs[],
  root: string,
  result: ToolResult,
): ToolResult {
  if (!result.ok) return result;
  const resolveChanged = makeChangedFilesResolver(root);
  const messages = new Set<string>();
  for (const { recipe, sql: ownSql, params, changed_since } of queries) {
    const sql = recipe === undefined ? ownSql : getQueryRecipeSql(recipe);
    const resolved = resolveRecipeParams({
      recipeId: recipe ?? "",
      declared: recipe === undefined ? [] : getQueryRecipeParams(recipe),
      provided: params,
    });
    const changedFiles = resolveChanged(changed_since);
    if (sql === undefined || !resolved.ok) continue;
    if (changedFiles !== undefined && "error" in changedFiles) continue;
    const notices = readAnswerNotices(
      { sql, recipeId: recipe, bindValues: resolved.values, changedFiles },
      root,
    );
    for (const message of notices.messages) messages.add(message);
  }
  return messages.size === 0
    ? result
    : { ...result, generalWarning: [...messages].join(" ") };
}

function answerQueryRecipe(args: QueryRecipeArgs, root: string): ToolResult {
  try {
    const badgeIncompat = badgeStyleIncompatibility(args.format, args);
    if (badgeIncompat !== undefined) return err(badgeIncompat);

    const baselineIncompat = baselineQueryIncompatibility(args);
    if (baselineIncompat !== undefined) return err(baselineIncompat);

    const sql = getQueryRecipeSql(args.recipe);
    if (sql === undefined) {
      return err(unknownQueryRecipeMessage(args.recipe), 404);
    }
    const resolvedParams = resolveRecipeParams({
      recipeId: args.recipe,
      declared: getQueryRecipeParams(args.recipe),
      provided: args.params,
    });
    if (!resolvedParams.ok) return err(resolvedParams.error);
    const recipeActions = getQueryRecipeActionsRendered(
      args.recipe,
      args.params,
    );
    const resolveChanged = makeChangedFilesResolver(root);
    const changed = resolveChanged(args.changed_since);
    if (changed && typeof changed === "object" && "error" in changed) {
      return err(changed.error);
    }
    if (args.baseline !== undefined) {
      const payload = compareQueryBaseline({
        baselineName: args.baseline,
        sql,
        bindValues: resolvedParams.values,
        changedFiles: changed as Set<string> | undefined,
        summary: args.summary,
        recipeActions,
        recipeId: args.recipe,
        root,
      });
      if ("error" in payload) return baselineCompareErr(payload.error);
      tryRecordRecipeRun(args.recipe);
      return ok(payload);
    }
    if (args.format !== undefined && args.format !== "json") {
      const incompat = formatToolIncompatibility(args.format, args);
      if (incompat !== undefined) return err(incompat);
      const result = runFormattedQuery({
        sql,
        recipeId: args.recipe,
        recipeActions,
        changedFiles: changed as Set<string> | undefined,
        bindValues: resolvedParams.values,
        format: args.format,
        badgeStyle: args.badge_style,
        root,
      });
      // Successful runs only; failure-isolated inside the helper.
      if (result.ok) tryRecordRecipeRun(args.recipe);
      return result;
    }
    const payload = executeQuery({
      sql,
      summary: args.summary,
      changedFiles: changed as Set<string> | undefined,
      groupBy: args.group_by,
      recipeActions,
      recipeId: args.recipe,
      bindValues: resolvedParams.values,
      root,
    });
    if (isEnginePayloadError(payload)) return err(payload.error);
    tryRecordRecipeRun(args.recipe);
    return ok(payload);
  } catch (e) {
    return err(e instanceof Error ? e.message : String(e), 500);
  }
}

// === query_batch ============================================================

export const queryBatchArgsSchema = {
  statements: z.array(batchItemSchema).min(1),
  summary: z.boolean().optional(),
  changed_since: z.string().optional(),
  group_by: groupByEnum.optional(),
};

export interface QueryBatchArgs {
  statements: z.infer<typeof batchItemSchema>[];
  summary?: boolean;
  changed_since?: string;
  group_by?: GroupByMode;
}

export function handleQueryBatch(
  args: QueryBatchArgs,
  root: string,
): ToolResult {
  try {
    const resolveChanged = makeChangedFilesResolver(root);
    const results = args.statements.map((item) => {
      try {
        const merged = mergeBatchItem(item, args);
        const changed = resolveChanged(merged.changed_since);
        if (changed && typeof changed === "object" && "error" in changed) {
          return { error: changed.error };
        }
        return executeQuery({
          sql: merged.sql,
          summary: merged.summary,
          changedFiles: changed as Set<string> | undefined,
          groupBy: merged.group_by,
          adHoc: true,
          root,
        });
      } catch (e) {
        return { error: e instanceof Error ? e.message : String(e) };
      }
    });
    const answered = args.statements.filter(
      (_, index) => !isEnginePayloadError(results[index]),
    );
    return withNotices(
      answered.map((item) => ({
        sql: typeof item === "string" ? item : item.sql,
      })),
      root,
      ok(results),
    );
  } catch (e) {
    return err(e instanceof Error ? e.message : String(e), 500);
  }
}

interface MergedBatchItem {
  sql: string;
  summary: boolean | undefined;
  changed_since: string | undefined;
  group_by: GroupByMode | undefined;
}

function mergeBatchItem(
  item: z.infer<typeof batchItemSchema>,
  defaults: {
    summary?: boolean | undefined;
    changed_since?: string | undefined;
    group_by?: GroupByMode | undefined;
  },
): MergedBatchItem {
  if (typeof item === "string") {
    return {
      sql: item,
      summary: defaults.summary,
      changed_since: defaults.changed_since,
      group_by: defaults.group_by,
    };
  }
  return {
    sql: item.sql,
    summary: item.summary ?? defaults.summary,
    changed_since: item.changed_since ?? defaults.changed_since,
    group_by: item.group_by ?? defaults.group_by,
  };
}

// === decision_surface =======================================================

export const decisionSurfaceArgsSchema = {
  recipe: z
    .string()
    .min(1, "recipe must be a non-empty string")
    .optional()
    .describe(
      "Recipe id (bundled or project-local). Exactly one of `recipe` / `sql`.",
    ),
  sql: z
    .string()
    .min(1, "sql must be a non-empty string")
    .optional()
    .describe("Ad-hoc read-only SQL. Exactly one of `recipe` / `sql`."),
  params: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
    .optional(),
  changed_since: z.string().optional(),
};

export interface DecisionSurfaceArgs {
  recipe?: string;
  sql?: string;
  params?: RecipeParamValues;
  changed_since?: string;
}

/**
 * Build the decision surface for a recipe + params, or ad-hoc SQL, and
 * return it inline — deep-equal to what `codemap query --surface` writes for
 * the same run (issue #339, parent spec #324). Writes no file: no `path`
 * input exists, so a caller cannot read from or write to one. The statement
 * the surface records replays under the same read-only guards the CLI uses
 * (`withQueryRows` — an untrusted `sql` is rejected before any file opens).
 */
export function handleDecisionSurface(
  args: DecisionSurfaceArgs,
  root: string,
): ToolResult {
  return withNotices([args], root, answerDecisionSurface(args, root));
}

function answerDecisionSurface(
  args: DecisionSurfaceArgs,
  root: string,
): ToolResult {
  try {
    if ((args.recipe == null) === (args.sql == null)) {
      return err("decision_surface: pass exactly one of `sql` or `recipe`.");
    }
    if (args.sql != null && args.params !== undefined) {
      return err(
        "decision_surface: `params` applies only with `recipe`; ad-hoc `sql` has no declared params.",
      );
    }
    let sql: string;
    let recipeId: string | null = null;
    let declaredParams: ReturnType<typeof getQueryRecipeParams> | undefined;
    let resolvedParams: ResolvedRecipeParamValue[] | undefined;
    let identity: ReturnType<typeof getQueryRecipeIdentity>;
    if (args.recipe != null) {
      const recipeSql = getQueryRecipeSql(args.recipe);
      if (recipeSql === undefined) {
        return err(unknownQueryRecipeMessage(args.recipe), 404);
      }
      const resolved = resolveRecipeParams({
        recipeId: args.recipe,
        declared: getQueryRecipeParams(args.recipe),
        provided: args.params,
      });
      if (!resolved.ok) return err(resolved.error);
      sql = recipeSql;
      recipeId = args.recipe;
      declaredParams = getQueryRecipeParams(args.recipe);
      resolvedParams = resolved.values;
      identity = getQueryRecipeIdentity(args.recipe);
    } else {
      sql = args.sql!;
    }
    const resolveChanged = makeChangedFilesResolver(root);
    const changed = resolveChanged(args.changed_since);
    if (changed && typeof changed === "object" && "error" in changed) {
      return err(changed.error);
    }
    const built = buildDecisionSurfaceForQuery({
      sql,
      bindValues: resolvedParams,
      changedFiles: changed as Set<string> | undefined,
      recipeId,
      declaredParams,
      resolvedParams,
      identity,
      root,
      commit: tryGetGitRefSafe() ?? "",
    });
    if (!built.ok) return err(built.error);
    if (recipeId !== null) tryRecordRecipeRun(recipeId);
    return ok(built.doc);
  } catch (e) {
    return err(e instanceof Error ? e.message : String(e), 500);
  }
}

// === verify =================================================================

export const verifyArgsSchema = {
  surface: z
    .record(z.string(), z.unknown())
    .describe(
      "Decision surface document (as returned by the `decision_surface` tool). Inline — no path. Over HTTP, `verify` requests allow up to 16 MiB; every other tool caps at 1 MiB.",
    ),
  cite: z.array(z.string()).optional().describe("`signal_id` values to check."),
  text: z
    .string()
    .optional()
    .describe("Text scanned for `sig_` citation tokens (the `--doc` twin)."),
};

export interface VerifyArgs {
  /** Inline surface document; validated via {@link validateSurfaceForVerify}. */
  surface: Record<string, unknown> | DecisionSurfaceDocument;
  cite?: string[];
  text?: string;
}

/**
 * Check citations against an inline decision surface and return the same
 * report `codemap verify --json` prints (issue #339). `stale` / `unknown`
 * citations are a normal result, not an error — including a broken `sig_`
 * token in `text`, reported `unknown` with reason `malformed`; only bad
 * input (no citations, malformed `cite`, invalid surface, params that no
 * longer bind, a re-run failure) is a client error, with a message naming
 * the tool's inputs (`cite` / `text`). Takes no path: the surface arrives
 * inline and `text` is scanned, never read from disk. The recorded SQL replays
 * under the same read-only guards the CLI uses (`rerunSurfaceRows` →
 * `withQueryRows`), so hostile surfaces cannot write.
 */
export function handleVerify(args: VerifyArgs): ToolResult {
  try {
    const collected = collectInlineCitations({
      cite: args.cite,
      text: args.text,
    });
    if (!collected.ok) return err(collected.error);
    if (
      typeof args.surface !== "object" ||
      args.surface === null ||
      Array.isArray(args.surface)
    ) {
      return err("codemap verify: invalid decision surface.");
    }
    const surface = args.surface as unknown as DecisionSurfaceDocument;
    // Same version gate `readDecisionSurface` applies on the CLI (there the
    // path is interpolated; inline there is no path to name).
    if (surface.version !== DECISION_SURFACE_VERSION) {
      return err(
        `codemap: decision surface has version ${describeVersion(surface.version)}; this build writes and reads version ${DECISION_SURFACE_VERSION}. Regenerate it with \`codemap query --surface\`.`,
      );
    }
    const problem = validateSurfaceForVerify(surface);
    if (problem !== null) return err(problem);
    const verified = verifySurface({
      surface,
      cited: collected.cited,
      commit: tryGetGitRefSafe() ?? "",
      label: "",
    });
    if (!verified.ok) return err(verified.error);
    return ok(verified.report);
  } catch (e) {
    return err(e instanceof Error ? e.message : String(e), 500);
  }
}

export const gateArgsSchema = {
  base: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("Git ref for introduced or changed scopes."),
  format: z
    .enum(["json", ...GATE_FORMATS])
    .optional()
    .describe("Output format. Defaults to JSON."),
};

export interface GateArgs {
  base?: string | undefined;
  format?: "json" | GateFormat | undefined;
}

type GateToolResult =
  | { ok: true; format: "json"; payload: GateEnvelope }
  | {
      ok: true;
      format: GateFormat;
      payload: string;
      status: GateEnvelope["status"];
    }
  | { ok: false; error: string; status?: ErrorStatus };

export interface GatePreparedOutcome {
  envelope: GateEnvelope;
  freshness: IndexFreshness | null;
}

export interface GatePreparedOptions {
  noAutoIndex?: boolean;
  noAutoIndexFlagName?: string;
}

class GatePreflightError extends Error {}

interface GateOptOutWhy {
  flag: boolean;
  config: boolean;
  flagName: string;
}

function gatePreflight(
  gates: readonly GateConfig[],
  base: string | undefined,
): void {
  const scoped = findScopedGate(gates);
  if (scoped !== undefined) requireGateBase(scoped, base);
  assertBaseSnapshotGateAllowed(gates, base);
}

function gateMissingIndexMessage(
  databasePath: string,
  why: GateOptOutWhy,
): string {
  const remedies: string[] = [];
  if (why.flag) remedies.push(`drop ${why.flagName}`);
  if (why.config) remedies.push("set `autoIndex: true` in config");
  const remedy =
    remedies.length > 0 ? remedies.join(" or ") : "drop `--no-auto-index`";
  return `codemap gate: no index at ${databasePath}; run \`codemap --full\` or ${remedy}.`;
}

function reportableGateFreshness(
  freshness: IndexFreshness | null,
): IndexFreshness | null {
  if (freshness === null) return null;
  return freshness.auto_indexed !== undefined || freshness.warning !== null
    ? freshness
    : null;
}

function combineGateFreshness(
  refreshFreshness: IndexFreshness | null,
  current: IndexFreshness | null,
): IndexFreshness | null {
  if (current === null) return refreshFreshness;
  if (refreshFreshness?.auto_indexed !== undefined) {
    return { ...current, auto_indexed: refreshFreshness.auto_indexed };
  }
  return current;
}

/** Read freshness from the index while the caller holds the queue slot and lock. */
function readGateFreshnessLocked(realCheck: boolean): IndexFreshness | null {
  const db = openReadonlyDb();
  try {
    return realCheck
      ? checkIndexFreshness(db, "gate results")
      : computeIndexFreshness(db);
  } finally {
    closeDb(db, { readonly: true });
  }
}

async function withGateOptOut<T>(
  why: GateOptOutWhy,
  read: () => T | Promise<T>,
): Promise<{ value: T; freshness: IndexFreshness | null }> {
  return await runExclusiveIndexOperation(async () => {
    const config = getCodemapConfig();
    if (!hasIndexAt(config.databasePath)) {
      throw new GatePreflightError(
        gateMissingIndexMessage(config.databasePath, why),
      );
    }
    return await withCompleteIndex<{
      value: T;
      freshness: IndexFreshness | null;
    }>(
      "codemap gate",
      async () => {
        assertSchemaIsCurrent(config.databasePath);
        const freshness = readGateFreshnessLocked(true);
        const value = await read();
        return { value, freshness: reportableGateFreshness(freshness) };
      },
      { allowUpgrade: false },
    );
  });
}

export async function runPreparedGate(
  args: GateArgs,
  opts: GatePreparedOptions = {},
): Promise<GatePreparedOutcome> {
  const config = getCodemapConfig();
  const { gates, root } = config;
  // Checks that need no index run before any build/refresh.
  if (gates.length === 0) {
    const envelope: GateEnvelope = { status: "pass", gates: [] };
    if (isEphemeralMode()) return { envelope, freshness: null };
    return await withCompleteIndex(
      "codemap gate",
      () => ({ envelope, freshness: null }),
      { mayBeAbsent: true },
    );
  }
  gatePreflight(gates, args.base);

  if (isEphemeralMode()) {
    if (opts.noAutoIndex === true) {
      throw new Error(EPHEMERAL_NO_AUTO_INDEX_MESSAGE);
    }
    return await runExclusive(async () => {
      await ensureEphemeralIndexInOperation();
      return {
        envelope: await runGates(gates, root, args.base),
        freshness: null,
      };
    });
  }

  const flag = opts.noAutoIndex === true;
  const configOff = config.autoIndex === false;
  const why: GateOptOutWhy = {
    flag,
    config: configOff,
    flagName: opts.noAutoIndexFlagName ?? "--no-auto-index",
  };
  const optOut = flag || configOff;
  const introduced = requiresBaseSnapshot(gates);

  if (!optOut) {
    if (!introduced) {
      return await readPreparedQuery<GatePreparedOutcome>(async (freshness) => {
        const envelope = await runGates(gates, root, args.base);
        return { envelope, freshness: reportableGateFreshness(freshness) };
      });
    }
    const refreshFreshness = await readPreparedQuery((freshness) => freshness);
    let finalFreshness: IndexFreshness | null = null;
    const envelope = await runGates(gates, root, args.base, (read) =>
      runExclusiveIndexOperation(async () => {
        finalFreshness = readGateFreshnessLocked(false);
        return await read();
      }),
    );
    return {
      envelope,
      freshness: reportableGateFreshness(
        combineGateFreshness(refreshFreshness, finalFreshness),
      ),
    };
  }

  if (!introduced) {
    const { value, freshness } = await withGateOptOut(why, () =>
      runGates(gates, root, args.base),
    );
    return { envelope: value, freshness };
  }

  // Refuse a missing/partial/stale-schema index before building the base snapshot.
  await withGateOptOut(why, async () => undefined);
  let finalFreshness: IndexFreshness | null = null;
  const envelope = await runGates(gates, root, args.base, (read) =>
    runExclusiveIndexOperation(async () => {
      finalFreshness = readGateFreshnessLocked(true);
      return await read();
    }),
  );
  return {
    envelope,
    freshness: reportableGateFreshness(finalFreshness),
  };
}

function gateErrorStatus(error: unknown): ErrorStatus {
  const status = indexErrorStatus(error);
  if (status === 503) return status;
  if (error instanceof PartialIndexError || error instanceof GatePreflightError)
    return 400;
  if (
    error instanceof Error &&
    (/^codemap gate: no index/.test(error.message) ||
      /requires --base/.test(error.message) ||
      /^Gate "/.test(error.message) ||
      /^ephemeral mode can't evaluate/.test(error.message))
  ) {
    return 400;
  }
  return 500;
}

function gateToolResultFromEnvelope(
  format: GateArgs["format"],
  envelope: GateEnvelope,
): GateToolResult {
  if (format === undefined || format === "json") {
    return { ok: true, format: "json", payload: envelope };
  }
  return {
    ok: true,
    format,
    payload: formatGateResult(envelope, format),
    status: envelope.status,
  };
}

export async function handleGate(args: GateArgs): Promise<GateToolResult> {
  try {
    const outcome = await runPreparedGate(args);
    return gateToolResultFromEnvelope(args.format, outcome.envelope);
  } catch (error) {
    const failure = indexReadErr(error);
    return failure.status === 503
      ? failure
      : { ok: false, error: failure.error };
  }
}

// === audit ==================================================================

export const auditArgsSchema = {
  baseline_prefix: z.string().optional(),
  base: z.string().optional(),
  baselines: z
    .object({
      files: z.string().optional(),
      dependencies: z.string().optional(),
      deprecated: z.string().optional(),
    })
    .optional(),
  summary: z.boolean().optional(),
  no_index: z.boolean().optional(),
};

export interface AuditArgs {
  baseline_prefix?: string;
  /** Git committish (origin/main, HEAD~5, sha, tag…). Mutually exclusive with baseline_prefix. */
  base?: string;
  baselines?: { files?: string; dependencies?: string; deprecated?: string };
  summary?: boolean;
  no_index?: boolean;
}

export function handleAudit(args: AuditArgs): Promise<ToolResult> {
  return withOneWait(() => answerAudit(args));
}

async function answerAudit(args: AuditArgs): Promise<ToolResult> {
  if (args.base !== undefined && args.baseline_prefix !== undefined) {
    return err(
      "codemap audit: `base` and `baseline_prefix` are mutually exclusive. Use `base` for ad-hoc git-ref comparison; `baseline_prefix` for saved snapshots. Per-delta `baselines.<key>` overrides compose with either.",
    );
  }
  // Skip the incremental-index prelude when the watcher already keeps
  // the index fresh (mcp --watch / serve --watch). Explicit
  // `no_index: false` is honored even when watch is on (escape hatch
  // for the rare "force a re-index right now" case). Computed up-front
  // so the inner `finally` can also use it for the readonly close hint.
  const watchKeepsIndexFresh = isWatchActive() && args.no_index !== false;
  const shouldRunPrelude = !args.no_index && !watchKeepsIndexFresh;
  try {
    // The prelude is an index-run entry point, so it keeps its own queue slot
    // and lock: the guard cannot wrap it without nesting both. It also settles
    // the partial case by itself — a scoped index has no commit stamp, so the
    // incremental diff falls back to a full rebuild and clears the marker.
    if (shouldRunPrelude) {
      await withinIndexWait(refreshStaleIndex);
    }
    // With no prelude — `--no-index`, or a watcher that owns the refresh —
    // nothing may be written, so a partial index is refused rather than
    // upgraded: the audit compares the whole tree against the baselines.
    return await withCompleteIndex(
      "codemap audit",
      async () => {
        const db = openDb();
        try {
          const perDelta: Record<string, string> = {};
          if (args.baselines) {
            for (const [k, v] of Object.entries(args.baselines)) {
              if (typeof v === "string") perDelta[k] = v;
            }
          }
          const result =
            args.base !== undefined
              ? await runAuditFromRef({
                  db,
                  ref: args.base,
                  perDeltaOverrides: perDelta,
                  projectRoot: getProjectRoot(),
                  reindex: makeWorktreeReindex(),
                })
              : runAudit({
                  db,
                  baselines: resolveAuditBaselines({
                    db,
                    baselinePrefix: args.baseline_prefix,
                    perDelta,
                  }),
                });
          if ("error" in result) {
            return err(result.error);
          }
          if (args.summary) {
            return ok(collapseAuditEnvelopeForSummary(result));
          }
          return ok(result);
        } finally {
          // The connection only reads now; the prelude wrote on its own
          // handle, and a checkpoint pass on a watcher-fresh DB is wasted.
          closeDb(db, { readonly: true });
        }
      },
      { allowUpgrade: false },
    );
  } catch (e) {
    return indexReadErr(e);
  }
}

// === context ================================================================

export const contextArgsSchema = {
  compact: z.boolean().optional(),
  intent: z.string().optional(),
  include_snippets: z.boolean().optional(),
  include_codebase_map: z.boolean().optional(),
};

export interface ContextArgs {
  compact?: boolean;
  intent?: string;
  include_snippets?: boolean;
  include_codebase_map?: boolean;
}

export function handleContext(args: ContextArgs): Promise<PreparedToolResult> {
  // Hubs, markers and the codebase map are whole-tree answers: a scoped index
  // would summarize a subset, so the guard owns this read too.
  return withFreshLookup("codemap context", () => {
    const db = openDb();
    try {
      return ok(
        buildContextEnvelope(db, getProjectRoot(), {
          compact: args.compact === true,
          intent: args.intent ?? null,
          include_snippets: args.include_snippets,
          include_codebase_map: args.include_codebase_map,
        }),
      );
    } finally {
      closeDb(db, { readonly: true });
    }
  });
}

// === validate ===============================================================

export const validateArgsSchema = {
  paths: z.array(z.string()).optional(),
};

export interface ValidateArgs {
  paths?: string[];
}

export async function handleValidate(args: ValidateArgs): Promise<ToolResult> {
  try {
    // "In sync" is a claim about every file; a partial index would speak for a
    // subset, so the guard answers or refuses.
    const rows = await withCompleteIndex("codemap validate", () => {
      const db = openDb();
      try {
        return computeValidateRows(db, getProjectRoot(), args.paths ?? []);
      } finally {
        closeDb(db, { readonly: true });
      }
    });
    return ok(rows);
  } catch (e) {
    return indexReadErr(e);
  }
}

// === save_baseline ==========================================================

export const saveBaselineArgsSchema = {
  name: z.string().min(1, "name must be a non-empty string"),
  sql: z.string().optional(),
  recipe: z.string().optional(),
};

export interface SaveBaselineArgs {
  name: string;
  sql?: string;
  recipe?: string;
}

export function handleSaveBaseline(
  args: SaveBaselineArgs,
  root: string,
): ToolResult {
  try {
    if ((args.sql == null) === (args.recipe == null)) {
      return err("save_baseline: pass exactly one of `sql` or `recipe`.");
    }
    let sql: string;
    let recipeId: string | null = null;
    if (args.recipe != null) {
      const recipeSql = getQueryRecipeSql(args.recipe);
      if (recipeSql === undefined) {
        return err(
          `save_baseline: unknown recipe "${args.recipe}". List available recipes via the codemap://recipes resource.`,
          404,
        );
      }
      sql = recipeSql;
      recipeId = args.recipe;
    } else {
      sql = args.sql!;
    }
    const payload = executeQuery({
      sql,
      root,
      recipeId: recipeId ?? undefined,
      adHoc: recipeId === undefined,
    });
    if (isEnginePayloadError(payload)) return err(payload.error);
    const rows = payload as unknown[];
    const db = openDb();
    const savedAt = Date.now();
    const gitRef = tryGetGitRefSafe();
    try {
      upsertQueryBaseline(db, {
        name: args.name,
        recipe_id: recipeId,
        sql,
        rows_json: JSON.stringify(rows),
        row_count: rows.length,
        git_ref: gitRef,
        created_at: savedAt,
      });
    } finally {
      closeDb(db);
    }
    return ok({
      saved: args.name,
      recipe_id: recipeId,
      row_count: rows.length,
      git_ref: gitRef,
      created_at: savedAt,
    });
  } catch (e) {
    return err(e instanceof Error ? e.message : String(e), 500);
  }
}

// === list_baselines =========================================================

export const listBaselinesArgsSchema = {};
export type ListBaselinesArgs = Record<string, never>;

export function handleListBaselines(): ToolResult {
  try {
    const db = openDb();
    try {
      return ok(listQueryBaselines(db));
    } finally {
      closeDb(db, { readonly: true });
    }
  } catch (e) {
    return err(e instanceof Error ? e.message : String(e), 500);
  }
}

// === drop_baseline ==========================================================

export const dropBaselineArgsSchema = {
  name: z.string().min(1, "name must be a non-empty string"),
};

export interface DropBaselineArgs {
  name: string;
}

export function handleDropBaseline(args: DropBaselineArgs): ToolResult {
  try {
    const db = openDb();
    try {
      const dropped = deleteQueryBaseline(db, args.name);
      if (!dropped) {
        return err(
          `drop_baseline: no baseline named "${args.name}". Call list_baselines for the catalog.`,
          404,
        );
      }
      return ok({ dropped: args.name });
    } finally {
      closeDb(db);
    }
  } catch (e) {
    return err(e instanceof Error ? e.message : String(e), 500);
  }
}

// === show ===================================================================

export const showArgsSchema = {
  name: z.string().min(1, "name must be a non-empty string").optional(),
  kind: z.string().optional(),
  in: z.string().optional(),
  query: z.string().min(1, "query must be a non-empty string").optional(),
  with_fts: z.boolean().optional(),
};

export interface ShowArgs {
  name?: string;
  kind?: string;
  in?: string;
  query?: string;
  with_fts?: boolean;
}

export function handleShow(
  args: ShowArgs,
  root: string,
): Promise<PreparedToolResult> {
  return handleShowLike("codemap show", args, root, (lookup) => {
    const result = buildShowResult(lookup.matches);
    if (lookup.warning !== undefined) result.warning = lookup.warning;
    return result;
  });
}

// === snippet ================================================================

export const snippetArgsSchema = {
  name: z.string().min(1, "name must be a non-empty string").optional(),
  kind: z.string().optional(),
  in: z.string().optional(),
  query: z.string().min(1, "query must be a non-empty string").optional(),
  with_fts: z.boolean().optional(),
};

export interface SnippetArgs {
  name?: string;
  kind?: string;
  in?: string;
  query?: string;
  with_fts?: boolean;
}

export function handleSnippet(
  args: SnippetArgs,
  root: string,
): Promise<PreparedToolResult> {
  return handleShowLike("codemap snippet", args, root, (lookup, db) => {
    const result = buildSnippetResult({
      db,
      matches: lookup.matches,
      projectRoot: root,
    });
    if (lookup.warning !== undefined) result.warning = lookup.warning;
    return result;
  });
}

async function handleShowLike<T>(
  read: string,
  args: ShowArgs,
  root: string,
  build: (
    lookup: ReturnType<typeof executeShowLookup>,
    db: ReturnType<typeof openDb>,
  ) => T,
): Promise<PreparedToolResult> {
  const mode = resolveShowLookupMode(args, root);
  if (!mode.ok) return err(mode.error, 400);

  const answer = () => {
    const db = openDb();
    try {
      const lookup = executeShowLookup(db, mode, {
        withFtsCli: args.with_fts === true,
        exactKind: args.kind,
      });
      return ok(build(lookup, db));
    } finally {
      closeDb(db, { readonly: true });
    }
  };
  return withFreshLookup(read, answer, exactLookupScope(mode));
}

// === affected ===============================================================

export const affectedArgsSchema = {
  paths: z.array(z.string()).optional(),
  changed_since: z.string().optional(),
  test_glob: z.string().optional(),
  max_depth: z.number().int().nonnegative().optional(),
  test_glob_only: z.boolean().optional(),
};

export interface AffectedArgs {
  paths?: string[];
  changed_since?: string;
  test_glob?: string;
  max_depth?: number;
  test_glob_only?: boolean;
}

export function handleAffected(
  args: AffectedArgs,
  root: string,
): Promise<ToolResult> {
  return withOneWait(() => answerAffected(args, root));
}

async function answerAffected(
  args: AffectedArgs,
  root: string,
): Promise<ToolResult> {
  try {
    assertReadableIndex("codemap affected");
    const pathsResult = resolveAffectedChangedPaths({
      root,
      paths: args.paths,
      changedSince: args.changed_since,
      errorStyle: "agent",
    });
    if (!pathsResult.ok) return err(pathsResult.error);
    const changedPaths = pathsResult.paths;

    const scope = buildRecipeScope("affected-tests", {
      changed_files: joinChangedPaths(changedPaths),
      ...(args.test_glob !== undefined ? { test_glob: args.test_glob } : {}),
      ...(args.test_glob_only !== undefined
        ? { test_glob_only: args.test_glob_only }
        : {}),
      max_depth: affectedMaxDepth(args.max_depth) + 1,
    });

    const run = (): ToolResult => {
      const result = executeAffectedTests({
        root,
        changedPaths,
        testGlob: args.test_glob,
        maxDepth: args.max_depth,
        testGlobOnly: args.test_glob_only,
        scannedGraph: scope?.scannedGraph,
      });
      if (!result.ok) {
        return err(result.error, result.kind === "internal" ? 500 : undefined);
      }
      if (changedPaths.length > 0) {
        tryRecordRecipeRun("affected-tests");
      }
      const summary = summarizeAffected({
        changedPaths,
        maxDepth: args.max_depth,
        tests: result.rows.length,
        scannedGraph: scope?.scannedGraph,
      });
      return ok(result.rows, result.warning, summary, result.generalWarning);
    };

    if (changedPaths.length === 0) return await withAnyIndex("affected", run);

    const { autoIndex, databasePath } = getCodemapConfig();
    if (
      !autoIndex &&
      databasePath !== ":memory:" &&
      !existsSync(databasePath)
    ) {
      return err(
        `codemap affected: no index to read at ${databasePath}, and automatic indexing (autoIndex) is off, so this run cannot build one. Run \`codemap --full\` to build the index, then retry.`,
        400,
      );
    }

    return await withPreparedQuery(run, scope);
  } catch (e) {
    return indexReadErr(e);
  }
}

// === impact =================================================================

export const impactArgsSchema = {
  target: z.string().min(1, "target must be a non-empty string"),
  direction: z.enum(["up", "down", "both"]).optional(),
  via: z.enum(["dependencies", "calls", "imports", "all"]).optional(),
  depth: z.number().int().nonnegative().optional(),
  limit: z.number().int().positive().optional(),
  in: z.string().min(1).optional(),
  summary: z.boolean().optional(),
};

export interface ImpactArgs {
  target: string;
  direction?: ImpactDirection;
  via?: ImpactBackend;
  depth?: number;
  limit?: number;
  in?: string;
  summary?: boolean;
}

export function handleImpact(args: ImpactArgs): Promise<PreparedToolResult> {
  // The walk reads edges the scoped plans may never have written for the rest
  // of the tree, so a blast radius over a partial index is not an answer.
  return withFreshLookup("codemap impact", () => {
    const db = openReadonlyDb();
    try {
      const inPath =
        args.in !== undefined && args.in.length > 0
          ? toProjectRelative(getProjectRoot(), args.in)
          : undefined;
      const result = findImpact(db, {
        target: args.target,
        direction: args.direction,
        via: args.via,
        depth: args.depth,
        limit: args.limit,
        inPath,
      });
      // mirrors cmd-impact.ts: trim `matches`, keep `summary.nodes`.
      return ok(
        args.summary === true
          ? { ...result, matches: [] as typeof result.matches }
          : result,
      );
    } finally {
      closeDb(db, { readonly: true });
    }
  });
}

// === trace / explore / node =================================================

export const traceArgsSchema = {
  from: z.string().min(1, "from must be a non-empty string"),
  to: z.string().min(1, "to must be a non-empty string"),
  max_depth: z.number().int().nonnegative().optional(),
  via: z.enum(["calls", "dependencies", "all"]).optional(),
  budget_chars: z.number().int().positive().optional(),
};

export interface TraceArgs {
  from: string;
  to: string;
  max_depth?: number;
  via?: "calls" | "dependencies" | "all";
  budget_chars?: number;
}

export function handleTrace(
  args: TraceArgs,
  root: string,
): Promise<PreparedToolResult> {
  return withFreshLookup("codemap trace", () => {
    const pathResult = executeCallPath({
      root,
      from: args.from,
      to: args.to,
      maxDepth: args.max_depth,
      via: args.via,
    });
    if (!pathResult.ok) {
      return err(
        pathResult.error,
        pathResult.kind === "internal" ? 500 : undefined,
      );
    }
    const payload = composeTraceResult({
      root,
      from: args.from,
      to: args.to,
      via: args.via,
      path: pathResult.rows,
      budgetChars: args.budget_chars,
    });
    tryRecordRecipeRun("call-path");
    return ok(payload);
  });
}

export const exploreArgsSchema = {
  names: z
    .array(z.string().min(1))
    .min(1, "names must contain at least one symbol"),
  depth: z.number().int().nonnegative().optional(),
  kind: z.string().optional(),
  budget_chars: z.number().int().positive().optional(),
};

export interface ExploreArgs {
  names: string[];
  depth?: number;
  kind?: string;
  budget_chars?: number;
}

export function handleExplore(
  args: ExploreArgs,
  root: string,
): Promise<PreparedToolResult> {
  return withFreshLookup("codemap explore", () => {
    const composed = composeExploreResult({
      root,
      names: args.names,
      depth: args.depth,
      kind: args.kind,
      budgetChars: args.budget_chars,
    });
    if (!composed.ok) {
      return err(
        composed.error,
        composed.kind === "internal" ? 500 : undefined,
      );
    }
    tryRecordRecipeRun("symbol-neighborhood");
    return ok(composed.result);
  });
}

export const nodeArgsSchema = {
  name: z.string().min(1, "name must be a non-empty string"),
  kind: z.string().optional(),
  in: z.string().optional(),
  include_snippets: z.boolean().optional(),
  budget_chars: z.number().int().positive().optional(),
};

export interface NodeArgs {
  name: string;
  kind?: string;
  in?: string;
  include_snippets?: boolean;
  budget_chars?: number;
}

export function handleNode(
  args: NodeArgs,
  root: string,
): Promise<PreparedToolResult> {
  return withFreshLookup("codemap node", () => {
    const inPath =
      args.in !== undefined && args.in.length > 0
        ? toProjectRelative(root, args.in)
        : undefined;
    const composed = composeNodeResult({
      root,
      name: args.name,
      kind: args.kind,
      inPath,
      includeSnippets: args.include_snippets,
      budgetChars: args.budget_chars,
    });
    if (!composed.ok) {
      return err(
        composed.error,
        composed.kind === "internal" ? 500 : undefined,
      );
    }
    tryRecordRecipeRun("symbol-neighborhood");
    return ok(composed.result);
  });
}

// === apply ==================================================================

export { applyRowSchema };

export const applyArgsSchema = {
  recipe: z.string().min(1, "recipe must be a non-empty string"),
  params: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
    .optional(),
  dry_run: z.boolean().optional(),
  /** Q6 (a) — required for the write path; non-TTY transports have no prompt to fall back on. */
  yes: z.boolean().optional(),
  force: z.boolean().optional(),
  until_empty: z.boolean().optional(),
  max_passes: z.number().int().positive().optional(),
  commit_message: z.string().min(1).optional(),
};

export interface ApplyArgs {
  recipe: string;
  params?: RecipeParamValues;
  dry_run?: boolean;
  yes?: boolean;
  force?: boolean;
  until_empty?: boolean;
  max_passes?: number;
  commit_message?: string;
}

export const applyDiffInputArgsSchema = {
  diff_text: z.string().min(1),
  dry_run: z.boolean().optional(),
  yes: z.boolean().optional(),
  commit_message: z.string().min(1).optional(),
};

export interface ApplyDiffInputArgs {
  diff_text: string;
  dry_run?: boolean;
  yes?: boolean;
  commit_message?: string;
}

export const applyRowsArgsSchema = {
  rows: applyRowsArraySchema,
  dry_run: z.boolean().optional(),
  yes: z.boolean().optional(),
};

export interface ApplyRowsArgs {
  rows: Array<{
    file_path: string;
    line_start: number;
    before_pattern: string;
    after_pattern: string;
    if_hash?: string | undefined;
    signal_id?: string | undefined;
    evidence_hash?: string | undefined;
  }>;
  dry_run?: boolean;
  yes?: boolean;
}

function assertApplyTransportConsent(
  dryRun: boolean,
  yes: boolean | undefined,
): string | undefined {
  if (dryRun && yes === true) {
    return `codemap apply: dry_run and yes are mutually exclusive (dry_run never writes).`;
  }
  if (!dryRun && yes !== true) {
    return `codemap apply: this tool writes files. Pass {yes: true} for non-interactive runs, or {dry_run: true} for preview.`;
  }
  return undefined;
}

function maybeGitCommitAfterApply(
  payload: ApplyJsonPayload,
  commitMessage: string | undefined,
  projectRoot: string,
): string | undefined {
  if (commitMessage === undefined) return undefined;
  return gitCommitAfterApplyIfEligible({
    projectRoot,
    message: commitMessage,
    payload,
  });
}

/**
 * Substrate-shaped fix executor — recipe SQL → row contract →
 * {@link runApplyFromRecipe} (Q5 envelope). Non-`dry_run` requires `yes: true`.
 */
export async function handleApply(
  args: ApplyArgs,
  root: string,
): Promise<ToolResult> {
  try {
    const dryRun = args.dry_run === true;
    const consentErr = assertApplyTransportConsent(dryRun, args.yes);
    if (consentErr !== undefined) return err(consentErr);

    if (getQueryRecipeSql(args.recipe) === undefined) {
      return err(unknownQueryRecipeMessage(args.recipe), 404);
    }

    const loopResult =
      args.until_empty === true
        ? await runApplyUntilEmpty({
            projectRoot: root,
            recipeId: args.recipe,
            params: args.params,
            dryRun,
            force: args.force === true,
            yes: args.yes === true,
            maxPasses: args.max_passes ?? 10,
            commitMessage: args.commit_message,
          })
        : await runApplyFromRecipe({
            projectRoot: root,
            recipeId: args.recipe,
            params: args.params,
            dryRun,
            force: args.force === true,
            yes: args.yes === true,
            commitMessage: args.commit_message,
          });

    const gitErr = maybeGitCommitAfterApply(
      loopResult.payload,
      args.commit_message,
      root,
    );
    if (gitErr !== undefined) return err(gitErr, 400);
    return ok(loopResult.payload);
  } catch (e) {
    if (e instanceof ApplyRunError) return err(e.message, 400);
    return indexReadErr(e);
  }
}

/** Unified diff → row contract → {@link runApplyFromDiffText} (CLI `--diff-input` twin). */
export async function handleApplyDiffInput(
  args: ApplyDiffInputArgs,
  root: string,
): Promise<ToolResult> {
  try {
    const dryRun = args.dry_run === true;
    const consentErr = assertApplyTransportConsent(dryRun, args.yes);
    if (consentErr !== undefined) return err(consentErr);

    const { payload } = await runApplyFromDiffText({
      projectRoot: root,
      diffText: args.diff_text,
      dryRun,
      commitMessage: args.commit_message,
    });
    const gitErr = maybeGitCommitAfterApply(payload, args.commit_message, root);
    if (gitErr !== undefined) return err(gitErr, 400);
    return ok(payload);
  } catch (e) {
    if (e instanceof ApplyRunError) return err(e.message, 400);
    return indexReadErr(e);
  }
}

/** Agent-in-the-loop apply — explicit row contract (Step 8). */
export async function handleApplyRows(
  args: ApplyRowsArgs,
  root: string,
): Promise<ToolResult> {
  try {
    const dryRun = args.dry_run === true;
    const consentErr = assertApplyTransportConsent(dryRun, args.yes);
    if (consentErr !== undefined) return err(consentErr);

    const { payload } = await runApplyFromRows({
      projectRoot: root,
      rows: args.rows,
      dryRun,
    });
    return ok(payload);
  } catch (e) {
    if (e instanceof ApplyRunError) return err(e.message, 400);
    return indexReadErr(e);
  }
}

// === ingest_coverage ========================================================

export const ingestCoverageArgsSchema = {
  path: z.string().min(1, "path must be a non-empty string"),
  runtime: z.boolean().optional(),
};

export interface IngestCoverageArgs {
  path: string;
  runtime?: boolean;
}

export async function handleIngestCoverage(
  args: IngestCoverageArgs,
  root: string,
): Promise<ToolResult> {
  try {
    const db = openDb();
    let outcome: Awaited<ReturnType<typeof runIngestCoverageOnDb>>;
    try {
      outcome = await runIngestCoverageOnDb(db, {
        projectRoot: root,
        path: args.path,
        runtime: args.runtime,
        // MCP + HTTP callers are untrusted: refuse payload paths that escape
        // the project root instead of reading arbitrary files (#397).
        confineToRoot: true,
      });
    } finally {
      closeDb(db);
    }
    if (!outcome.ok) return err(outcome.error);
    return ok(outcome.result);
  } catch (e) {
    return err(e instanceof Error ? e.message : String(e), 500);
  }
}

// === ingest_churn ===========================================================

export const ingestChurnArgsSchema = {
  path: z.string().min(1, "path must be a non-empty string"),
};

export interface IngestChurnArgs {
  path: string;
}

export function handleIngestChurn(
  args: IngestChurnArgs,
  root: string,
): ToolResult {
  try {
    const db = openDb();
    try {
      createSchema(db);
      const indexedCount =
        db.query<{ n: number }>("SELECT COUNT(*) AS n FROM files").get()?.n ??
        0;
      if (indexedCount === 0) {
        return err(
          "codemap ingest-churn: no indexed files — run `codemap` or `codemap --full` first",
        );
      }
      const outcome = ingestChurnFromJsonFile(db, {
        projectRoot: root,
        path: args.path,
        manual: true,
        // MCP + HTTP callers are untrusted: refuse payload paths that escape
        // the project root instead of reading arbitrary files (#397).
        confineToRoot: true,
      });
      if (!outcome.ok) return err(outcome.error);
      return ok({
        ingested: outcome.ingested,
        preserved_unindexed: outcome.preserved_unindexed,
        // Deprecated alias, same value: pre-#380 MCP/HTTP callers read it.
        skipped_unindexed: outcome.preserved_unindexed,
        shadowed: outcome.shadowed,
        dropped_paths: outcome.dropped_paths,
        sourcePath: outcome.sourcePath,
      });
    } finally {
      closeDb(db);
    }
  } catch (e) {
    return err(e instanceof Error ? e.message : String(e), 500);
  }
}

// === shared format helpers ===================================================

/**
 * Reject formatted-output combinations that
 * change the output shape away from a flat row list. Mirrors the CLI
 * parser's `formatIncompatibility` for the tool wrapper layer.
 */
function badgeStyleIncompatibility(
  fmt: QueryArgs["format"] | undefined,
  args: { badge_style?: BadgeStyle },
): string | undefined {
  if (args.badge_style === undefined || args.badge_style === "markdown") {
    return undefined;
  }
  if (fmt !== "badge") {
    return "codemap: badge_style is only valid with format=badge.";
  }
  return undefined;
}

function formatToolIncompatibility(
  fmt:
    | "sarif"
    | "annotations"
    | "mermaid"
    | "diff"
    | "diff-json"
    | "codeclimate"
    | "badge",
  args: { summary?: boolean; group_by?: GroupByMode },
): string | undefined {
  const offenders: string[] = [];
  if (args.summary === true) offenders.push("summary");
  if (args.group_by !== undefined) offenders.push("group_by");
  if (offenders.length === 0) return undefined;
  return `codemap: format=${fmt} cannot be combined with ${offenders.join(", ")} (different output shapes — formatted outputs only support flat row lists).`;
}

function runFormattedQuery(args: {
  sql: string;
  recipeId: string | undefined;
  recipeActions: ReadonlyArray<unknown> | undefined;
  changedFiles: Set<string> | undefined;
  bindValues?: ResolvedRecipeParamValue[] | undefined;
  format:
    | "sarif"
    | "annotations"
    | "mermaid"
    | "diff"
    | "diff-json"
    | "codeclimate"
    | "badge";
  badgeStyle?: BadgeStyle | undefined;
  adHoc?: boolean;
  root: string;
}): ToolResult {
  const payload = executeQuery({
    sql: args.sql,
    adHoc: args.adHoc === true,
    changedFiles: args.changedFiles,
    recipeActions: args.recipeActions,
    recipeId: args.recipeId,
    bindValues: args.bindValues,
    root: args.root,
  });
  if (isEnginePayloadError(payload)) return err(payload.error);
  if (!Array.isArray(payload)) {
    return err("codemap: internal — formatted output requires flat row list.");
  }
  const rows = payload as Record<string, unknown>[];
  const locWarning = noLocatableFindingsWarning(args.format, rows);
  if (locWarning !== undefined) console.error(locWarning);
  if (args.format === "sarif") {
    const catalog =
      args.recipeId !== undefined
        ? getQueryRecipeCatalogEntry(args.recipeId)
        : undefined;
    const text = formatSarif({
      rows,
      recipeId: args.recipeId,
      recipeDescription: catalog?.description,
      recipeBody: catalog?.body,
    });
    return { ok: true, format: "sarif", payload: text };
  }
  if (args.format === "mermaid") {
    try {
      const text = formatMermaid({ rows, recipeId: args.recipeId });
      return { ok: true, format: "mermaid", payload: text };
    } catch (e) {
      return err(e instanceof Error ? e.message : String(e));
    }
  }
  if (args.format === "diff") {
    const text = formatDiff({ rows, projectRoot: args.root });
    return { ok: true, format: "diff", payload: text };
  }
  if (args.format === "diff-json") {
    const text = formatDiffJson({ rows, projectRoot: args.root });
    return { ok: true, format: "diff-json", payload: text };
  }
  if (args.format === "codeclimate") {
    const text = formatCodeClimate({ rows, recipeId: args.recipeId });
    return { ok: true, format: "codeclimate", payload: text };
  }
  if (args.format === "badge") {
    const formatOpts = { rows, recipeId: args.recipeId };
    const style = args.badgeStyle ?? "markdown";
    const text =
      style === "json" ? formatBadgeJson(formatOpts) : formatBadge(formatOpts);
    return { ok: true, format: "badge", payload: text, badgeStyle: style };
  }
  const text = formatAnnotations({
    rows,
    recipeId: args.recipeId,
  });
  return { ok: true, format: "annotations", payload: text };
}
