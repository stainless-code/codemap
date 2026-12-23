import type { AffectedSummary } from "./affected-engine";
import type { RecipeAction } from "./recipes-loader";

/**
 * What belongs to an answer and not to one of its rows. A plain list has no
 * place for it, so it travels next to the list: as MCP content blocks, HTTP
 * headers, or lines on stderr. A new kind of note gets its field here and its
 * line in {@link mcpNotes}, {@link httpNotes} and {@link stderrNotes}.
 */
export interface AnswerNotes {
  /** Graph-channel warning (imports mostly unresolved). */
  warning?: string;
  /** General warning that is not about the import graph. */
  generalWarning?: string;
  affectedSummary?: AffectedSummary;
  /** What to do with a row. An answer that is an object has them as a key. */
  actions?: readonly RecipeAction[];
}

/** Node's HTTP client refuses a response with more than 16 KiB of headers. */
const HEADER_ACTIONS_MAX = 8 * 1024;

/**
 * The recipe's actions, if a row uses them. A row with its own `actions`
 * column keeps it and does not.
 */
export function answerActions(
  rows: readonly unknown[],
  actions: readonly RecipeAction[] | undefined,
): Pick<AnswerNotes, "actions"> {
  if (actions === undefined || actions.length === 0) return {};
  const used = rows.some(
    (row) => typeof row === "object" && row !== null && !("actions" in row),
  );
  return used ? { actions } : {};
}

/** Text of the MCP content blocks after the rows. */
export function mcpNotes(notes: AnswerNotes): string[] {
  const { warning, generalWarning, affectedSummary, actions } = notes;
  return [
    ...(warning === undefined ? [] : [`@codemap/graph_warning\n${warning}`]),
    ...(generalWarning === undefined
      ? []
      : [`@codemap/warning\n${generalWarning}`]),
    ...(actions === undefined
      ? []
      : [`@codemap/actions\n${JSON.stringify(actions)}`]),
    ...(affectedSummary === undefined
      ? []
      : [`@codemap/affected_summary\n${JSON.stringify(affectedSummary)}`]),
  ];
}

/** HTTP response headers; a caller joins one that is already set with `; `. */
export function httpNotes(notes: AnswerNotes): [name: string, value: string][] {
  const { warning, generalWarning, affectedSummary, actions } = notes;
  return [
    ...header("X-Codemap-Graph-Warning", warning),
    ...header("X-Codemap-Warning", generalWarning),
    ...header(
      "X-Codemap-Affected-Summary",
      affectedSummary && JSON.stringify(affectedSummary),
    ),
    ...header("X-Codemap-Actions", actions && actionsHeader(actions)),
  ];
}

/** Lines for stderr, so that stdout stays the plain list. */
export function stderrNotes(notes: AnswerNotes): string[] {
  const { warning, generalWarning, actions } = notes;
  return [
    ...(warning === undefined ? [] : [warning]),
    ...(generalWarning === undefined ? [] : [generalWarning]),
    ...(actions === undefined
      ? []
      : [`@codemap/actions ${JSON.stringify(actions)}`]),
  ];
}

function header(
  name: string,
  value: string | undefined,
): [name: string, value: string][] {
  return value === undefined ? [] : [[name, asciiHeaderValue(value)]];
}

/** Long actions of a project recipe go without their descriptions, as types, or not at all. */
function actionsHeader(actions: readonly RecipeAction[]): string | undefined {
  const full = JSON.stringify(actions);
  if (asciiHeaderValue(full).length <= HEADER_ACTIONS_MAX) return full;
  const short = JSON.stringify(
    actions.map(({ description: _description, ...action }) => action),
  );
  if (asciiHeaderValue(short).length <= HEADER_ACTIONS_MAX) return short;
  const types = JSON.stringify(actions.map(({ type }) => ({ type })));
  return asciiHeaderValue(types).length <= HEADER_ACTIONS_MAX
    ? types
    : undefined;
}

// Escape unsafe characters and literal percent signs so the header can be decoded.
export function asciiHeaderValue(value: string): string {
  return value
    .toWellFormed()
    .replace(/[^ -~]|%/gu, (character) => encodeURIComponent(character));
}
