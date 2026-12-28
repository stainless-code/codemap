import type { AffectedSummary } from "./affected-engine";
import type { RecipeAction } from "./recipes-loader";

export interface AnswerNotes {
  intro?: string;
  warning?: string;
  generalWarning?: string;
  affectedSummary?: AffectedSummary;
  actions?: readonly RecipeAction[];
}

/** External: Node's HTTP client refuses a response with more than 16 KiB of headers. */
const HEADER_ACTIONS_MAX = 8 * 1024;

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

export function httpNotes(notes: AnswerNotes): [name: string, value: string][] {
  const { intro, warning, generalWarning, affectedSummary, actions } = notes;
  return [
    ...header("X-Codemap-Answer", intro),
    ...header("X-Codemap-Graph-Warning", warning),
    ...header("X-Codemap-Warning", generalWarning),
    ...header(
      "X-Codemap-Affected-Summary",
      affectedSummary && JSON.stringify(affectedSummary),
    ),
    ...header("X-Codemap-Actions", actions && actionsHeader(actions)),
  ];
}

export function stderrNotes(notes: AnswerNotes): string[] {
  const { intro, warning, generalWarning, actions } = notes;
  return [
    ...(intro === undefined ? [] : [intro]),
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

export function asciiHeaderValue(value: string): string {
  return value
    .toWellFormed()
    .replace(/[^ -~]|%/gu, (character) => encodeURIComponent(character));
}
