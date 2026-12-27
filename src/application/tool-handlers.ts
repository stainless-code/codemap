import { existsSync } from "node:fs";
import { join } from "node:path";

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
import { toProjectPath } from "../repo-paths";
import { getCodemapConfig, getProjectRoot, isEphemeralMode } from "../runtime";
import {
  affectedMaxDepth,
  executeAffectedTests,
  joinChangedPaths,
  resolveAffectedChangedPaths,
  summarizeAffected,
} from "./affected-engine";
import { affectedTestsScope } from "./affected-tests-query";
import { answerActions } from "./answer-notes";
import type { AnswerNotes } from "./answer-notes";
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
import { DEFAULT_CHANGE_LIMIT, withChangeFacts } from "./change-facts";
import { renderChangeFacts } from "./change-facts-markdown";
import { CHANGE_FACTS } from "./change-facts-name";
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
  gatesToRun,
  STARTER_GATES_HINT,
  noGatesAtBase,
  GATE_FORMATS,
  requireGateBase,
  requiresBaseSnapshot,
  runGates,
} from "./gate-engine";
import type { GateEnvelope, GateFormat } from "./gate-engine";
import {
  GatePreflightError,
  readBaseLimitsForLoadedConfig,
  readWorkingTreeLimits,
  refuseCommittedIndex,
} from "./gate-limits";
import type { GateLimits } from "./gate-limits";
import { findImpact, ImpactScopeError } from "./impact-engine";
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
  formatQueryRows,
  formattedOutputIncompatibility,
  noLocatableFindingsWarning,
  unusableRowsWarning,
} from "./output-formatters";
import {
  baselineQueryIncompatibility,
  compareQueryBaseline,
  unmeasuredBaselineMessage,
} from "./query-baseline";
import { executeQuery } from "./query-engine";
import {
  assertSchemaIsCurrent,
  checkIndexFreshness,
  isWatchedIndexCurrent,
  readFreshLookup,
  readPreparedQuery,
} from "./query-freshness";
import {
  buildRecipeScope,
  getQueryRecipeActionsRendered,
  getQueryRecipeIdentity,
  getQueryRecipeParams,
  brokenRecipeError,
  RecipeError,
  getQueryRecipeSql,
  unknownQueryRecipeMessage,
} from "./query-recipes";
import { buildMeasureQuery } from "./recipe-measure";
import type { MeasureQuery } from "./recipe-measure";
import { readAnswerNotices } from "./recipe-notices";
import type { AnswerNotices } from "./recipe-notices";
import { resolveRecipeParams } from "./recipe-params";
import type {
  RecipeParamValues,
  ResolvedRecipeParamValue,
} from "./recipe-params";
import { tryRecordRecipeRun } from "./recipe-recency";
import { refreshStaleIndex, runExclusiveIndexOperation } from "./run-index";
import { hasIndexAt, readsChurn } from "./scoped-index";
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
import { STATE_CONFIG_BASENAMES } from "./state-dir";
import {
  composeExploreResult,
  composeNodeResult,
  composeTraceResult,
  executeCallPath,
} from "./trace-engine";
import { missingCallsNotice } from "./unread-files";
import { computeValidateRows } from "./validate-engine";
import {
  collectInlineCitations,
  validateSurfaceForVerify,
  verifySurface,
  describeVersion,
} from "./verify-engine";
import { isIndexFreshForCall } from "./watcher";

export type ToolResult =
  | ((
      | { format: "json"; payload: unknown }
      | {
          format:
            | "sarif"
            | "annotations"
            | "markdown"
            | "mermaid"
            | "diff"
            | "diff-json"
            | "codeclimate";
          payload: string;
        }
      | { format: "badge"; payload: string; badgeStyle: BadgeStyle }
    ) & { ok: true } & AnswerNotes)
  | { ok: false; error: string; status?: ErrorStatus };

type ErrorStatus = 400 | 404 | 500 | 503;

