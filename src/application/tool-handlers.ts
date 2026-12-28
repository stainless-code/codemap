import { existsSync } from "node:fs";
import { join } from "node:path";

import { z } from "zod";

import type { GateConfig } from "../config";
import {
  closeDb,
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
import { removedMessage } from "../renames";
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
import { applyRowsArraySchema } from "./apply-row-schema";
import {
  applyInputError,
  ApplyRunError,
  gitCommitAfterApplyIfEligible,
  runApplyFromRecipe,
  runApplyFromRows,
  runApplyUntilEmpty,
} from "./apply-run";
import type { ApplyRunResult } from "./apply-run";
import {
  DEFAULT_CHANGE_BASE,
  DEFAULT_CHANGE_LIMIT,
  withChangeFacts,
} from "./change-facts";
import { renderChangeFacts } from "./change-facts-markdown";
import { CHANGE_FACTS } from "./change-facts-name";
import type { SettingsOfChange } from "./change-settings";
import { buildContextEnvelope } from "./context-engine";
import {
  buildDecisionSurfaceForQuery,
  DECISION_SURFACE_VERSION,
} from "./decision-surface";
import type { DecisionSurfaceDocument } from "./decision-surface";
import { ensureEphemeralIndexInOperation, runExclusive } from "./ephemeral";
import { withoutRunningConfig } from "./follow-entry-files";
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
import {
  findHitsForSql,
  findHitsOfRecipe,
  withQueryTables,
} from "./hits-table";
import type { Hits } from "./hits-table";
import { findImpact } from "./impact-answer";
import { ImpactScopeError } from "./impact-engine";
import { formatImpact } from "./impact-text";
import { PartialIndexError } from "./index-coverage";
import { getCurrentCommit } from "./index-engine";
import type { IndexFreshness } from "./index-freshness";
import { computeIndexFreshness } from "./index-freshness";
import { assertReadableIndex, withCompleteIndex } from "./index-guard";
import { IndexLockHeldError } from "./index-lock";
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
import { runExclusiveIndexOperation } from "./run-index";
import { hasIndexAt, readsChurn } from "./scoped-index";
import type { PreparedQueryScope } from "./scoped-index";
import { searchForCaller } from "./server-call";
import { IndexBuildingError, withOneIndexWait } from "./server-indexing";
import { buildShowResult, withSource } from "./show-engine";
import {
  executeShowLookup,
  noMatchNote,
  resolveShowLookupMode,
  exactLookupScope,
} from "./show-search-mode";
import { STATE_CONFIG_BASENAMES } from "./state-dir";
import type { SearchRequest } from "./text-search";
import { SEARCH_ARGS } from "./text-search-args";
import { SECTIONS } from "./text-search-choice";
import { formatSearchResult } from "./text-search-format";
import {
  composeExploreResult,
  composeTraceResult,
  executeCallPath,
  readTraceNames,
} from "./trace-engine";
import { missingCallsNotice } from "./unread-files";
import {
  collectInlineCitations,
  validateSurfaceForVerify,
  verifySurface,
  describeVersion,
} from "./verify-engine";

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
            | "codeclimate"
            | "text";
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
  query: () => ToolResult | Promise<ToolResult>,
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
  answer: (freshness: IndexFreshness | null) => ToolResult,
  scope?: PreparedQueryScope,
  needsChurn?: boolean,
): Promise<PreparedToolResult> {
  const answerOrNameError = (freshness: IndexFreshness | null): ToolResult => {
    try {
      return answer(freshness);
    } catch (error) {
      if (error instanceof ImpactScopeError) return indexReadErr(error);
      throw error;
    }
  };
  try {
    return await readFreshLookup(
      tool,
      withFreshness(answerOrNameError),
      scope,
      needsChurn,
    );
  } catch (error) {
    return indexReadErr(error);
  }
}

const withFreshness =
  (
    answer: (
      freshness: IndexFreshness | null,
    ) => ToolResult | Promise<ToolResult>,
  ) =>
  async (freshness: IndexFreshness | null): Promise<PreparedToolResult> => ({
    ...(await answer(freshness)),
    ...(freshness === null ? {} : { queryFreshness: freshness }),
  });

