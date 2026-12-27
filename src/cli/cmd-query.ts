import { answerActions, stderrNotes } from "../application/answer-notes";
import {
  DECISION_SURFACE_VERSION,
  writeDecisionSurfaceForQuery,
} from "../application/decision-surface";
import {
  closeEphemeral,
  ensureEphemeralIndexInOperation,
  runExclusive,
  runScopedEphemeralInOperation,
} from "../application/ephemeral";
import {
  findHitsForSql,
  findHitsOfRecipe,
  withHits,
} from "../application/hits-table";
import {
  getCurrentCommit,
  printQueryResult,
  queryRows,
} from "../application/index-engine";
import type { IndexFreshness } from "../application/index-freshness";
import type { BadgeStyle } from "../application/output-formatters";
import {
  formatQueryRows,
  formattedOutputIncompatibility,
  noLocatableFindingsWarning,
  unusableRowsWarning,
} from "../application/output-formatters";
import {
  compareQueryBaseline,
  unmeasuredBaselineMessage,
} from "../application/query-baseline";
import { resolveBucketizer } from "../application/query-engine";
import { assertSingleQueryStatement } from "../application/query-errors";
import {
  formatCoverageLine,
  readPreparedQuery,
  reportQueryFreshness,
} from "../application/query-freshness";
import type { PreparedQueryOptions } from "../application/query-freshness";
import {
  buildRecipeScope,
  getQueryRecipeActionsRendered,
  getQueryRecipeGroup,
  getQueryRecipeIdentity,
  getQueryRecipeParams,
  getQueryRecipeSql,
  unknownQueryRecipeMessage,
} from "../application/query-recipes";
import { readAnswerNotices } from "../application/recipe-notices";
import {
  mergeParams,
  parseParamsCli,
  resolveRecipeParams,
} from "../application/recipe-params";
import type {
  RecipeParamValues,
  ResolvedRecipeParamValue,
} from "../application/recipe-params";
import { tryRecordRecipeRun } from "../application/recipe-recency";
import { assertAdHocSqlAllowed } from "../application/recipes-loader";
import type { RecipeAction } from "../application/recipes-loader";
import { countFindings } from "../application/row-groups";
import { withRowKey } from "../application/row-identity";
import { readsChurn } from "../application/scoped-index";
import type { SearchRequest } from "../application/text-search";
import {
  closeDb,
  deleteQueryBaseline,
  EPHEMERAL_NO_AUTO_INDEX_MESSAGE,
  isEphemeralIndexBuilt,
  listQueryBaselines,
  openDb,
  peekEphemeralDatabase,
  upsertQueryBaseline,
} from "../db";
import { filterRowsByChangedFiles, getFilesChangedSince } from "../git-changed";
import type { GroupByMode } from "../group-by";
import { GROUP_BY_MODES, groupRowsBy, isGroupByMode } from "../group-by";
import { getProjectRoot, isEphemeralMode } from "../runtime";
import { bootstrapCodemap } from "./bootstrap-codemap";
import { splitFlag } from "./split-flag";

const EPHEMERAL_BASELINE_MESSAGE =
  "codemap: --ephemeral writes nothing to <state-dir>, so it cannot save, diff, list, or drop query baselines (--save-baseline / --baseline / --baselines / --drop-baseline).";

function surfaceRefusalMessage(offenders: readonly string[]): string {
  return `codemap: --surface writes the decision surface for a row-producing query (--recipe / --params, ad-hoc SQL, --changed-since, --json, --format); it does not compose with ${offenders.join(", ")}.`;
}

export const OUTPUT_FORMATS = [
  "text",
  "json",
  "sarif",
  "annotations",
  "mermaid",
  "diff",
  "diff-json",
  "codeclimate",
  "badge",
] as const;
export type OutputFormat = (typeof OUTPUT_FORMATS)[number];

export const BADGE_STYLES = ["markdown", "json"] as const;

export function isOutputFormat(s: string): s is OutputFormat {
  return (OUTPUT_FORMATS as readonly string[]).includes(s);
}

export function isBadgeStyle(s: string): s is BadgeStyle {
  return (BADGE_STYLES as readonly string[]).includes(s);
}