export type PreparedToolResult = ToolResult & {
  queryFreshness?: IndexFreshness;
  freshnessSettled?: boolean;
};

export async function withPreparedQuery(
  query: () => ToolResult,
  scope?: PreparedQueryScope | undefined,
  needsChurn?: boolean | undefined,
): Promise<PreparedToolResult> {
  try {
    return await readPreparedQuery(withFreshness(query), {
      scope,
      readsChurn: needsChurn,
    });
  } catch (error) {
    return indexReadErr(error);
  }
}

async function withFreshLookup(
  tool: string,
  answer: () => ToolResult,
  scope?: PreparedQueryScope,
  needsChurn?: boolean,
): Promise<PreparedToolResult> {
  try {
    return await readFreshLookup(
      tool,
      withFreshness(answer),
      scope,
      needsChurn,
    );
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

const ok = (payload: unknown, notes?: AnswerNotes): ToolResult => ({
  ok: true,
  format: "json",
  payload,
  ...notes,
});
const err = (error: string, status: ErrorStatus = 400) => ({
  ok: false as const,
  error,
  status,
});

export function indexErrorStatus(error: unknown): ErrorStatus {
  if (error instanceof IndexBuildingError) return 503;
  if (error instanceof IndexLockHeldError) return 503;
  if (error instanceof PartialIndexError) return 400;
  if (error instanceof ImpactScopeError) return 400;
  return error instanceof RecipeError ? 404 : 500;
}

function indexReadErr(error: unknown) {
  return err(
    error instanceof Error ? error.message : String(error),
    indexErrorStatus(error),
  );
}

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

/** Memoised per (root, ref) pair so a batch with N items sharing the same ref does one git invocation instead of N. */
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

function isEnginePayloadError(payload: unknown): payload is { error: string } {
  return (
    payload !== null &&
    typeof payload === "object" &&
    !Array.isArray(payload) &&
    "error" in payload &&
    typeof (payload as { error: unknown }).error === "string"
  );
}

function tryGetGitRefSafe(): string | null {
  try {
    const sha = getCurrentCommit();
    return sha || null;
  } catch {
    return null;
  }
}

function toolArgs<Shape extends z.ZodRawShape>(shape: Shape) {
  return z.strictObject(shape, {
    error: (issue) =>
      issue.code === "unrecognized_keys"
        ? unknownArgumentsMessage(
            issue.keys as string[],
            issue.input as Record<string, unknown>,
            Object.keys(shape),
          )
        : undefined,
  });
}

function unknownArgumentsMessage(
  unknown: string[],
  input: Record<string, unknown>,
  known: string[],
): string {
  const recipeParams =
    known.includes("params") && typeof input.recipe === "string"
      ? (getQueryRecipeParams(input.recipe) ?? [])
      : [];
  const misplaced = recipeParams
    .filter(({ name }) => unknown.includes(name))
    .map(({ name }) => [name, input[name]]);
  return [
    `unknown argument ${unknown.map((key) => `"${key}"`).join(", ")}.`,
    ...(misplaced.length > 0
      ? [
          `Parameters of the recipe go into params: ${JSON.stringify(Object.fromEntries(misplaced))}.`,
        ]
      : []),
    `Known arguments: ${known.join(", ") || "none"}.`,
  ].join(" ");
}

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
  toolArgs({
    sql: z.string().min(1, "sql must be a non-empty string"),
    summary: z.boolean().optional(),
    changed_since: z.string().optional(),
    group_by: groupByEnum.optional(),
  }),
]);

export const queryArgsSchema = toolArgs({
  sql: z.string().min(1, "sql must be a non-empty string"),
  summary: z.boolean().optional(),
  changed_since: z.string().optional(),
  group_by: groupByEnum.optional(),
  format: formatEnum.optional(),
  badge_style: badgeStyleEnum.optional(),
  baseline: z.string().min(1).optional(),
});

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
  return withNotices({ sql: args.sql }, root, (isMeasured) =>
    answerQuery(args, root, isMeasured),
  );
}