export async function withPreparedGate(
  args: GateArgs,
): Promise<PreparedToolResult> {
  try {
    const run = () => withOneIndexWait(() => runPreparedGate(args));
    const { envelope, freshness } = await (args.base === undefined
      ? run()
      : withoutRunningConfig(run));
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

type OtherNames<Shape> = Partial<
  Record<Extract<keyof Shape, string>, readonly string[]>
>;

/**
 * External: this wraps zod's internal `_zod.run` (zod is pinned to 4.6.7). The MCP SDK lists the
 * arguments only of an object schema. `z.preprocess` keeps that list, but when a required
 * argument is missing, its error doesn't name the unknown argument first.
 */
function toolArgs<Shape extends z.ZodRawShape>(
  shape: Shape,
  otherNames: OtherNames<Shape> = {},
) {
  const schema = z.strictObject(shape, {
    error: (issue) =>
      issue.code === "unrecognized_keys"
        ? unknownArgumentsMessage(
            issue.keys as string[],
            issue.input as Record<string, unknown>,
            Object.entries(shape).map(([name, type]) =>
              (type as z.ZodType).safeParse(undefined).success
                ? name
                : `${name} (required)`,
            ),
          )
        : undefined,
  });
  const internals = schema._zod;
  const { run } = internals;
  internals.run = (payload, context) => {
    payload.value = withDocumentedNames(payload.value, otherNames);
    const result = run(payload, context);
    if (!(result instanceof Promise)) result.issues.sort(byUnknownArgument);
    return result;
  };
  return schema;
}

function withDocumentedNames<Shape>(
  args: unknown,
  otherNames: OtherNames<Shape>,
): unknown {
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    return args;
  }
  const renamed = { ...args } as Record<string, unknown>;
  for (const [name, others] of Object.entries<readonly string[] | undefined>(
    otherNames,
  )) {
    const other = others?.find((key) => key in renamed);
    if (other === undefined || name in renamed) continue;
    renamed[name] = renamed[other];
    delete renamed[other];
  }
  return renamed;
}

const byUnknownArgument = (
  a: { code?: string | undefined },
  b: { code?: string | undefined },
): number =>
  Number(b.code === "unrecognized_keys") -
  Number(a.code === "unrecognized_keys");

function unknownArgumentsMessage(
  unknown: string[],
  input: Record<string, unknown>,
  known: string[],
): string {
  const removed = unknown.flatMap((key) => removedMessage(key) ?? []);
  if (removed.length > 0) return removed.join(" ");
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
  texts: z
    .array(z.string())
    .min(1)
    .optional()
    .describe(
      "Searches all files for these texts, as `search` does, and gives the SQL every place as the table `hits`, for this one query.",
    ),
  regex: z
    .boolean()
    .optional()
    .describe("The `texts` are JavaScript regular expressions."),
  ignore_case: z.boolean().optional().describe("Any case, for `texts`."),
  whole_word: z.boolean().optional().describe("Whole words, for `texts`."),
  in: z
    .string()
    .min(1)
    .optional()
    .describe("Where to look for `texts`: a folder, a file or a pattern."),
});