export function parseQueryRest(rest: string[]):
  | { kind: "help" }
  | { kind: "error"; message: string }
  | {
      kind: "run";
      sql: string;
      json: boolean;
      noAutoIndex?: true;
      ephemeral?: true;
      format: OutputFormat;
      badgeStyle: BadgeStyle;
      ci: boolean;
      summary: boolean;
      changedSince: string | undefined;
      recipeId: string | undefined;
      groupBy: GroupByMode | undefined;
      saveBaseline: string | true | undefined;
      baseline: string | true | undefined;
      recipeParams?: RecipeParamValues | undefined;
      withRowKeys?: boolean;
      surface?: string | undefined;
      position?: true;
      base?: string;
      search?: SearchRequest;
    }
  | {
      kind: "printRecipeSql";
      id: string;
      position?: true;
      recipeParams?: RecipeParamValues;
    }
  | {
      kind: "printPlan";
      recipeId: string;
      recipeParams: RecipeParamValues | undefined;
      json: boolean;
    }
  | { kind: "listBaselines"; json: boolean }
  | { kind: "dropBaseline"; name: string; json: boolean } {
  if (rest[0] !== "query") {
    throw new Error("parseQueryRest: expected query");
  }
  if (rest.length === 1) {
    return {
      kind: "error",
      message:
        'codemap: missing SQL or recipe. Usage: codemap query [--json | --format <fmt>] [--summary] [--changed-since <ref>] [--group-by <mode>] "<SQL>" | codemap query [...] --recipe <id> | codemap query --print-sql <id>\nRun codemap query --help for more.',
    };
  }

  let i = 1;
  let json = false;
  let noAutoIndex: true | undefined;
  let ephemeral = false;
  let withRowKeys = false;
  let format: OutputFormat | undefined;
  let ci = false;
  let summary = false;
  let changedSince: string | undefined;
  let recipeId: string | undefined;
  let printSqlId: string | undefined;
  let printPlan = false;
  let groupBy: GroupByMode | undefined;
  let listBaselines = false;
  let dropBaselineName: string | undefined;
  let saveBaseline: string | true | undefined;
  let baseline: string | true | undefined;
  let recipeParams: RecipeParamValues | undefined;
  let badgeStyle: BadgeStyle = "markdown";
  let surface: string | undefined;
  let position: true | undefined;
  let base: string | undefined;
  const texts: string[] = [];
  const search: SearchRequest = { texts };
  const sqlArguments: string[] = [];

  while (i < rest.length) {
    const a = rest[i];
    if (a === "--") {
      sqlArguments.push(...rest.slice(i + 1));
      break;
    }
    const [flag, inline] = splitFlag(a);
    if (flag === "--text" || flag === "--in") {
      const value = inline ?? rest[i + 1];
      if (!value || (inline === undefined && value.startsWith("-"))) {
        return {
          kind: "error",
          message:
            flag === "--text"
              ? 'codemap: "--text" requires a text to search for. Write one that starts with "-" as --text=-x.'
              : 'codemap: "--in" requires a folder, file or pattern.',
        };
      }
      if (flag === "--text") texts.push(value);
      else search.inPath = value;
      i += inline === undefined ? 2 : 1;
      continue;
    }
    if (a === "--regex" || a === "-i" || a === "-w") {
      if (a === "--regex") search.regex = true;
      else if (a === "-i") search.ignoreCase = true;
      else search.wholeWord = true;
      i++;
      continue;
    }
    if (a === "--help" || a === "-h") {
      return { kind: "help" };
    }
    if (a === "--with-row-keys") {
      withRowKeys = true;
      i++;
      continue;
    }
    if (a === "--no-auto-index") {
      noAutoIndex = true;
      i++;
      continue;
    }
    if (a === "--ephemeral") {
      ephemeral = true;
      i++;
      continue;
    }
    if (a === "--json") {
      json = true;
      i++;
      continue;
    }
    if (a === "--ci") {
      ci = true;
      i++;
      continue;
    }
    if (a === "--badge-style" || a.startsWith("--badge-style=")) {
      const eq = a.indexOf("=");
      const v = eq !== -1 ? a.slice(eq + 1) : rest[i + 1];
      if (v === undefined || v === "" || v.startsWith("-")) {
        return {
          kind: "error",
          message: `codemap: "--badge-style" requires a value (${BADGE_STYLES.join(" | ")}).`,
        };
      }
      if (!isBadgeStyle(v)) {
        return {
          kind: "error",
          message: `codemap: unknown --badge-style "${v}". Known styles: ${BADGE_STYLES.join(", ")}.`,
        };
      }
      badgeStyle = v;
      i += eq !== -1 ? 1 : 2;
      continue;
    }
    if (a === "--format" || a.startsWith("--format=")) {
      const eq = a.indexOf("=");
      const v = eq !== -1 ? a.slice(eq + 1) : rest[i + 1];
      if (v === undefined || v === "" || v.startsWith("-")) {
        return {
          kind: "error",
          message: `codemap: "--format" requires a value (${OUTPUT_FORMATS.join(" | ")}).`,
        };
      }
      if (!isOutputFormat(v)) {
        return {
          kind: "error",
          message: `codemap: unknown --format "${v}". Known formats: ${OUTPUT_FORMATS.join(", ")}.`,
        };
      }
      format = v;
      i += eq !== -1 ? 1 : 2;
      continue;
    }
    if (a === "--summary") {
      summary = true;
      i++;
      continue;
    }
    if (a === "--changed-since") {
      const ref = rest[i + 1];
      if (ref === undefined || ref.startsWith("-")) {
        return {
          kind: "error",
          message:
            'codemap: "--changed-since" requires a git ref. Example: codemap query --changed-since origin/main -r fan-out',
        };
      }
      changedSince = ref;
      i += 2;
      continue;
    }
    if (a === "--position") {
      position = true;
      i++;
      continue;
    }
    if (a === "--base" || a.startsWith("--base=")) {
      const eq = a.indexOf("=");
      const ref = eq !== -1 ? a.slice(eq + 1) : rest[i + 1];
      if (ref === undefined || ref === "" || ref.startsWith("-")) {
        return {
          kind: "error",
          message:
            'codemap: "--base" requires a git ref. Example: codemap query --recipe large-functions --base origin/main',
        };
      }
      base = ref;
      i += eq !== -1 ? 1 : 2;
      continue;
    }
    if (a === "--group-by") {
      const mode = rest[i + 1];
      if (mode === undefined || mode.startsWith("-")) {
        return {
          kind: "error",
          message: `codemap: "--group-by" requires a mode (${GROUP_BY_MODES.join(" | ")}).`,
        };
      }
      if (!isGroupByMode(mode)) {
        return {
          kind: "error",
          message: `codemap: unknown --group-by mode "${mode}". Known modes: ${GROUP_BY_MODES.join(", ")}.`,
        };
      }
      groupBy = mode;
      i += 2;
      continue;
    }
    if (a === "--surface" || a.startsWith("--surface=")) {
      const eq = a.indexOf("=");
      const v = eq !== -1 ? a.slice(eq + 1) : rest[i + 1];
      if (v === undefined || v === "" || v.startsWith("-")) {
        return {
          kind: "error",
          message:
            'codemap: "--surface" requires a file path. Example: codemap query --recipe fan-out --surface .codemap/surfaces/fan-out.json',
        };
      }
      surface = v;
      i += eq !== -1 ? 1 : 2;
      continue;
    }
    if (a === "--save-baseline" || a.startsWith("--save-baseline=")) {
      const eq = a.indexOf("=");
      if (eq !== -1) {
        const v = a.slice(eq + 1);
        if (!v) {
          return {
            kind: "error",
            message:
              'codemap: "--save-baseline=<name>" requires a non-empty name. Drop the "=" to use the recipe id as the default name.',
          };
        }
        saveBaseline = v;
        i++;
        continue;
      }
      const next = rest[i + 1];
      if (next === "") {
        return {
          kind: "error",
          message:
            'codemap: "--save-baseline=<name>" requires a non-empty name. Drop the "=" to use the recipe id as the default name.',
        };
      }
      if (next !== undefined && !next.startsWith("-")) {
        saveBaseline = next;
        i += 2;
        continue;
      }
      saveBaseline = true;
      i++;
      continue;
    }
    if (a === "--baseline" || a.startsWith("--baseline=")) {
      const eq = a.indexOf("=");
      if (eq !== -1) {
        const v = a.slice(eq + 1);
        if (!v) {
          return {
            kind: "error",
            message:
              'codemap: "--baseline=<name>" requires a non-empty name. Drop the "=" to use the recipe id as the default name.',
          };
        }
        baseline = v;
        i++;
        continue;
      }
      const next = rest[i + 1];
      if (next === "") {
        return {
          kind: "error",
          message:
            'codemap: "--baseline=<name>" requires a non-empty name. Drop the "=" to use the recipe id as the default name.',
        };
      }
      if (next !== undefined && !next.startsWith("-")) {
        baseline = next;
        i += 2;
        continue;
      }
      baseline = true;
      i++;
      continue;
    }
    if (a === "--baselines") {
      listBaselines = true;
      i++;
      continue;
    }
    if (a === "--drop-baseline") {
      const name = rest[i + 1];
      if (name === undefined || name.startsWith("-")) {
        return {
          kind: "error",
          message:
            'codemap: "--drop-baseline" requires a name. Example: codemap query --drop-baseline pre-refactor',
        };
      }
      dropBaselineName = name;
      i += 2;
      continue;
    }
    if (a === "--print-sql") {
      const name = rest[i + 1];
      if (name === undefined || name.startsWith("-")) {
        return {
          kind: "error",
          message:
            'codemap: "--print-sql" requires a recipe id. Example: codemap query --print-sql fan-out',
        };
      }
      printSqlId = name;
      i += 2;
      continue;
    }
    if (a === "--print-plan") {
      printPlan = true;
      i++;
      continue;
    }
    if (a === "--recipe" || a === "-r") {
      const name = rest[i + 1];
      if (name === undefined || name.startsWith("-")) {
        return {
          kind: "error",
          message: `codemap: "${a}" requires a recipe id. Example: codemap query ${a} fan-out`,
        };
      }
      recipeId = name;
      i += 2;
      continue;
    }
    if (a === "--params" || a.startsWith("--params=")) {
      const eq = a.indexOf("=");
      const v = eq !== -1 ? a.slice(eq + 1) : rest[i + 1];
      if (v === undefined || v === "" || v.startsWith("-")) {
        return {
          kind: "error",
          message:
            'codemap: "--params" requires key=value pairs. Example: --params old=foo,new=bar',
        };
      }
      recipeParams = mergeParams(recipeParams, parseParamsCli(v));
      i += eq !== -1 ? 1 : 2;
      continue;
    }
    const isSqlAfterComment = a.startsWith("--") && a.includes("\n");
    if (a.startsWith("-") && !isSqlAfterComment) {
      return {
        kind: "error",
        message: `codemap: unknown option "${a}". Run codemap query --help for usage.`,
      };
    }
    sqlArguments.push(a);
    i++;
  }

  if (texts.length === 0 && Object.keys(search).length > 1) {
    return {
      kind: "error",
      message:
        "codemap: --regex, -i, -w and --in are for the text of --text <text>.",
    };
  }
  if (texts.length > 0) {
    if (recipeId !== undefined) {
      return {
        kind: "error",
        message:
          "codemap: --text is for your own SQL. A recipe takes its text as a parameter: --params text=<text>.",
      };
    }
    if (surface !== undefined) {
      return {
        kind: "error",
        message:
          "codemap: --surface can't record --text, so `codemap verify` couldn't run the query again. Use a recipe with the parameter `text`, such as find-text.",
      };
    }
    if (
      printPlan ||
      printSqlId !== undefined ||
      listBaselines ||
      dropBaselineName !== undefined
    ) {
      return {
        kind: "error",
        message:
          'codemap: --text needs SQL that reads the table `hits`. Example: codemap query --text localStorage "SELECT * FROM hits"',
      };
    }
  }

  if (
    ephemeral &&
    (saveBaseline !== undefined ||
      baseline !== undefined ||
      listBaselines ||
      dropBaselineName !== undefined)
  ) {
    return {
      kind: "error",
      message: EPHEMERAL_BASELINE_MESSAGE,
    };
  }
  if (ephemeral && (printPlan || printSqlId !== undefined)) {
    return {
      kind: "error",
      message:
        "codemap: --ephemeral runs a query against an in-memory index; it does not compose with --print-plan or --print-sql (neither runs a query).",
    };
  }
  if (ephemeral && noAutoIndex !== undefined) {
    return { kind: "error", message: EPHEMERAL_NO_AUTO_INDEX_MESSAGE };
  }

  if (surface !== undefined) {
    const offenders: string[] = [];
    if (ephemeral) offenders.push("--ephemeral");
    if (summary) offenders.push("--summary");
    if (groupBy !== undefined) offenders.push("--group-by");
    if (saveBaseline !== undefined) offenders.push("--save-baseline");
    if (baseline !== undefined) offenders.push("--baseline");
    if (listBaselines) offenders.push("--baselines");
    if (dropBaselineName !== undefined) offenders.push("--drop-baseline");
    if (printSqlId !== undefined) offenders.push("--print-sql");
    if (printPlan) offenders.push("--print-plan");
    if (offenders.length > 0) {
      return {
        kind: "error",
        message: surfaceRefusalMessage(offenders),
      };
    }
  }

  if (position !== undefined || base !== undefined) {
    const offenders: string[] = [];
    if (recipeId === undefined && printSqlId === undefined) {
      offenders.push("ad-hoc SQL");
    }
    if (summary) offenders.push("--summary");
    if (withRowKeys) offenders.push("--with-row-keys");
    if (surface !== undefined) offenders.push("--surface");
    if (saveBaseline !== undefined) offenders.push("--save-baseline");
    if (baseline !== undefined) offenders.push("--baseline");
    if (listBaselines) offenders.push("--baselines");
    if (dropBaselineName !== undefined) offenders.push("--drop-baseline");
    if (printPlan) offenders.push("--print-plan");
    if (offenders.length > 0) {
      return {
        kind: "error",
        message: `codemap: --position and --base add columns to the rows of a recipe; they do not compose with ${offenders.join(", ")}.`,
      };
    }
    if (printSqlId !== undefined && base !== undefined) {
      return {
        kind: "error",
        message:
          "codemap: --print-sql prints no SQL for --base: base_value comes from the same recipe, run on the index of the base commit.",
      };
    }
  }

  if (printPlan) {
    if (recipeId === undefined) {
      return {
        kind: "error",
        message:
          "codemap: --print-plan requires --recipe <id>. Example: codemap query --recipe find-references --params name=foo --print-plan",
      };
    }
    if (
      printSqlId !== undefined ||
      listBaselines ||
      dropBaselineName !== undefined ||
      saveBaseline !== undefined ||
      baseline !== undefined ||
      summary ||
      changedSince !== undefined ||
      groupBy !== undefined ||
      ci ||
      format !== undefined ||
      noAutoIndex !== undefined ||
      badgeStyle !== "markdown" ||
      withRowKeys
    ) {
      return {
        kind: "error",
        message:
          "codemap: --print-plan composes only with --recipe, --params, and --json (it neither runs the query nor writes an index).",
      };
    }
    if (sqlArguments.length > 0) {
      return {
        kind: "error",
        message:
          "codemap: --print-plan does not take a SQL string; only the recipe id and --params.",
      };
    }
    if (getQueryRecipeSql(recipeId) === undefined) {
      return { kind: "error", message: unknownQueryRecipeMessage(recipeId) };
    }
    return { kind: "printPlan", recipeId, recipeParams, json };
  }

  if (
    withRowKeys &&
    (resolveFormat(format, json, ci) !== "json" ||
      summary ||
      groupBy !== undefined ||
      saveBaseline !== undefined ||
      baseline !== undefined ||
      listBaselines ||
      dropBaselineName !== undefined ||
      printSqlId !== undefined)
  ) {
    return {
      kind: "error",
      message:
        "codemap: --with-row-keys requires a flat JSON row result (--json or --format json).",
    };
  }

  if (listBaselines) {
    if (
      recipeId !== undefined ||
      printSqlId !== undefined ||
      saveBaseline !== undefined ||
      baseline !== undefined ||
      dropBaselineName !== undefined ||
      summary ||
      changedSince !== undefined ||
      groupBy !== undefined ||
      recipeParams !== undefined ||
      sqlArguments.length > 0
    ) {
      return {
        kind: "error",
        message:
          "codemap: --baselines is a list-only operation; it does not take SQL or any other --recipe / --params / --save-baseline / --baseline / --drop-baseline / --summary / --changed-since / --group-by flag.",
      };
    }
    return { kind: "listBaselines", json };
  }

  if (dropBaselineName !== undefined) {
    if (
      recipeId !== undefined ||
      printSqlId !== undefined ||
      saveBaseline !== undefined ||
      baseline !== undefined ||
      summary ||
      changedSince !== undefined ||
      groupBy !== undefined ||
      recipeParams !== undefined ||
      sqlArguments.length > 0
    ) {
      return {
        kind: "error",
        message:
          "codemap: --drop-baseline only takes a name; it does not compose with SQL or any other --recipe / --params / --save-baseline / --baseline / --summary / --changed-since / --group-by flag.",
      };
    }
    return { kind: "dropBaseline", name: dropBaselineName, json };
  }

  if (saveBaseline !== undefined && baseline !== undefined) {
    return {
      kind: "error",
      message:
        "codemap: --save-baseline and --baseline are mutually exclusive in one run.",
    };
  }
  if (recipeParams !== undefined && saveBaseline === true) {
    return {
      kind: "error",
      message:
        'codemap: "--save-baseline" needs an explicit name when used with --params so different parameter sets do not overwrite each other. Use --save-baseline=<name>.',
    };
  }
  if (recipeParams !== undefined && baseline === true) {
    return {
      kind: "error",
      message:
        'codemap: "--baseline" needs an explicit name when used with --params. Use --baseline=<name>.',
    };
  }
  if (
    groupBy !== undefined &&
    (saveBaseline !== undefined || baseline !== undefined)
  ) {
    return {
      kind: "error",
      message:
        "codemap: --group-by cannot be combined with --save-baseline or --baseline (different output shapes).",
    };
  }

  if (printSqlId !== undefined) {
    if (recipeId !== undefined) {
      return {
        kind: "error",
        message: "codemap: use either --recipe or --print-sql, not both.",
      };
    }
    if (recipeParams !== undefined && position === undefined) {
      return {
        kind: "error",
        message:
          "codemap: --params can only be used with --recipe, or with --print-sql and --position.",
      };
    }
    if (sqlArguments.length > 0) {
      return {
        kind: "error",
        message:
          "codemap: --print-sql does not take a SQL string; only the recipe id.",
      };
    }
    const sql = getQueryRecipeSql(printSqlId);
    if (sql === undefined) {
      return {
        kind: "error",
        message: unknownQueryRecipeMessage(printSqlId),
      };
    }
    return {
      kind: "printRecipeSql",
      id: printSqlId,
      ...(position && { position }),
      ...(recipeParams && { recipeParams }),
    };
  }

  if (recipeId !== undefined) {
    if (sqlArguments.length > 0) {
      return {
        kind: "error",
        message: `codemap: --recipe does not take a SQL string; remove "${sqlArguments[0]}".`,
      };
    }
    const sql = getQueryRecipeSql(recipeId);
    if (sql === undefined) {
      return {
        kind: "error",
        message: unknownQueryRecipeMessage(recipeId),
      };
    }
    const resolved = resolveFormat(format, json, ci);
    if (resolved instanceof Error) {
      return { kind: "error", message: resolved.message };
    }
    const incompat = formatIncompatibility(resolved, {
      summary,
      groupBy,
      saveBaseline,
      baseline,
    });
    if (incompat !== undefined) return { kind: "error", message: incompat };
    if (badgeStyle !== "markdown" && resolved !== "badge") {
      return {
        kind: "error",
        message: 'codemap: "--badge-style" is only valid with --format badge.',
      };
    }
    return {
      kind: "run",
      ...(noAutoIndex === undefined ? {} : { noAutoIndex }),
      ...(ephemeral ? { ephemeral: true as const } : {}),
      sql,
      json,
      format: resolved,
      badgeStyle,
      ci,
      summary,
      changedSince,
      recipeId,
      groupBy,
      saveBaseline,
      baseline,
      recipeParams,
      ...(withRowKeys && { withRowKeys }),
      ...(surface === undefined ? {} : { surface }),
      ...(position && { position }),
      ...(base !== undefined && { base }),
    };
  }

  if (sqlArguments.length > 1) {
    return {
      kind: "error",
      message: `codemap: unexpected argument "${sqlArguments[1]}". Put the whole SQL in quotes: codemap query "<SQL>".`,
    };
  }
  const sql = sqlArguments[0]?.trim();
  if (!sql) {
    return {
      kind: "error",
      message:
        'codemap: missing SQL or recipe. Usage: codemap query [--json | --format <fmt>] [--summary] [--changed-since <ref>] [--group-by <mode>] [--save-baseline[=<name>] | --baseline[=<name>]] "<SQL>" | codemap query [...] --recipe <id> | codemap query --print-sql <id> | codemap query --baselines | codemap query --drop-baseline <name>',
    };
  }
  if (recipeParams !== undefined) {
    return {
      kind: "error",
      message: "codemap: --params can only be used with --recipe.",
    };
  }
  if (saveBaseline === true) {
    return {
      kind: "error",
      message:
        'codemap: "--save-baseline" needs an explicit name when used without --recipe (recipe id is the default name otherwise). Use --save-baseline=<name>.',
    };
  }
  if (baseline === true) {
    return {
      kind: "error",
      message:
        'codemap: "--baseline" needs an explicit name when used without --recipe. Use --baseline=<name>.',
    };
  }
  const resolved = resolveFormat(format, json, ci);
  if (resolved instanceof Error) {
    return { kind: "error", message: resolved.message };
  }
  const incompat = formatIncompatibility(resolved, {
    summary,
    groupBy,
    saveBaseline,
    baseline,
  });
  if (incompat !== undefined) return { kind: "error", message: incompat };
  if (badgeStyle !== "markdown" && resolved !== "badge") {
    return {
      kind: "error",
      message: 'codemap: "--badge-style" is only valid with --format badge.',
    };
  }
  return {
    kind: "run",
    ...(noAutoIndex === undefined ? {} : { noAutoIndex }),
    ...(ephemeral ? { ephemeral: true as const } : {}),
    sql,
    json,
    format: resolved,
    badgeStyle,
    ci,
    summary,
    changedSince,
    recipeId: undefined,
    groupBy,
    saveBaseline,
    baseline,
    recipeParams: undefined,
    ...(texts.length > 0 && { search }),
    ...(withRowKeys && { withRowKeys }),
    ...(surface === undefined ? {} : { surface }),
  };
}