function answerQuery(
  args: QueryArgs,
  root: string,
  isMeasured: boolean,
): ToolResult {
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
        isMeasured,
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
        adHoc: true,
        changedFiles: changed as Set<string> | undefined,
        format: args.format,
        badgeStyle: args.badge_style,
        isMeasured,
        root,
      });
    }
    const payload = executeQuery({
      sql: args.sql,
      summary: args.summary,
      isMeasured,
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

export const queryRecipeArgsSchema = toolArgs({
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
  position: z
    .boolean()
    .optional()
    .describe(
      "For recipes that measure something. Adds `measured` (the name of the measured column), `position_pct` (things in this project with a smaller value / all compared x 100, rounded down; equal values share it) and `compared_with` (what was compared). Tests and other code are compared apart; params that only shorten the list don't change what is compared. `position_pct` is null with fewer than 20 things to compare, and for a value that wasn't measured.",
    ),
  base: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Git ref, for recipes that measure something. Adds `measured` and `base_value`, the value at the merge base of this ref and HEAD. `base_value` is null when the thing is new, moved or renamed, wasn't measured there, or when the file has two of that name, now or there. Refused for recipes that read coverage or Git history, and when the merge base has other settings that decide what is counted.",
    ),
});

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
  position?: boolean;
  base?: string;
}

export function answerPreparedRecipe(
  args: QueryRecipeArgs,
  root: string,
): Promise<PreparedToolResult> {
  const asksForMeasure = args.position === true || args.base !== undefined;
  if (!asksForMeasure || getQueryRecipeSql(args.recipe) === undefined) {
    return withPreparedQuery(
      () => handleQueryRecipe(args, root),
      buildRecipeScope(args.recipe, args.params, root),
    );
  }
  return withOneWait(async () => {
    const refusal = measureIncompatibility(args);
    if (refusal !== undefined) return err(refusal);
    let query: MeasureQuery;
    try {
      query = await buildMeasureQuery({
        recipeId: args.recipe,
        params: args.params,
        position: args.position === true,
        base: args.base,
        root,
      });
    } catch (error) {
      return err(error instanceof Error ? error.message : String(error));
    }
    return withPreparedQuery(
      () => handleQueryRecipe(args, root, query),
      undefined,
      readsChurn(query),
    );
  });
}

function measureIncompatibility(args: QueryRecipeArgs): string | undefined {
  const offenders: string[] = [];
  if (args.summary === true) offenders.push("summary");
  if (args.baseline !== undefined) offenders.push("baseline");
  return offenders.length === 0
    ? undefined
    : `codemap: position and base add columns to the rows of a recipe; they do not compose with ${offenders.join(", ")}.`;
}

export function handleQueryRecipe(
  args: QueryRecipeArgs,
  root: string,
  query?: MeasureQuery,
): ToolResult {
  return withNotices(args, root, (isMeasured) =>
    answerQueryRecipe(args, root, query, isMeasured),
  );
}

interface NoticeArgs {
  recipe?: string | undefined;
  sql?: string | undefined;
  params?: RecipeParamValues | undefined;
  changed_since?: string | undefined;
}

function readNotices(
  { recipe, sql: ownSql, params, changed_since }: NoticeArgs,
  root: string,
): AnswerNotices | undefined {
  const sql = recipe === undefined ? ownSql : getQueryRecipeSql(recipe);
  const resolved = resolveRecipeParams({
    recipeId: recipe ?? "",
    declared: recipe === undefined ? [] : getQueryRecipeParams(recipe),
    provided: params,
    projectRoot: root,
  });
  const changedFiles = makeChangedFilesResolver(root)(changed_since);
  if (sql === undefined || !resolved.ok) return undefined;
  if (changedFiles !== undefined && "error" in changedFiles) return undefined;
  return readAnswerNotices(
    { sql, recipeId: recipe, bindValues: resolved.values, changedFiles },
    root,
  );
}