export interface QueryArgs {
  sql: string;
  texts?: string[];
  regex?: boolean;
  ignore_case?: boolean;
  whole_word?: boolean;
  in?: string;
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

export async function handleQuery(
  args: QueryArgs,
  root: string,
): Promise<ToolResult> {
  const { sql, texts, regex, ignore_case, whole_word, in: inPath } = args;
  if (!texts && (regex || ignore_case || whole_word || inPath)) {
    return err("regex, ignore_case, whole_word and in are for `texts`.");
  }
  const request = texts && {
    texts,
    regex,
    ignoreCase: ignore_case,
    wholeWord: whole_word,
    inPath,
  };
  return answerWithTables(
    sql,
    () => findHitsForSql(sql, request),
    (gaps) =>
      withNotices({ sql, gaps }, root, (isMeasured) =>
        answerQuery(args, root, isMeasured),
      ),
  );
}

async function answerWithTables(
  sql: string,
  find: () => Promise<Hits | undefined>,
  answer: (gaps: readonly string[]) => ToolResult,
): Promise<ToolResult> {
  let hits: Hits | undefined;
  try {
    hits = await find();
  } catch (error) {
    return err(error instanceof Error ? error.message : String(error));
  }
  return withQueryTables(sql, hits, answer);
}

async function answerRecipeWithTables(
  { recipe, params: provided }: NoticeArgs,
  root: string,
  answer: (gaps: readonly string[]) => ToolResult,
): Promise<ToolResult> {
  const sql = recipe == null ? undefined : getQueryRecipeSql(recipe);
  if (recipe == null || sql === undefined) return answer([]);
  return answerWithTables(
    sql,
    async () => {
      const params = getQueryRecipeParams(recipe);
      const resolved = resolveRecipeParams({
        recipeId: recipe,
        declared: params,
        provided,
        projectRoot: root,
      });
      if (!resolved.ok) return undefined;
      return findHitsOfRecipe({ sql, params, bindValues: resolved.values });
    },
    answer,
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
): Promise<ToolResult> {
  return answerRecipeWithTables(args, root, (gaps) =>
    withNotices({ ...args, gaps }, root, (isMeasured) =>
      answerQueryRecipe(args, root, query, isMeasured),
    ),
  );
}

interface NoticeArgs {
  recipe?: string | undefined;
  sql?: string | undefined;
  params?: RecipeParamValues | undefined;
  changed_since?: string | undefined;
  gaps?: readonly string[] | undefined;
}

function readNotices(
  { recipe, sql: ownSql, params, changed_since, gaps }: NoticeArgs,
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
    { sql, recipeId: recipe, bindValues: resolved.values, changedFiles, gaps },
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
): Promise<ToolResult> {
  return answerRecipeWithTables(args, root, (gaps) =>
    withNotices({ ...args, gaps }, root, () =>
      answerDecisionSurface(args, root),
    ),
  );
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

export async function handleVerify(args: VerifyArgs): Promise<ToolResult> {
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
    const verified = await verifySurface({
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
  {
    base = DEFAULT_CHANGE_BASE,
    limit = DEFAULT_CHANGE_LIMIT,
    format,
  }: ChangesArgs,
  root: string,
  settings?: SettingsOfChange,
): Promise<PreparedToolResult> {
  const answer = async () => {
    try {
      return await withChangeFacts({ base, limit, root, settings }, (read) =>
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
  };
  return withoutRunningConfig(() => withOneWait(answer));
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
): Promise<ToolResult> {
  return answerRecipeWithTables(args, root, () => saveBaseline(args, root));
}

function saveBaseline(args: SaveBaselineArgs, root: string): ToolResult {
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

export const showArgsSchema = toolArgs(
  {
    name: z.string().min(1, "name must be a non-empty string").optional(),
    kind: z.string().optional(),
    in: z.string().optional(),
    query: z.string().min(1, "query must be a non-empty string").optional(),
    source: z.boolean().optional(),
  },
  { name: ["symbol"] },
);

export interface ShowArgs {
  name?: string;
  kind?: string;
  in?: string;
  query?: string;
  source?: boolean;
}

export async function handleShow(
  args: ShowArgs,
  root: string,
): Promise<PreparedToolResult> {
  const mode = resolveShowLookupMode(args, root);
  if (!mode.ok) return err(mode.error, 400);

  const answer = () => {
    const db = openDb();
    try {
      const matches = executeShowLookup(db, mode, args.kind);
      return ok({
        ...buildShowResult(
          args.source === true ? withSource(db, matches, root) : matches,
        ),
        ...noMatchNote(db, mode, matches),
      });
    } finally {
      closeDb(db, { readonly: true });
    }
  };
  return withFreshLookup("codemap show", answer, exactLookupScope(mode));
}

const wholeNumber = ({ min, needs }: { min: number; needs: string }) =>
  z.int(needs).min(min, needs);

export const searchArgsSchema = toolArgs({
  texts: z
    .array(z.string(), SEARCH_ARGS.texts.needs)
    .min(1, SEARCH_ARGS.texts.needs),
  regex: z.boolean().optional(),
  ignore_case: z.boolean().optional(),
  whole_word: z.boolean().optional(),
  in: z.string().min(1, SEARCH_ARGS.in.needs).optional(),
  only: z.enum(SECTIONS, SEARCH_ARGS.only.needs).optional(),
  context: wholeNumber(SEARCH_ARGS.context).optional(),
  limit: wholeNumber(SEARCH_ARGS.limit).optional(),
  format: z.enum(["text", "json"]).optional(),
});

export async function handleSearch(
  args: z.infer<typeof searchArgsSchema>,
): Promise<PreparedToolResult> {
  const { format, in: inPath, ignore_case, whole_word, ...same } = args;
  const request: SearchRequest = {
    ...same,
    inPath,
    ignoreCase: ignore_case,
    wholeWord: whole_word,
  };
  try {
    const result = await searchForCaller(getCodemapConfig(), request);
    const answer: ToolResult =
      format === "json"
        ? ok(result)
        : {
            ok: true,
            format: "text",
            payload: formatSearchResult(result, request),
          };
    return { ...answer, freshnessSettled: true };
  } catch (error) {
    return err(error instanceof Error ? error.message : String(error));
  }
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

export const impactArgsSchema = toolArgs(
  {
    target: z.string().min(1, "target must be a non-empty string"),
    direction: z.enum(["up", "down", "both"]).optional(),
    via: z.enum(["dependencies", "calls", "imports", "all"]).optional(),
    depth: z.number().int().nonnegative().optional(),
    limit: z.number().int().positive().optional(),
    in: z.string().min(1).optional(),
    skip_via_base: z.boolean().optional(),
    summary: z.boolean().optional(),
    format: z.enum(["text", "json"]).optional(),
  },
  { target: ["name", "symbol"] },
);

export function handleImpact(
  args: z.infer<typeof impactArgsSchema>,
): Promise<PreparedToolResult> {
  return withFreshLookup("codemap impact", (freshness) => {
    const db = openReadonlyDb();
    try {
      const inPath =
        args.in !== undefined && args.in.length > 0
          ? toProjectPath(getProjectRoot(), args.in)
          : undefined;
      const answer = findImpact(db, {
        target: args.target,
        direction: args.direction,
        via: args.via,
        depth: args.depth,
        limit: args.limit,
        inPath,
        skipViaBase: args.skip_via_base,
        summary: args.summary,
        root: getProjectRoot(),
        indexWarning: freshness?.warning ?? undefined,
        readUnreadFilesNotice: missingCallsNotice,
      });
      return args.format === "json"
        ? ok(answer)
        : { ok: true, format: "text", payload: formatImpact(answer) };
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
    const { from, to } = readTraceNames(args);
    const pathResult = executeCallPath({
      root,
      from,
      to,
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
      from,
      to,
      maxDepth: args.max_depth,
      via: args.via,
      path: pathResult.rows,
      budgetChars: args.budget_chars,
    });
    tryRecordRecipeRun("call-path");
    return ok({ ...payload, from: args.from, to: args.to });
  });
}

export const exploreArgsSchema = toolArgs({
  names: z
    .array(z.string().min(1))
    .min(1, "names must contain at least one symbol"),
  in: z.string().optional(),
  depth: z.number().int().nonnegative().optional(),
  kind: z.string().optional(),
  budget_chars: z.number().int().positive().optional(),
});

export interface ExploreArgs {
  names: string[];
  in?: string;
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
        inPath: args.in ? toProjectPath(root, args.in) : undefined,
        depth: args.depth,
        kind: args.kind,
        budgetChars: args.budget_chars,
      }),
    );
  });
}

export const applyArgsSchema = toolArgs({
  recipe: z.string().min(1, "recipe must be a non-empty string").optional(),
  rows: applyRowsArraySchema.optional(),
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
  recipe?: string;
  rows?: z.infer<typeof applyRowsArraySchema>;
  params?: RecipeParamValues;
  dry_run?: boolean;
  yes?: boolean;
  force?: boolean;
  until_empty?: boolean;
  max_passes?: number;
  commit_message?: string;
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

function runApply(
  args: ApplyArgs,
  projectRoot: string,
  dryRun: boolean,
): Promise<ApplyRunResult> {
  const { recipe, rows } = args;
  if (rows !== undefined) {
    return runApplyFromRows({ projectRoot, rows, dryRun });
  }
  const run = {
    projectRoot,
    recipeId: recipe!,
    params: args.params,
    dryRun,
    force: args.force === true,
    yes: args.yes === true,
    commitMessage: args.commit_message,
  };
  return args.until_empty === true
    ? runApplyUntilEmpty({ ...run, maxPasses: args.max_passes ?? 10 })
    : runApplyFromRecipe(run);
}

export async function handleApply(
  args: ApplyArgs,
  root: string,
): Promise<ToolResult> {
  try {
    const inputError = applyInputError(args, "arguments");
    if (inputError !== undefined) return err(inputError);
    const dryRun = args.dry_run === true;
    const consentErr = assertApplyTransportConsent(dryRun, args.yes);
    if (consentErr !== undefined) return err(consentErr);

    if (
      args.recipe !== undefined &&
      getQueryRecipeSql(args.recipe) === undefined
    ) {
      return err(unknownQueryRecipeMessage(args.recipe), 404);
    }

    const { payload } = await runApply(args, root, dryRun);
    const gitErr =
      args.commit_message === undefined
        ? undefined
        : gitCommitAfterApplyIfEligible({
            projectRoot: root,
            message: args.commit_message,
            payload,
          });
    if (gitErr !== undefined) return err(gitErr, 400);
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