function resolveFormat(
  explicit: OutputFormat | undefined,
  json: boolean,
  ci: boolean,
): OutputFormat | Error {
  if (ci) {
    if (json) {
      return new Error(
        'codemap: "--ci" and "--json" are mutually exclusive (--ci aliases --format sarif; --json aliases --format json).',
      );
    }
    if (explicit !== undefined && explicit !== "sarif") {
      return new Error(
        `codemap: "--ci" aliases "--format sarif"; cannot combine with --format ${explicit}.`,
      );
    }
    return "sarif";
  }
  if (explicit !== undefined) return explicit;
  return json ? "json" : "text";
}

function formatIncompatibility(
  fmt: OutputFormat,
  opts: {
    summary: boolean;
    groupBy: GroupByMode | undefined;
    saveBaseline: string | true | undefined;
    baseline: string | true | undefined;
  },
): string | undefined {
  if (fmt === "text" || fmt === "json") return undefined;
  const offenders: string[] = [];
  if (opts.summary) offenders.push("--summary");
  if (opts.groupBy !== undefined) offenders.push("--group-by");
  if (opts.saveBaseline !== undefined) offenders.push("--save-baseline");
  if (opts.baseline !== undefined) offenders.push("--baseline");
  return formattedOutputIncompatibility(`codemap: --format ${fmt}`, offenders);
}

