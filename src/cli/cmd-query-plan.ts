import { buildQueryPlan } from "../application/query-planner";
import type {
  PlanFullReason,
  PlanNote,
  PlannerIndexStatus,
  QueryPlan,
} from "../application/query-planner";
import {
  getQueryRecipeCatalogEntry,
  getQueryRecipeParams,
  isMentionsOnlyRecipe,
  unknownQueryRecipeMessage,
} from "../application/query-recipes";
import type {
  QueryRecipeCatalogEntry,
  RecipeParam,
} from "../application/query-recipes";
import {
  recipeParamValuesFromResolved,
  resolveRecipeParams,
} from "../application/recipe-params";
import type { RecipeParamValues } from "../application/recipe-params";
import { getDatabasePath } from "../runtime";
import { bootstrapCodemap } from "./bootstrap-codemap";
import { emitJsonError } from "./emit-tool-result";

export interface PrintPlanOpts {
  root: string;
  configFile: string | undefined;
  stateDir?: string | undefined;
  recipeId: string;
  recipeParams?: RecipeParamValues | undefined;
  json: boolean;
}

/**
 * `codemap query --recipe <id> --params … --print-plan` — show what a scoped
 * index would cover for this run, without indexing or executing the recipe.
 *
 * The JSON shape is fixed at `{anchor, mode, files}`; the human text also
 * names the recipe, the bound params, every anchor value it could not use, and
 * what the planner found at the configured database path.
 */
export async function runPrintPlanCmd(opts: PrintPlanOpts): Promise<void> {
  try {
    await bootstrapCodemap({ ...opts, readOnly: true });
    const entry = getQueryRecipeCatalogEntry(opts.recipeId);
    if (entry === undefined) {
      fail(unknownQueryRecipeMessage(opts.recipeId), opts.json);
      return;
    }
    const declared = getQueryRecipeParams(opts.recipeId);
    const resolved = resolveRecipeParams({
      recipeId: opts.recipeId,
      declared,
      provided: opts.recipeParams,
    });
    if (!resolved.ok) {
      fail(resolved.error, opts.json);
      return;
    }
    const values = recipeParamValuesFromResolved(declared, resolved.values);
    const plan = buildQueryPlan({
      anchor: entry.anchor,
      params: values,
      sql: entry.sql,
      plan: entry.plan,
      mentionsOnly: isMentionsOnlyRecipe(entry, values),
      databasePath: getDatabasePath(),
    });
    if (opts.json) {
      console.log(
        JSON.stringify({
          anchor: plan.anchor,
          mode: plan.mode,
          files: plan.files,
        }),
      );
      return;
    }
    console.log(
      formatPlanText(
        opts.recipeId,
        declared,
        values,
        plan,
        scanNote(entry, values),
      ),
    );
  } catch (err) {
    fail(
      `codemap query --print-plan: ${err instanceof Error ? err.message : String(err)}`,
      opts.json,
    );
  }
}

function fail(message: string, json: boolean): void {
  if (json) {
    emitJsonError(message);
    return;
  }
  console.error(message);
  process.exitCode = 1;
}

function formatPlanText(
  recipeId: string,
  declared: readonly RecipeParam[] | undefined,
  values: RecipeParamValues,
  plan: QueryPlan,
  scan: string,
): string {
  const lines = [`recipe: ${recipeId}`, `anchor: ${plan.anchor}`];
  const bound = (declared ?? [])
    .filter((param) => values[param.name] !== undefined)
    .map((param) => `${param.name}=${String(values[param.name])}`);
  lines.push(`params: ${bound.length > 0 ? bound.join(", ") : "(none)"}`);
  for (const note of plan.notes) lines.push(formatNote(note));
  if (plan.mode === "full") {
    lines.push(formatFullReason(plan.fullReason));
    return lines.join("\n");
  }
  lines.push(
    `mode: scoped (${plan.files.length} file${plan.files.length === 1 ? "" : "s"})`,
  );
  const indexNote = formatIndexNote(plan.index, scan);
  if (indexNote !== undefined) lines.push(indexNote);
  if (plan.files.length === 0) {
    lines.push(
      "note: no file matched the anchor value, so a scoped index would need nothing.",
    );
  }
  for (const file of plan.files) lines.push(`  ${file}`);
  return lines.join("\n");
}