function withNotices(
  args: NoticeArgs,
  root: string,
  answer: (isMeasured: boolean) => ToolResult,
): ToolResult {
  let notices: AnswerNotices | undefined;
  try {
    notices = readNotices(args, root);
  } catch (error) {
    return err(error instanceof Error ? error.message : String(error));
  }
  return withWarnings(
    answer(notices?.notMeasured === undefined),
    notices?.messages ?? [],
  );
}

function withWarnings(
  result: ToolResult,
  messages: readonly string[],
): ToolResult {
  return !result.ok || messages.length === 0
    ? result
    : { ...result, generalWarning: messages.join(" ") };
}

function answerQueryRecipe(
  args: QueryRecipeArgs,
  root: string,
  measure: MeasureQuery | undefined,
  isMeasured: boolean,
): ToolResult {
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
      projectRoot: root,
    });
    if (!resolvedParams.ok) return err(resolvedParams.error);
    const query = measure ?? { sql, bindValues: resolvedParams.values };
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
        isMeasured,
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
        ...query,
        recipeId: args.recipe,
        changedFiles: changed as Set<string> | undefined,
        format: args.format,
        badgeStyle: args.badge_style,
        isMeasured,
        root,
      });
      if (result.ok) tryRecordRecipeRun(args.recipe);
      return result;
    }
    const payload = executeQuery({
      ...query,
      summary: args.summary,
      isMeasured,
      changedFiles: changed as Set<string> | undefined,
      groupBy: args.group_by,
      recipeId: args.recipe,
      root,
    });
    if (isEnginePayloadError(payload)) return err(payload.error);
    tryRecordRecipeRun(args.recipe);
    if (Array.isArray(payload)) {
      return ok(payload, answerActions(payload, recipeActions));
    }
    if ("group_by" in payload) {
      const groupedRows = (
        payload.groups as Array<{ rows?: unknown[] }>
      ).flatMap((group) => group.rows ?? []);
      return ok({ ...payload, ...answerActions(groupedRows, recipeActions) });
    }
    return ok(payload);
  } catch (e) {
    return err(e instanceof Error ? e.message : String(e), 500);
  }
}

export const queryBatchArgsSchema = toolArgs({
  statements: z.array(batchItemSchema).min(1),
  summary: z.boolean().optional(),
  changed_since: z.string().optional(),
  group_by: groupByEnum.optional(),
});

export interface QueryBatchArgs {
  statements: z.infer<typeof batchItemSchema>[];
  summary?: boolean;
  changed_since?: string;
  group_by?: GroupByMode;
}