export async function printRecipeSqlToStdout(opts: {
  root: string;
  id: string;
  position?: true;
  recipeParams?: RecipeParamValues;
}): Promise<boolean> {
  if (opts.position === true) {
    try {
      const { buildMeasureQuery } =
        await import("../application/recipe-measure");
      const { sql } = await buildMeasureQuery({
        recipeId: opts.id,
        params: opts.recipeParams,
        position: true,
        base: undefined,
        root: opts.root,
      });
      console.log(sql);
      return true;
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      return false;
    }
  }
  const sql = getQueryRecipeSql(opts.id);
  if (sql === undefined) return false;
  console.log(sql);
  return true;
}

export function printQueryCmdHelp(): void {
  console.log(`Usage: codemap query [--json] [--format <fmt>] [--summary] [--changed-since <ref>] [--group-by <mode>] [--ephemeral] [--surface <file>] [--save-baseline[=<name>] | --baseline[=<name>]] "<SQL>"
       codemap query [...] --text <text> [--regex] [-i] [-w] [--in <path>] "SELECT … FROM hits …"
       codemap query [...] --recipe <id> [--position] [--base <ref>]   (alias: -r)
       codemap query --print-sql <id> [--position [--params <k=v,…>]]
       codemap query --recipe <id> [--params <k=v,…>] --print-plan
       codemap query --baselines
       codemap query --drop-baseline <name>

Read-only SQL against the codemap index. Builds or refreshes the index when needed.
The CLI does not cap row count — use SQL LIMIT (and ORDER BY) when you need a bounded result set.

Flags go before or after the SQL. What follows a "--" is never a flag.

Flags:
  --no-auto-index         Query the existing index without building or refreshing it. A
                          partial (scoped) index still answers a scoped recipe; a
                          whole-repo run on one refuses instead of reading it. The
                          stale warning covers commits after the index and pending
                          sync only; uncommitted edits are not mentioned.
  --ephemeral             Answer from an in-memory index and write nothing: no
                          <state-dir>/index.db, no WAL/SHM, no index.lock, no base
                          index, no .gitignore / config reconciliation, no baselines,
                          no recipe recency. Same schema and recipes as a normal run,
                          so rows match for everything the index pipeline rebuilds
                          from source and git history; rows written by
                          \`codemap ingest-coverage\` are absent, so coverage
                          recipes report no measured coverage (e.g.
                          \`exports-by-coverage\` lists nothing).
                          Never reads the persistent index. A recipe that needs
                          only some files indexes just those; every other query
                          indexes the whole project in memory. Reports the work on
                          stderr. Does not compose with --no-auto-index,
                          --save-baseline, --baseline, --baselines, --drop-baseline,
                          --print-plan, or --print-sql.
  --json                  Alias for --format json. Default success shape: JSON
                          array of row objects (or {"count": N} with --summary,
                          {group_by, groups} with --group-by, baseline diff
                          envelope with --baseline). On error, prints
                          {"error":"<message>"} to stdout. The actions of a
                          recipe come once: for the array as one stderr line
                          that starts with "@codemap/actions", for a --group-by
                          or --baseline object as its key "actions".
  --format <fmt>          One of: ${OUTPUT_FORMATS.join(" | ")}. Overrides --json when both are passed
                          (so --format text + --json prints text). Default = text.
                            text         Terminal table via console.table (default).
                            json         Same as --json — default row array (see composed shapes above).
                            sarif        SARIF 2.1.0 doc (GitHub Code Scanning); rule.id = codemap.<recipe>
                                         (or codemap.adhoc for ad-hoc SQL); auto-detects file_path / path /
                                         to_path / from_path; aggregate recipes (no location) emit results: [].
                            annotations  GitHub Actions ::notice file=…,line=…::msg per row (PR-inline findings).
                            mermaid      Mermaid flowchart from rows shaped as {from, to, label?, kind?}.
                            diff         Unified diff from rows shaped as {file_path, line_start,
                                         before_pattern, after_pattern}.
                            diff-json    Structured diff envelope for agents.
                            codeclimate  GitLab Code Quality JSON array (severity minor; stable fingerprints).
                            badge        One line with the number of rows: codemap: N found,
                                         or codemap: not measured (say, no coverage is loaded).
                          Formatted outputs require a flat row list — incompatible with --summary,
                          --group-by, --save-baseline, --baseline (parser rejects at parse time).
  --badge-style <style>   With --format badge only: markdown (default) or json (for a shields.io endpoint
                          badge, plus count: N, or null when not measured).
                          Agents triage via query JSON rows — badge is presentation for README / CI paste.
  --with-row-keys         Add row_key to each flat JSON row.
  --surface <file>        Write a decision surface (JSON, schema version ${DECISION_SURFACE_VERSION}) for this
                          run to <file> — atomically, via a temp file + rename. The file holds the
                          recipe, its normalised params, the index revision, and every row with a
                          stable signal_id and an evidence_hash, so an agent can cite findings by id
                          and \`codemap verify\` can re-check them. signal_id = sha256 of the recipe
                          (ad-hoc SQL falls back to its text), normalised params and row_key; it
                          survives re-runs and line shifts. evidence_hash = sha256 of the row's cited
                          columns (everything except line/column positions, volatile *_at columns,
                          integer id columns and row_key) plus files.content_hash for every path the
                          row cites. Stdout is unchanged. Composes with --recipe / --params, ad-hoc
                          SQL, --changed-since and every output format; refuses --ephemeral,
                          --summary, --group-by, the baseline verbs and the --print-* inspection
                          flags. Re-running on an unchanged index rewrites the same bytes.
  --summary               Print only the count (no rows). With --json: {"count": N}. Without: count: N.
                          Recipes with several rows for one finding count findings: count: 2 cycles, 7 rows.
                          When Codemap doesn't have what the query needs (say, no coverage is
                          loaded), every count is null, in text "not measured".
                          With --group-by, output collapses to {"group_by": "<mode>", "groups": [{key, count}]}.
                          With --baseline, collapses to {baseline, current_row_count, added: N, removed: N}.
                          Useful for dashboards and agent context windows where the rows are noise.
  --changed-since <ref>   Filter result rows to those touching files changed since <ref>. The ref can be
                          any committish (origin/main, HEAD~5, a sha, a tag). Rows are kept if any of
                          path / file_path / from_path / to_path / resolved_path matches the changed set.
                          Rows with no path column pass through (pair with --summary if a count matters).
  --position              For a recipe that measures something (size, complexity, imports, coverage, …):
                          add to each row where its number stands in this project.
                            measured       The name of the measured column.
                            position_pct   Things with a smaller value / all compared x 100, rounded
                                           down. Equal values share a position. null with fewer than
                                           20 things, and for a value that wasn't measured.
                            compared_with  What was compared, e.g. "2431 functions outside tests",
                                           or "functions in tests: 7, a position needs 20".
                          Tests and other code are compared apart. --params that shorten the list
                          don't change what is compared.
  --base <ref>            For the same recipes: add base_value, the number at the merge base of <ref>
                          and HEAD. null when the thing wasn't there under that path and name, wasn't
                          measured there, or the file has two of that name, now or there. Indexes the base commit once. Refused for
                          recipes that read coverage or Git history, and when the merge base
                          has other settings that decide what is counted.
  --group-by <mode>       Partition result rows by mode = owner | directory | package and print as
                          {"group_by": "<mode>", "groups": [{key, count, rows}]} (with --json) or a
                          two-column table (without). Mode definitions:
                            owner     CODEOWNERS first-listed owner (last matching rule wins).
                                      Looked up in .github/CODEOWNERS, CODEOWNERS, docs/CODEOWNERS.
                            directory First path segment (src/cli/foo.ts → src).
                            package   Workspace dir from package.json/workspaces or pnpm-workspace.yaml;
                                      out-of-workspace paths bucket to "<root>".
  --save-baseline[=<name>]
                          Snapshot the result rows to the query_baselines table inside \`<state-dir>/index.db\`
                          (default \`.codemap/index.db\`; no parallel JSON files; survives --full and SCHEMA bumps).
                          for later --baseline diffs. Name defaults to the --recipe id; ad-hoc SQL
                          must pass an explicit =<name>. Stores SQL, filled rows, row count, current git
                          HEAD (when available), and a timestamp. Re-saving with the same name
                          overwrites in place. Survives --full and SCHEMA_VERSION rebuilds.
                          Refused when Codemap doesn't have what the query needs (say, no
                          coverage is loaded).
  --baseline[=<name>]     Diff the current result against the saved baseline of the same name.
                          Output: {baseline:{...}, current_row_count, added: [...], removed: [...]}
                          (with --json) or a two-section terminal dump. A recipe with
                          identity: or measure: compares what the finding is, so moved
                          lines and changed numbers don't count. All other rows must be
                          exactly equal. There is no "changed" category.
                          The key actions, when the recipe has them, is for the added rows.
                          current_row_count, added and removed are null when not measured.
  --baselines             List saved baselines (name, recipe_id, row_count, git_ref, created_at).
  --drop-baseline <name>  Delete a saved baseline. Exits 1 if the name doesn't exist.
  --text <text>           Search all files as \`codemap search\` does, and give your SQL every place
                          as the table \`hits\`, for this one query: file_path, line_start,
                          column_start, text (the line), section (code, tests or other),
                          symbol_name and symbol_id (the function or class around it). May be
                          repeated: lines with any of the texts. What wasn't searched is said on
                          stderr. A recipe takes its text as a parameter instead.
  --regex, -i, -w         With --text: JavaScript regular expressions, any case, whole words only.
  --in <path>             With --text: a folder, a file, or a pattern such as '*.vue'.
  --recipe, -r <id>       Run recipe SQL by id (bundled or project-local; no SQL string on the command line).
  --params <k=v[,k=v]>    Bind params for a parametrised recipe. May be repeated;
                          last value wins on duplicate keys. Example:
                          --params min_crap=15,min_complexity=5
  --print-sql <id>        Print one recipe's SQL text to stdout (does not run the query). No DB.
                          With --position, the SQL of the whole calculation, ready to run.
  --print-plan            With --recipe and --params: print the project files a scoped index would
                          need for this run (symbol/file anchors) or "full" (global recipes).
                          Reads the existing index when present, otherwise text-scans the include
                          set (a file-anchored importer closure is walked on disk, through
                          barrels); never indexes and never runs the query. With --json:
                          {anchor, mode: "scoped" | "full", files: [...]}. No DB writes.
  --help, -h              Show this help.

Browse recipes with \`codemap recipes\`. Run \`codemap recipes <term>\` to search and see params and examples;
\`codemap recipes --json\` prints the whole catalog (SQL included).

Examples:
  # Ad-hoc SQL
  codemap query "SELECT name, file_path FROM symbols LIMIT 10"
  codemap query --json "SELECT COUNT(*) AS n FROM symbols"

  # Every place of a text, joined with the index
  codemap query --text localStorage "SELECT h.file_path, h.line_start, s.name, s.complexity FROM hits h JOIN symbols s ON s.id = h.symbol_id"

  # Answer without leaving anything in <state-dir> (npx mode)
  codemap query --json --ephemeral "SELECT COUNT(*) AS n FROM symbols"
  codemap query --ephemeral --recipe find-references --params name=usePermissions

  # Bundled recipe (full flag and short alias)
  codemap query --recipe fan-out
  codemap query -r fan-out
  codemap query --json -r deprecated-symbols

  # Counts only (skip the rows)
  codemap query --json --summary -r deprecated-symbols
  codemap query --summary "SELECT * FROM symbols WHERE doc_comment LIKE '%@todo%'"

  # PR-scoped: rows touching files changed since main
  codemap query --json --changed-since origin/main -r fan-out
  codemap query --json --summary --changed-since HEAD~5 "SELECT file_path FROM symbols"

  # Functions in files changed since main: position in the project, and length on main
  codemap query --json -r large-functions --params min_lines=0,row_limit=-1 --changed-since main --position --base main

  # Group by directory / owner / workspace package
  codemap query --json --group-by directory -r fan-in
  codemap query --json --summary --group-by owner -r deprecated-symbols
  codemap query --json --summary --group-by package "SELECT file_path FROM symbols"

  # Snapshot a result, refactor, then diff
  codemap query --save-baseline -r visibility-tags          # save under name "visibility-tags"
  # ... refactor ...
  codemap query --json --baseline -r visibility-tags        # full diff
  codemap query --json --summary --baseline -r visibility-tags   # counts only
  codemap query --save-baseline=pre-refactor "SELECT name, file_path FROM symbols WHERE visibility = 'beta'"
  codemap query --baseline=pre-refactor "SELECT name, file_path FROM symbols WHERE visibility = 'beta'"
  codemap query --baselines                                 # list
  codemap query --drop-baseline pre-refactor                # delete

  # Inspect recipes without touching the DB
  codemap recipes --json
  codemap query --print-sql fan-out
  codemap query --recipe find-references --params name=usePermissions --print-plan
  codemap query --recipe find-references --params name=usePermissions --print-plan --json

  # Decision surface: rows an agent can cite, and codemap verify can re-check
  codemap query --json -r fan-out --surface .codemap/surfaces/fan-out.json
`);
}

