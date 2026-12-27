import type { ImpactMatch, ImpactResult } from "./impact-answer";
import type { NotChecked, PossibleCalls } from "./possible-calls";
import { isSubtype } from "./subtypes";

export function formatImpact(result: ImpactResult): string {
  const { answer, warning, note, folders, matches } = result;
  const { possible_calls, not_checked } = result;
  const groups = Map.groupBy(matches, headingOf);
  return [
    [answer, warning, note].filter(Boolean).join("\n"),
    folders && describeFolders(folders),
    ...[...groups].map(([heading, rows]) => listRows(heading, rows)),
    possible_calls && describePossibleCalls(possible_calls),
    not_checked && describeNotChecked(not_checked),
  ]
    .filter(Boolean)
    .join("\n\n");
}

const describeFolders = (
  folders: NonNullable<ImpactResult["folders"]>,
): string =>
  `By folder: ${folders.map(({ folder, direct }) => `${folder} ${direct}`).join(", ")}`;

const DIRECT_HEADINGS: Record<ImpactMatch["edge"], string> = {
  called_by: "Direct callers",
  called_via_base:
    "Through an interface or a base class, may run another class",
  called_by_name: "Only the name fits, may call something else",
  created_by: "Creates the object that holds it",
  calls: "Calls",
  creates: "Calls",
  depended_on_by: "Imported in",
  imported_by: "Imported in",
  depends_on: "Imports",
  imports: "Imports",
  extended_by: "Extended or implemented by",
  implemented_by: "Extended or implemented by",
};

const HEADINGS_BEHIND: Partial<Record<ImpactMatch["edge"], string>> = {
  called_via_base: "Callers",
  called_by_name: "Callers",
  called_by: "Callers",
  created_by: "Callers",
};

const headingOf = ({ depth, edge }: ImpactMatch): string =>
  depth === 1
    ? DIRECT_HEADINGS[edge]
    : `${HEADINGS_BEHIND[edge] ?? DIRECT_HEADINGS[edge]}, step ${depth}`;

function listRows(heading: string, rows: readonly ImpactMatch[]): string {
  const { kind, call_lines } = rows[0]!;
  if (call_lines !== undefined)
    return listByFile(heading, rows, describeCaller);
  if (isSubtype(rows[0]!)) {
    return listByFile(
      heading,
      rows,
      ({ line_start, name }) => `${line_start} ${name}`,
    );
  }
  return kind === "file"
    ? listNames(heading, rows, splitPath)
    : listNames(heading, rows, (row) => [
        row.file_path,
        `${row.name}${marksOf(row)}`,
      ]);
}

function describeCaller(row: ImpactMatch): string {
  const { name, call_lines = [], call, calls = 0, not_followed } = row;
  const [first, ...others] = call_lines;
  const more = calls - call_lines.length;
  return [
    `${first} ${name}`,
    not_followed ? " (not followed)" : "",
    call === undefined ? "" : `: ${call}`,
    others.length === 0
      ? ""
      : ` (also line${others.length === 1 ? "" : "s"} ${others.join(", ")}${more > 0 ? ` and ${more} more` : ""})`,
  ].join("");
}

const marksOf = ({ edge, via_base, by_name, not_followed }: ImpactMatch) =>
  [
    edge === "created_by" || edge === "creates" ? " (creates it)" : "",
    via_base ? " (via base)" : "",
    by_name ? " (by name)" : "",
    not_followed ? " (not followed)" : "",
  ].join("");

function listByFile(
  heading: string,
  rows: readonly ImpactMatch[],
  describe: (row: ImpactMatch) => string,
): string {
  return [
    `${heading}:`,
    ...[...Map.groupBy(rows, ({ file_path }) => file_path)].flatMap(
      ([file, inFile]) => [file, ...inFile.map((row) => `  ${describe(row)}`)],
    ),
  ].join("\n");
}

function splitPath({ file_path }: ImpactMatch): [string, string] {
  const at = file_path.lastIndexOf("/");
  return [file_path.slice(0, at + 1) || "./", file_path.slice(at + 1)];
}

function listNames(
  heading: string,
  rows: readonly ImpactMatch[],
  split: (row: ImpactMatch) => [place: string, name: string],
): string {
  const names = Map.groupBy(rows.map(split), ([place]) => place);
  return [
    `${heading}:`,
    ...[...names].map(
      ([place, inside]) =>
        `${place} ${[...new Set(inside.map(([, name]) => name))].join(", ")}`,
    ),
  ].join("\n");
}

function describePossibleCalls({
  total,
  places,
  more_places = [],
}: PossibleCalls): string {
  const more = total - places.length;
  return [
    `Places that may call one of these, codemap can't tell:`,
    ...places.map(
      ({ caller_name, callee_name, file_path, line_start, may_call }) =>
        `${file_path}:${line_start} ${caller_name}: ${callee_name}() may call ${may_call.join(", ")}`,
    ),
    ...(more > 0 ? [`and ${more} more, first ${more_places[0]}`] : []),
  ].join("\n");
}

function describeNotChecked({
  same_name = [],
  passed_on = [],
  module_passed_on = [],
  creators = [],
  in_components = [],
  more_same_name = 0,
  more_passed_on = 0,
  more_module_passed_on = 0,
  more_creators = 0,
  more_in_components = 0,
}: NotChecked): string {
  const more =
    more_same_name +
    more_passed_on +
    more_module_passed_on +
    more_creators +
    more_in_components;
  return [
    "Not checked:",
    ...same_name.map(
      ({ name, uses, more_uses }) =>
        `${name}: ${uses}${more_uses ? "+" : ""} uses of this name on objects codemap doesn't know`,
    ),
    ...passed_on.map(
      ({ name, first_use, uses }) =>
        `${name}: used without a call ${uses}x, first in ${first_use}`,
    ),
    ...module_passed_on.map(
      ({ name, first_use, uses }) =>
        `${name}: its whole module passed on ${uses}x, first in ${first_use}`,
    ),
    ...creators.map(
      ({ name, file_path, line_start }) =>
        `${name} (${file_path}:${line_start}) creates an object with a function of the list: run impact for it`,
    ),
    ...in_components.map(
      ({ name, first_import, files }) =>
        `${name}: imported by ${files} files whose calls codemap doesn't read, first in ${first_import}`,
    ),
    ...(more > 0 ? [`and ${more} more`] : []),
  ].join("\n");
}