export function answerQueryBatch(
  args: QueryBatchArgs,
  root: string,
): { results: unknown[]; messages: string[] } {
  const resolveChanged = makeChangedFilesResolver(root);
  const messages = new Set<string>();
  const results = args.statements.map((item) => {
    try {
      const merged = mergeBatchItem(item, args);
      const changed = resolveChanged(merged.changed_since);
      if (changed && typeof changed === "object" && "error" in changed) {
        return { error: changed.error };
      }
      const notices = readNotices({ sql: merged.sql }, root);
      const payload = executeQuery({
        sql: merged.sql,
        summary: merged.summary,
        isMeasured: notices?.notMeasured === undefined,
        changedFiles: changed as Set<string> | undefined,
        groupBy: merged.group_by,
        adHoc: true,
        root,
      });
      if (!isEnginePayloadError(payload)) {
        for (const message of notices?.messages ?? []) messages.add(message);
      }
      return payload;
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  });
  return { results, messages: [...messages] };
}

export function handleQueryBatch(
  args: QueryBatchArgs,
  root: string,
): ToolResult {
  try {
    const { results, messages } = answerQueryBatch(args, root);
    return withWarnings(ok(results), messages);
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

export const decisionSurfaceArgsSchema = toolArgs({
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
});

export interface DecisionSurfaceArgs {
  recipe?: string;
  sql?: string;
  params?: RecipeParamValues;
  changed_since?: string;
}

export function handleDecisionSurface(
  args: DecisionSurfaceArgs,
  root: string,
): ToolResult {
  return withNotices(args, root, () => answerDecisionSurface(args, root));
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
        projectRoot: root,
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

export const verifyArgsSchema = toolArgs({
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
});

export interface VerifyArgs {
  surface: Record<string, unknown> | DecisionSurfaceDocument;
  cite?: string[];
  text?: string;
}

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

export const gateArgsSchema = toolArgs({
  base: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "Git ref. The gates, limits and project recipes then come from its merge base with HEAD, and the answer says what this change does to them. Needed for introduced or changed scopes.",
    ),
  format: z
    .enum(["json", ...GATE_FORMATS])
    .optional()
    .describe("Output format. Defaults to JSON."),
});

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
  limits?: GateLimits | undefined;
}

interface GateOptOutWhy {
  flag: boolean;
  config: boolean;
  flagName: string;
}

function gatePreflight(
  gates: readonly GateConfig[],
  base: GateLimits["base"],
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

async function readGateFreshnessLocked(
  realCheck: boolean,
): Promise<IndexFreshness | null> {
  const db = openReadonlyDb();
  try {
    return realCheck
      ? await checkIndexFreshness(db, "gate results")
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
        const freshness = await readGateFreshnessLocked(true);
        const value = await read();
        return { value, freshness: reportableGateFreshness(freshness) };
      },
      { allowUpgrade: false },
    );
  });
}

async function refuseUnusableGateIndex(why: GateOptOutWhy): Promise<void> {
  await withGateOptOut(why, async () => undefined);
}