export async function runQueryCmd(opts: {
  root: string;
  configFile: string | undefined;
  stateDir?: string | undefined;
  sql: string;
  json?: boolean;
  noAutoIndex?: boolean | undefined;
  ephemeral?: boolean | undefined;
  format?: OutputFormat;
  badgeStyle?: BadgeStyle;
  ci?: boolean;
  summary?: boolean;
  changedSince?: string | undefined;
  recipeId?: string | undefined;
  groupBy?: GroupByMode | undefined;
  saveBaseline?: string | true | undefined;
  baseline?: string | true | undefined;
  recipeParams?: RecipeParamValues | undefined;
  withRowKeys?: boolean | undefined;
  surface?: string | undefined;
  position?: boolean | undefined;
  base?: string | undefined;
  search?: SearchRequest | undefined;
}): Promise<void> {
  const effectiveFormat: OutputFormat =
    opts.format ?? (opts.json === true ? "json" : "text");
  const isJson = effectiveFormat === "json";
  const errorsAsJson = effectiveFormat !== "text";
  let querySucceeded = false;
  const ephemeralRun = opts.ephemeral === true || isEphemeralMode();
  const ownsEphemeralHandle = ephemeralRun && peekEphemeralDatabase() === null;
  try {
    if (ephemeralRun && opts.noAutoIndex === true) {
      emitErrorMaybeJson(EPHEMERAL_NO_AUTO_INDEX_MESSAGE, errorsAsJson);
      return;
    }
    if (
      ephemeralRun &&
      (opts.saveBaseline !== undefined || opts.baseline !== undefined)
    ) {
      emitErrorMaybeJson(EPHEMERAL_BASELINE_MESSAGE, errorsAsJson);
      return;
    }
    if (opts.surface !== undefined) {
      const offenders: string[] = [];
      if (ephemeralRun) offenders.push("--ephemeral");
      if (opts.summary === true) offenders.push("--summary");
      if (opts.groupBy !== undefined) offenders.push("--group-by");
      if (opts.saveBaseline !== undefined) offenders.push("--save-baseline");
      if (opts.baseline !== undefined) offenders.push("--baseline");
      if (offenders.length > 0) {
        emitErrorMaybeJson(surfaceRefusalMessage(offenders), errorsAsJson);
        return;
      }
    }
    if (ephemeralRun) {
      assertAdHocSqlAllowed(opts.sql);
      assertSingleQueryStatement(opts.sql);
    }

    await bootstrapCodemap(opts);

    let changedFiles: Set<string> | undefined;
    if (opts.changedSince !== undefined) {
      const result = getFilesChangedSince(opts.changedSince, getProjectRoot());
      if (!result.ok) {
        emitErrorMaybeJson(result.error, errorsAsJson);
        return;
      }
      changedFiles = result.files;
    }

    const recipeActions =
      opts.recipeId !== undefined
        ? getQueryRecipeActionsRendered(opts.recipeId, opts.recipeParams)
        : undefined;
    const bindValues = resolveRecipeBindValues({
      recipeId: opts.recipeId,
      params: opts.recipeParams,
      json: errorsAsJson,
    });
    if ("error" in bindValues) return;
    const measuredRecipe =
      opts.position === true || opts.base !== undefined
        ? opts.recipeId
        : undefined;
    const query =
      measuredRecipe === undefined
        ? { sql: opts.sql, bindValues: bindValues.values }
        : await (
            await import("../application/recipe-measure")
          ).buildMeasureQuery({
            recipeId: measuredRecipe,
            params: opts.recipeParams,
            position: opts.position === true,
            base: opts.base,
            root: getProjectRoot(),
          });

    const printRows = (
      rows: readonly unknown[] | undefined,
      isMeasured: boolean,
    ): void => {
      if (opts.withRowKeys) {
        const identity =
          opts.recipeId === undefined
            ? undefined
            : getQueryRecipeIdentity(opts.recipeId);
        let keyedRows: readonly unknown[];
        if (rows === undefined) {
          keyedRows = queryRows(query.sql, query.bindValues, {
            recipeId: opts.recipeId,
            root: getProjectRoot(),
            changedFiles,
          });
        } else {
          keyedRows = rows;
        }
        console.log(
          JSON.stringify(keyedRows.map((row) => withRowKey(row, identity))),
        );
        for (const line of stderrNotes(
          answerActions(keyedRows, recipeActions),
        )) {
          console.error(line);
        }
        querySucceeded = true;
        return;
      }

      if (effectiveFormat !== "text" && effectiveFormat !== "json") {
        const result = printFormattedQuery(query.sql, {
          format: effectiveFormat,
          recipeId: opts.recipeId,
          changedFiles,
          bindValues: query.bindValues,
          ci: opts.ci === true,
          badgeStyle: opts.badgeStyle ?? "markdown",
          isMeasured,
          rows,
        });
        if (result.ok) {
          querySucceeded = true;
          if (result.ciGateExitCode !== 0) {
            process.exitCode = result.ciGateExitCode;
          }
        } else {
          process.exitCode = 1;
        }
        return;
      }

      const code = printQueryResult(query.sql, {
        json: isJson,
        summary: opts.summary,
        isMeasured,
        changedFiles,
        recipeActions,
        bindValues: query.bindValues,
        recipeId: opts.recipeId,
        root: getProjectRoot(),
        adHoc: opts.recipeId === undefined,
        rows,
      });
      if (code === 0) querySucceeded = true;
      if (code !== 0) process.exitCode = code;
    };

    const readAndPrint = async (
      freshness: IndexFreshness | null,
    ): Promise<void> => {
      reportQueryFreshness(freshness);
      const hits =
        opts.recipeId === undefined
          ? await findHitsForSql(opts.sql, opts.search)
          : await findHitsOfRecipe({
              sql: opts.sql,
              params: getQueryRecipeParams(opts.recipeId),
              bindValues: bindValues.values,
            });
      withHits(hits, printWithNotices);
    };

    const printWithNotices = (gaps: readonly string[]): void => {
      const { messages, notMeasured } = readAnswerNotices(
        {
          sql: opts.sql,
          recipeId: opts.recipeId,
          bindValues: bindValues.values,
          changedFiles,
          gaps,
        },
        getProjectRoot(),
      );
      printAnswer(notMeasured);
      if (!querySucceeded) return;
      for (const line of messages.flatMap((generalWarning) =>
        stderrNotes({ generalWarning }),
      )) {
        console.error(line);
      }
      if (opts.ci === true && notMeasured !== undefined) process.exitCode = 1;
    };

    const printAnswer = (notMeasured: string | undefined): void => {
      const isMeasured = notMeasured === undefined;
      if (opts.surface !== undefined) {
        const written = writeDecisionSurfaceForQuery({
          path: opts.surface,
          sql: opts.sql,
          bindValues: bindValues.values,
          changedFiles,
          recipeId: opts.recipeId ?? null,
          declaredParams:
            opts.recipeId === undefined
              ? undefined
              : getQueryRecipeParams(opts.recipeId),
          resolvedParams: bindValues.values,
          identity:
            opts.recipeId === undefined
              ? undefined
              : getQueryRecipeIdentity(opts.recipeId),
          root: getProjectRoot(),
          commit: getCurrentCommit(),
        });
        if (!written.ok) {
          emitErrorMaybeJson(written.error, errorsAsJson);
          return;
        }
        console.error(
          `Wrote decision surface ${written.path} (${written.row_count} row(s), surface version ${written.version}).`,
        );
        printRows(written.rows, isMeasured);
        return;
      }

      if (opts.withRowKeys) {
        printRows(undefined, isMeasured);
        return;
      }

      if (opts.saveBaseline !== undefined) {
        const before = process.exitCode;
        runSaveBaseline({
          sql: opts.sql,
          json: isJson,
          recipeId: opts.recipeId,
          baselineName:
            opts.saveBaseline === true
              ? (opts.recipeId as string)
              : opts.saveBaseline,
          changedFiles,
          bindValues: bindValues.values,
          notMeasured,
        });
        if (process.exitCode !== 1 || before === 1) querySucceeded = true;
        return;
      }
      if (opts.baseline !== undefined) {
        const before = process.exitCode;
        runBaselineDiff({
          sql: opts.sql,
          json: isJson,
          summary: opts.summary === true,
          isMeasured,
          baselineName:
            opts.baseline === true ? (opts.recipeId as string) : opts.baseline,
          changedFiles,
          recipeActions,
          recipeId: opts.recipeId,
          bindValues: bindValues.values,
          adHoc: opts.recipeId === undefined,
        });
        if (process.exitCode !== 1 || before === 1) querySucceeded = true;
        return;
      }

      if (opts.groupBy !== undefined) {
        const before = process.exitCode;
        runGroupedQuery({
          sql: query.sql,
          json: isJson,
          summary: opts.summary === true,
          isMeasured,
          groupBy: opts.groupBy,
          changedFiles,
          recipeActions,
          recipeId: opts.recipeId,
          bindValues: query.bindValues,
          root: getProjectRoot(),
        });
        if (process.exitCode !== 1 || before === 1) querySucceeded = true;
        return;
      }

      printRows(undefined, isMeasured);
    };

    const preparedQuery: PreparedQueryOptions = {
      noAutoIndex: opts.noAutoIndex,
      scope:
        opts.recipeId === undefined || measuredRecipe !== undefined
          ? undefined
          : buildRecipeScope(
              opts.recipeId,
              opts.recipeParams,
              getProjectRoot(),
            ),
      readsChurn: readsChurn(opts),
    };
    const runRead = async (): Promise<void> => {
      if (isEphemeralMode()) {
        const { scope } = preparedQuery;
        if (
          scope !== undefined &&
          (await runScopedEphemeralInOperation(scope, async (run) => {
            reportEphemeralIndex(run.files, run.elapsed_ms);
            console.error(formatCoverageLine(run.coverage));
            await readAndPrint(null);
          }))
        ) {
          return;
        }
        if (!isEphemeralIndexBuilt()) {
          console.error(
            "Ephemeral: this query needs the full index; indexing the whole project in memory.",
          );
        }
        const built = await ensureEphemeralIndexInOperation();
        if (built !== null) {
          reportEphemeralIndex(built.indexed, built.elapsedMs);
        }
      }
      await readPreparedQuery(readAndPrint, preparedQuery);
    };
    if (isEphemeralMode()) await runExclusive(runRead);
    else await runRead();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    emitErrorMaybeJson(msg, errorsAsJson);
  } finally {
    if (opts.recipeId !== undefined && querySucceeded && !isEphemeralMode()) {
      tryRecordRecipeRun(opts.recipeId);
    }
    if (ownsEphemeralHandle) await closeEphemeral();
  }
}