function formatNote(note: PlanNote): string {
  const value = JSON.stringify(note.value);
  switch (note.kind) {
    case "outside-root": {
      return `note: anchor path ${value} is outside the project root — it is not read and not planned.`;
    }
    case "symlink-outside": {
      return `note: anchor path ${value} is a symlink to a target outside the project root — it is not read and not planned.`;
    }
    case "symlink": {
      return `note: anchor path ${value} is a symbolic link or passes through one — links are skipped and it is not read or planned.`;
    }
    case "missing": {
      return `note: anchor path ${value} is not a file in this project — it is not planned.`;
    }
    case "directory": {
      return `note: anchor path ${value} is a directory, not a file — this anchor names exact files, so it is not planned.`;
    }
    case "prefix-empty": {
      return `note: anchor prefix ${value} matches no included file in this project — it is not planned.`;
    }
  }
}

function formatFullReason(reason: PlanFullReason | undefined): string {
  switch (reason) {
    case "no-anchor-value": {
      return "mode: full — no anchor value was supplied for this run, so the recipe reads the whole repo and needs a complete index.";
    }
    case "anchors-rejected": {
      return "mode: full — every anchor value supplied for this run was dropped (see the notes above), so the recipe reads the whole repo and needs a complete index.";
    }
    case "unresolved-imports": {
      return "mode: full — an importer of a deleted file uses a specifier no project mapping expands, so a scoped index could miss it; this run needs a complete index.";
    }
    case "transitive-needs-index": {
      return "mode: full — this recipe walks a graph past the anchor's one hop, which the planner can only read from an existing index; index the repo first to plan this run.";
    }
    case "name-predicate-not-exact": {
      return "mode: full — this recipe matches the name with a pattern rather than one exact value, so the files it reads cannot be enumerated from the anchor; run it against the whole repo.";
    }
    case "name-not-searchable": {
      return "mode: full — a text search cannot find every file that can hold this name (`default`, or a name that is not a plain identifier), so this run needs a complete index.";
    }
    case "name-too-common": {
      return "mode: full — more than a quarter of the repo's files mention this name, so a full index is as fast as a scoped one.";
    }
    case "calls-without-provenance": {
      return "mode: full — the index's `calls` table predates `provenance`, which this recipe's call walk filters on; re-index to add the column, or run the recipe against the whole repo.";
    }
    default: {
      return "mode: full — whole-repo recipe; it needs a complete index, not a scoped one.";
    }
  }
}

/** How the plan was worked out when no index could be read. */
function scanNote(
  entry: QueryRecipeCatalogEntry,
  values: RecipeParamValues,
): string {
  if (isMentionsOnlyRecipe(entry, values)) {
    return "the files came from a text search for the name.";
  }
  return entry.anchor === "symbol"
    ? "symbol matches came from a text scan of the include set; one-hop neighbours were resolved on disk."
    : "imports and importers were resolved from the files on disk.";
}

/**
 * The scoped-mode index note distinguishes the ways the fallback can happen: no
 * index, an index without the planner tables, a stale index, and a read-only
 * open failure. Only the first is fixed by indexing the repo; the second needs
 * a full re-index; the stale index needs the re-index the run would perform; the
 * last needs the file itself looked at.
 */
function formatIndexNote(
  status: PlannerIndexStatus,
  scan: string,
): string | undefined {
  switch (status) {
    case "no-index": {
      return `note: no index at the configured database path — ${scan}`;
    }
    case "incomplete-index": {
      return `note: the index at the configured database path has no planner tables this plan reads — ${scan} Run a full index to plan from it.`;
    }
    case "stale-index": {
      return `note: the index at the configured database path is older than the checkout — ${scan} Re-index to plan from it.`;
    }
    case "legacy-index": {
      return `note: the index at the configured database path predates a column this plan reads — ${scan} Re-index to plan from it.`;
    }
    case "unreadable-index": {
      return `note: the index at the configured database path could not be opened read-only — ${scan} Check the database file before trusting a scoped plan.`;
    }
    case "used":
    case "unprobed": {
      return undefined;
    }
  }
}