export async function runPreparedGate(
  args: GateArgs,
  opts: GatePreparedOptions = {},
): Promise<GatePreparedOutcome> {
  const config = getCodemapConfig();
  const limits =
    opts.limits ??
    (args.base === undefined
      ? readWorkingTreeLimits(config)
      : await readBaseLimitsForLoadedConfig(args.base, config));
  const { base } = limits;
  const { root } = config;
  const gates = gatesToRun(limits);
  if (base !== undefined && !config.ephemeral) refuseCommittedIndex(config);
  if (gates.length === 0) {
    const none =
      base === undefined
        ? `No gates are configured (looked in ${STATE_CONFIG_BASENAMES.map((basename) => join(config.stateDir, basename)).join(", ")}).`
        : noGatesAtBase(base.sha);
    const envelope: GateEnvelope = {
      status: "pass",
      generalWarning: `${none} ${STARTER_GATES_HINT}`,
      ...(base && { changes: base.changes }),
      gates: [],
    };
    if (isEphemeralMode()) return { envelope, freshness: null };
    return await withCompleteIndex(
      "codemap gate",
      () => ({ envelope, freshness: null }),
      { mayBeAbsent: true },
    );
  }
  gatePreflight(limits.gates, base);

  if (isEphemeralMode()) {
    if (opts.noAutoIndex === true) {
      throw new Error(EPHEMERAL_NO_AUTO_INDEX_MESSAGE);
    }
    return await runExclusive(async () => {
      await ensureEphemeralIndexInOperation();
      return {
        envelope: await runGates(limits, root),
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
        const envelope = await runGates(limits, root);
        return { envelope, freshness: reportableGateFreshness(freshness) };
      });
    }
    const refreshFreshness = await readPreparedQuery((freshness) => freshness);
    let finalFreshness: IndexFreshness | null = null;
    const envelope = await runGates(limits, root, (read) =>
      runExclusiveIndexOperation(async () => {
        finalFreshness = await readGateFreshnessLocked(false);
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
      runGates(limits, root),
    );
    return { envelope: value, freshness };
  }

  await refuseUnusableGateIndex(why);
  let finalFreshness: IndexFreshness | null = null;
  const envelope = await runGates(limits, root, (read) =>
    runExclusiveIndexOperation(async () => {
      finalFreshness = await readGateFreshnessLocked(true);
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
    (error.message.startsWith("codemap gate: no index") ||
      /requires --base/.test(error.message) ||
      error.message.startsWith('Gate "') ||
      error.message.startsWith("ephemeral mode can't evaluate"))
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

export const auditArgsSchema = toolArgs({
  baseline_prefix: z.string().optional(),
  base: z.string().optional(),
  baselines: toolArgs({
    files: z.string().optional(),
    dependencies: z.string().optional(),
    deprecated: z.string().optional(),
  }).optional(),
  summary: z.boolean().optional(),
  no_index: z.boolean().optional(),
});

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
  try {
    const isCurrent =
      args.no_index ??
      (isIndexFreshForCall() && (await isWatchedIndexCurrent()));
    if (!isCurrent) {
      await withinIndexWait(refreshStaleIndex);
    }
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
          closeDb(db, { readonly: true });
        }
      },
      { allowUpgrade: false },
    );
  } catch (e) {
    return indexReadErr(e);
  }
}

export const changesArgsSchema = toolArgs({
  base: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Git ref. The change starts at the merge base of this ref and HEAD (default HEAD: uncommitted work) and ends at the working tree.",
    ),
  limit: z
    .number()
    .int()
    .min(-1)
    .optional()
    .describe(
      `Declarations to list (default ${DEFAULT_CHANGE_LIMIT}, -1 for all).`,
    ),
  format: z.enum(["markdown", "json"]).optional(),
});

export interface ChangesArgs {
  base?: string | undefined;
  limit?: number | undefined;
  format?: "markdown" | "json" | undefined;
}

export function handleChanges(
  { base = "HEAD", limit = DEFAULT_CHANGE_LIMIT, format }: ChangesArgs,
  root: string,
): Promise<PreparedToolResult> {
  return withOneWait(async () => {
    try {
      return await withChangeFacts({ base, limit, root }, (read) =>
        withFreshLookup(`codemap ${CHANGE_FACTS}`, () => {
          const db = openReadonlyDb();
          try {
            const facts = read(db);
            return format === "json"
              ? ok(facts)
              : {
                  ok: true,
                  format: "markdown",
                  payload: renderChangeFacts(facts),
                };
          } finally {
            closeDb(db, { readonly: true });
          }
        }),
      );
    } catch (error) {
      return err(error instanceof Error ? error.message : String(error));
    }
  });
}

export const contextArgsSchema = toolArgs({
  compact: z.boolean().optional(),
  intent: z.string().optional(),
  include_snippets: z.boolean().optional(),
  include_codebase_map: z.boolean().optional(),
});

export interface ContextArgs {
  compact?: boolean;
  intent?: string;
  include_snippets?: boolean;
  include_codebase_map?: boolean;
}

export function handleContext(args: ContextArgs): Promise<PreparedToolResult> {
  const answer = () => {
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
  };
  // It counts the rows of `file_churn`.
  return withFreshLookup("codemap context", answer, undefined, true);
}

export const validateArgsSchema = toolArgs({
  paths: z.array(z.string()).optional(),
});

export interface ValidateArgs {
  paths?: string[];
}

export async function handleValidate(args: ValidateArgs): Promise<ToolResult> {
  try {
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

export const saveBaselineArgsSchema = toolArgs({
  name: z.string().min(1, "name must be a non-empty string"),
  sql: z.string().optional(),
  recipe: z.string().optional(),
  params: queryRecipeArgsSchema.shape.params,
});

export interface SaveBaselineArgs {
  name: string;
  sql?: string;
  recipe?: string;
  params?: RecipeParamValues;
}

export function handleSaveBaseline(
  args: SaveBaselineArgs,
  root: string,
): ToolResult {
  try {
    if ((args.sql == null) === (args.recipe == null)) {
      return err("save_baseline: pass exactly one of `sql` or `recipe`.");
    }
    const sql = args.sql ?? getQueryRecipeSql(args.recipe!);
    if (sql === undefined) {
      return err(
        brokenRecipeError(args.recipe!) ??
          `save_baseline: unknown recipe "${args.recipe}". List available recipes via the codemap://recipes resource.`,
        404,
      );
    }
    const recipeId = args.recipe ?? null;
    const resolved = resolveRecipeParams({
      recipeId: args.recipe ?? "",
      declared: args.recipe == null ? [] : getQueryRecipeParams(args.recipe),
      provided: args.params,
      projectRoot: root,
    });
    if (!resolved.ok) return err(resolved.error);
    const notMeasured = readNotices(args, root)?.notMeasured;
    if (notMeasured !== undefined) {
      return err(unmeasuredBaselineMessage(args.name, notMeasured));
    }
    const payload = executeQuery({
      sql,
      bindValues: resolved.values,
      root,
      recipeId: args.recipe,
      adHoc: recipeId === null,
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

export const listBaselinesArgsSchema = toolArgs({});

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

export const dropBaselineArgsSchema = toolArgs({
  name: z.string().min(1, "name must be a non-empty string"),
});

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

export const showArgsSchema = toolArgs({
  name: z.string().min(1, "name must be a non-empty string").optional(),
  kind: z.string().optional(),
  in: z.string().optional(),
  query: z.string().min(1, "query must be a non-empty string").optional(),
  with_fts: z.boolean().optional(),
});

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

export const snippetArgsSchema = toolArgs({
  name: z.string().min(1, "name must be a non-empty string").optional(),
  kind: z.string().optional(),
  in: z.string().optional(),
  query: z.string().min(1, "query must be a non-empty string").optional(),
  with_fts: z.boolean().optional(),
});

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

export const affectedArgsSchema = toolArgs({
  paths: z.array(z.string()).optional(),
  changed_since: z.string().optional(),
  test_glob: z.string().optional(),
  max_depth: z.number().int().nonnegative().optional(),
  test_glob_only: z.boolean().optional(),
});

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

    const scope = affectedTestsScope({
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
        scannedGraph: scope.scannedGraph,
      });
      if (!result.ok) return err(result.error);
      const affectedSummary = summarizeAffected({
        changedPaths,
        maxDepth: args.max_depth,
        tests: result.rows.length,
        scannedGraph: scope.scannedGraph,
      });
      const { ok: _ok, rows, ...notes } = result;
      return ok(rows, { ...notes, affectedSummary });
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

    return await withPreparedQuery(run, scope, false);
  } catch (e) {
    return indexReadErr(e);
  }
}

export const impactArgsSchema = toolArgs({
  target: z.string().min(1, "target must be a non-empty string"),
  direction: z.enum(["up", "down", "both"]).optional(),
  via: z.enum(["dependencies", "calls", "imports", "all"]).optional(),
  depth: z.number().int().nonnegative().optional(),
  limit: z.number().int().positive().optional(),
  in: z.string().min(1).optional(),
  summary: z.boolean().optional(),
});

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
  return withFreshLookup("codemap impact", () => {
    const db = openReadonlyDb();
    try {
      const inPath =
        args.in !== undefined && args.in.length > 0
          ? toProjectPath(getProjectRoot(), args.in)
          : undefined;
      const result = findImpact(db, {
        target: args.target,
        direction: args.direction,
        via: args.via,
        depth: args.depth,
        limit: args.limit,
        inPath,
        readUnreadFilesNotice: () => missingCallsNotice(getProjectRoot()),
      });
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

export const traceArgsSchema = toolArgs({
  from: z.string().min(1, "from must be a non-empty string"),
  to: z.string().min(1, "to must be a non-empty string"),
  max_depth: z.number().int().nonnegative().optional(),
  via: z.enum(["calls", "dependencies", "all"]).optional(),
  budget_chars: z.number().int().positive().optional(),
});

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

export const exploreArgsSchema = toolArgs({
  names: z
    .array(z.string().min(1))
    .min(1, "names must contain at least one symbol"),
  depth: z.number().int().nonnegative().optional(),
  kind: z.string().optional(),
  budget_chars: z.number().int().positive().optional(),
});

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
    return ok(
      composeExploreResult({
        root,
        names: args.names,
        depth: args.depth,
        kind: args.kind,
        budgetChars: args.budget_chars,
      }),
    );
  });
}

export const nodeArgsSchema = toolArgs({
  name: z.string().min(1, "name must be a non-empty string"),
  kind: z.string().optional(),
  in: z.string().optional(),
  include_snippets: z.boolean().optional(),
  budget_chars: z.number().int().positive().optional(),
});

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
        ? toProjectPath(root, args.in)
        : undefined;
    return ok(
      composeNodeResult({
        root,
        name: args.name,
        kind: args.kind,
        inPath,
        includeSnippets: args.include_snippets,
        budgetChars: args.budget_chars,
      }),
    );
  });
}

export { applyRowSchema };

export const applyArgsSchema = toolArgs({
  recipe: z.string().min(1, "recipe must be a non-empty string"),
  params: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
    .optional(),
  dry_run: z.boolean().optional(),
  yes: z.boolean().optional(),
  force: z.boolean().optional(),
  until_empty: z.boolean().optional(),
  max_passes: z.number().int().positive().optional(),
  commit_message: z.string().min(1).optional(),
});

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

export const applyDiffInputArgsSchema = toolArgs({
  diff_text: z.string().min(1),
  dry_run: z.boolean().optional(),
  yes: z.boolean().optional(),
  commit_message: z.string().min(1).optional(),
});

export interface ApplyDiffInputArgs {
  diff_text: string;
  dry_run?: boolean;
  yes?: boolean;
  commit_message?: string;
}

export const applyRowsArgsSchema = toolArgs({
  rows: applyRowsArraySchema,
  dry_run: z.boolean().optional(),
  yes: z.boolean().optional(),
});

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

export const ingestCoverageArgsSchema = toolArgs({
  path: z.string().min(1, "path must be a non-empty string"),
  runtime: z.boolean().optional(),
});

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

export const ingestChurnArgsSchema = toolArgs({
  path: z.string().min(1, "path must be a non-empty string"),
});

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
        confineToRoot: true,
      });
      if (!outcome.ok) return err(outcome.error);
      return ok({
        ingested: outcome.ingested,
        preserved_unindexed: outcome.preserved_unindexed,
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
  return formattedOutputIncompatibility(`codemap: format=${fmt}`, offenders);
}

function runFormattedQuery(args: {
  sql: string;
  recipeId: string | undefined;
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
  isMeasured: boolean;
  adHoc?: boolean;
  root: string;
}): ToolResult {
  const payload = executeQuery({
    sql: args.sql,
    adHoc: args.adHoc === true,
    changedFiles: args.changedFiles,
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
  const unusableWarning = unusableRowsWarning(args.format, rows);
  if (unusableWarning !== undefined) console.error(unusableWarning);
  const formatted = formatQueryRows({
    rows,
    format: args.format,
    recipeId: args.recipeId,
    badgeStyle: args.badgeStyle,
    isMeasured: args.isMeasured,
    projectRoot: args.root,
  });
  if (!formatted.ok) return err(formatted.error);
  if (args.format === "badge") {
    return {
      ok: true,
      format: "badge",
      payload: formatted.text,
      badgeStyle: formatted.badgeStyle ?? "markdown",
    };
  }
  return { ok: true, format: args.format, payload: formatted.text };
}