function reportEphemeralIndex(files: number, elapsedMs: number): void {
  console.error(
    `Ephemeral: indexed ${files} file(s) in ${Math.round(elapsedMs)}ms in memory; nothing written to the state dir.`,
  );
}

function resolveRecipeBindValues(opts: {
  recipeId: string | undefined;
  params: RecipeParamValues | undefined;
  json: boolean;
}): { values: ResolvedRecipeParamValue[] } | { error: true } {
  if (opts.recipeId === undefined) return { values: [] };
  const resolved = resolveRecipeParams({
    recipeId: opts.recipeId,
    declared: getQueryRecipeParams(opts.recipeId),
    provided: opts.params,
    projectRoot: getProjectRoot(),
  });
  if (!resolved.ok) {
    emitErrorMaybeJson(resolved.error, opts.json);
    return { error: true };
  }
  return { values: resolved.values };
}

export async function runListBaselinesCmd(opts: {
  root: string;
  configFile: string | undefined;
  stateDir?: string | undefined;
  json: boolean;
}): Promise<void> {
  try {
    await bootstrapCodemap(opts);
    const db = openDb();
    try {
      const rows = listQueryBaselines(db);
      if (opts.json) {
        console.log(JSON.stringify(rows));
      } else if (rows.length === 0) {
        console.log("(no baselines)");
      } else {
        console.table(rows);
      }
    } finally {
      closeDb(db, { readonly: true });
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    emitErrorMaybeJson(msg, opts.json);
  }
}

export async function runDropBaselineCmd(opts: {
  root: string;
  configFile: string | undefined;
  stateDir?: string | undefined;
  name: string;
  json: boolean;
}): Promise<void> {
  try {
    await bootstrapCodemap(opts);
    const db = openDb();
    try {
      const dropped = deleteQueryBaseline(db, opts.name);
      if (!dropped) {
        emitErrorMaybeJson(
          `codemap: no baseline named "${opts.name}". Use --baselines to list saved baselines.`,
          opts.json,
        );
        return;
      }
      if (opts.json) {
        console.log(JSON.stringify({ dropped: opts.name }));
      } else {
        console.log(`Dropped baseline: ${opts.name}`);
      }
    } finally {
      closeDb(db);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    emitErrorMaybeJson(msg, opts.json);
  }
}

type FormattedQueryResult = { ok: true; ciGateExitCode: 0 | 1 } | { ok: false };

function printFormattedQuery(
  sql: string,
  opts: {
    format: Exclude<OutputFormat, "text" | "json">;
    recipeId: string | undefined;
    changedFiles: Set<string> | undefined;
    bindValues: ResolvedRecipeParamValue[] | undefined;
    ci?: boolean;
    badgeStyle: BadgeStyle;
    isMeasured: boolean;
    rows?: readonly unknown[] | undefined;
  },
): FormattedQueryResult {
  try {
    let rows: Record<string, unknown>[];
    if (opts.rows !== undefined) {
      rows = [...(opts.rows as Record<string, unknown>[])];
    } else {
      rows = queryRows(sql, opts.bindValues, {
        recipeId: opts.recipeId,
        root: getProjectRoot(),
        changedFiles: opts.changedFiles,
      }) as Record<string, unknown>[];
    }

    const locWarning = noLocatableFindingsWarning(opts.format, rows, {
      ci: opts.ci === true,
    });
    if (locWarning !== undefined) console.error(locWarning);
    const unusableWarning = unusableRowsWarning(opts.format, rows);
    if (unusableWarning !== undefined) console.error(unusableWarning);

    const formatted = formatQueryRows({
      rows,
      format: opts.format,
      recipeId: opts.recipeId,
      badgeStyle: opts.badgeStyle,
      isMeasured: opts.isMeasured,
      projectRoot: getProjectRoot(),
    });
    if (!formatted.ok) {
      console.log(JSON.stringify({ error: formatted.error }));
      return { ok: false };
    }
    if (opts.format === "annotations") {
      if (formatted.text.length > 0) console.log(formatted.text);
      return { ok: true, ciGateExitCode: 0 };
    }
    console.log(formatted.text);
    return {
      ok: true,
      ciGateExitCode:
        opts.format === "sarif" && opts.ci === true && rows.length > 0 ? 1 : 0,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.log(JSON.stringify({ error: msg }));
    return { ok: false };
  }
}

function emitErrorMaybeJson(message: string, json: boolean | undefined) {
  if (json === true) {
    console.log(JSON.stringify({ error: message }));
  } else {
    console.error(message);
  }
  process.exitCode = 1;
}

function runGroupedQuery(opts: {
  sql: string;
  json: boolean;
  summary: boolean;
  isMeasured: boolean;
  groupBy: GroupByMode;
  changedFiles: Set<string> | undefined;
  recipeActions: readonly RecipeAction[] | undefined;
  recipeId: string | undefined;
  bindValues: ResolvedRecipeParamValue[] | undefined;
  root: string;
}) {
  const bucketize = resolveBucketizer(opts.groupBy, opts.root);
  if ("error" in bucketize) {
    emitErrorMaybeJson(bucketize.error, opts.json);
    return;
  }

  let rows: unknown[];
  try {
    rows = queryRows(opts.sql, opts.bindValues, {
      recipeId: opts.recipeId,
      root: opts.root,
      changedFiles: opts.changedFiles,
    });
  } catch (err) {
    emitErrorMaybeJson(
      err instanceof Error ? err.message : String(err),
      opts.json,
    );
    return;
  }

  const group = getQueryRecipeGroup(opts.recipeId);
  const grouped = groupRowsBy(
    rows,
    bucketize.fn,
    bucketize.noBucketLabel,
    (found) => countFindings(found, group).count,
  );
  const counts = grouped.map(({ key, count }) => ({
    key,
    count: opts.summary && !opts.isMeasured ? null : count,
  }));

  if (opts.json) {
    if (opts.summary) {
      console.log(JSON.stringify({ group_by: opts.groupBy, groups: counts }));
    } else {
      console.log(
        JSON.stringify({
          group_by: opts.groupBy,
          ...answerActions(rows, opts.recipeActions),
          groups: grouped,
        }),
      );
    }
    return;
  }

  if (grouped.length === 0) {
    console.log("(no results)");
    return;
  }
  if (opts.summary) {
    console.log(`group_by: ${opts.groupBy}`);
    for (const { key, count } of counts) {
      console.log(`  ${key}: ${count ?? "not measured"}`);
    }
    return;
  }
  console.log(`group_by: ${opts.groupBy}`);
  console.table(counts);
}

function runSaveBaseline(opts: {
  sql: string;
  json: boolean;
  recipeId: string | undefined;
  baselineName: string;
  changedFiles: Set<string> | undefined;
  bindValues: ResolvedRecipeParamValue[] | undefined;
  notMeasured: string | undefined;
}) {
  let rows: unknown[];
  try {
    rows = queryRows(opts.sql, opts.bindValues, {
      recipeId: opts.recipeId,
      root: getProjectRoot(),
    });
  } catch (err) {
    emitErrorMaybeJson(
      err instanceof Error ? err.message : String(err),
      opts.json,
    );
    return;
  }
  if (opts.notMeasured !== undefined) {
    emitErrorMaybeJson(
      unmeasuredBaselineMessage(opts.baselineName, opts.notMeasured),
      opts.json,
    );
    return;
  }
  if (opts.changedFiles !== undefined) {
    rows = filterRowsByChangedFiles(rows, opts.changedFiles);
  }

  const db = openDb();
  let savedAt: number;
  let gitRef: string | null;
  try {
    savedAt = Date.now();
    gitRef = getCurrentCommit() || null;
    upsertQueryBaseline(db, {
      name: opts.baselineName,
      recipe_id: opts.recipeId ?? null,
      sql: opts.sql,
      rows_json: JSON.stringify(rows),
      row_count: rows.length,
      git_ref: gitRef,
      created_at: savedAt,
    });
  } finally {
    closeDb(db);
  }

  if (opts.json) {
    console.log(
      JSON.stringify({
        saved: opts.baselineName,
        recipe_id: opts.recipeId ?? null,
        row_count: rows.length,
        git_ref: gitRef,
        created_at: savedAt,
      }),
    );
  } else {
    const ref = gitRef ? ` @ ${gitRef.slice(0, 8)}` : "";
    console.log(
      `Saved baseline "${opts.baselineName}" (${rows.length} rows${ref}).`,
    );
  }
}

function runBaselineDiff(opts: {
  sql: string;
  json: boolean;
  summary: boolean;
  isMeasured: boolean;
  baselineName: string;
  changedFiles: Set<string> | undefined;
  recipeActions: readonly RecipeAction[] | undefined;
  recipeId: string | undefined;
  bindValues: ResolvedRecipeParamValue[] | undefined;
  adHoc?: boolean;
}) {
  const result = compareQueryBaseline({
    baselineName: opts.baselineName,
    sql: opts.sql,
    bindValues: opts.bindValues,
    changedFiles: opts.changedFiles,
    summary: opts.summary,
    isMeasured: opts.isMeasured,
    recipeActions: opts.recipeActions,
    recipeId: opts.recipeId,
    root: getProjectRoot(),
    adHoc: opts.adHoc === true,
  });

  if ("error" in result) {
    emitErrorMaybeJson(result.error, opts.json);
    return;
  }

  if (opts.json) {
    console.log(JSON.stringify(result));
    return;
  }

  const { baseline, current_row_count, added, removed } = result;
  const saved = `baseline "${baseline.name}": ${baseline.row_count} rows`;
  if (added === null || removed === null) {
    console.log(`${saved} → not measured`);
    return;
  }
  const current = `${saved} → ${current_row_count} rows`;
  if (typeof added === "number" || typeof removed === "number") {
    console.log(`${current}  (+${added} / -${removed})`);
    return;
  }
  console.log(`${current}  (+${added.length} / -${removed.length})`);
  if (added.length > 0) {
    console.log(`\n  added (+${added.length}):`);
    console.table(added);
  }
  if (removed.length > 0) {
    console.log(`\n  removed (-${removed.length}):`);
    console.table(removed);
  }
  if (added.length === 0 && removed.length === 0) {
    console.log("  no diff.");
  }
}
