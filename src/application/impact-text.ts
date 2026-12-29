import type { ImpactMatch, ImpactResult } from "./impact-answer";
import { groupOf, headingOf } from "./impact-groups";
import { count } from "./name-paths";
import type { NotChecked, PossibleCalls } from "./possible-calls";

export function formatImpact(result: ImpactResult): string {
  const { answer, warning, note, folders, matches } = result;
  const { target, more_folders, possible_calls, not_checked } = result;
  const groups = Map.groupBy(matches, (row) => headingOf(row, target));
  return [
    [answer, warning, note].filter(Boolean).join("\n"),
    folders && describeFolders(folders, more_folders),
    ...[...groups].map(([heading, rows]) =>
      listRows(heading, rows, target.property_kind !== undefined),
    ),
    possible_calls && describePossibleCalls(possible_calls),
    not_checked && describeNotChecked(not_checked),
  ]
    .filter(Boolean)
    .join("\n\n");
}

function describeFolders(
  folders: NonNullable<ImpactResult["folders"]>,
  others: ImpactResult["more_folders"],
): string {
  const amount = ({
    direct,
    uncertain = 0,
  }: (typeof folders)[number] | NonNullable<typeof others>) =>
    uncertain === 0 ? `${direct}` : `${direct} (+${uncertain} uncertain)`;
  const named = folders.map((entry) => `${entry.folder} ${amount(entry)}`);
  if (others !== undefined) {
    named.push(
      `and ${count(others.folders, "more folder")} with ${amount(others)}`,
    );
  }
  return `By folder: ${named.join(", ")}`;
}

function listRows(
  heading: string,
  rows: readonly ImpactMatch[],
  isOfProperty: boolean,
): string {
  const [first] = rows;
  if (first!.call_lines !== undefined) {
    return listByFile(heading, rows, describeCaller);
  }
  if (groupOf(first!) === "uses") {
    return listByFile(
      heading,
      rows,
      ({ line_start, code, by_name }) =>
        `${line_start}${code === undefined ? "" : `: ${code}`}${by_name && !isOfProperty ? " (by name)" : ""}`,
    );
  }
  if (groupOf(first!) === "subtypes") {
    return listByFile(
      heading,
      rows,
      ({ line_start, name }) => `${line_start} ${name}`,
    );
  }
  return first!.kind === "file"
    ? listNames(heading, rows, splitPath)
    : listNames(heading, rows, (row) => [
        row.file_path,
        `${row.name}${marksOf(row)}`,
      ]);
}

function describeCaller(row: ImpactMatch): string {
  const { name, call_lines = [], call, calls = 0, not_followed } = row;
  const [first, ...others] = call_lines;
  const notes = [
    others.length === 0
      ? ""
      : `also line${others.length === 1 ? "" : "s"} ${others.join(", ")}`,
    calls > call_lines.length ? `${calls} calls in all` : "",
  ].filter(Boolean);
  return [
    `${first} ${name}`,
    not_followed ? " (not followed)" : "",
    call === undefined ? "" : `: ${call}`,
    notes.length === 0 ? "" : ` (${notes.join("; ")})`,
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
    ...(more > 0
      ? [
          `and ${more} more${more_places[0] === undefined ? "" : `, first ${more_places[0]}`}`,
        ]
      : []),
  ].join("\n");
}

function describeNotChecked({
  same_name = [],
  passed_on = [],
  module_passed_on = [],
  creators = [],
  own_versions = [],
  in_components = [],
  imports_to_no_file = [],
  more_same_name = 0,
  more_passed_on = 0,
  more_module_passed_on = 0,
  more_creators = 0,
  more_own_versions = 0,
  more_in_components = 0,
  more_imports_to_no_file = 0,
}: NotChecked): string {
  const more =
    more_same_name +
    more_passed_on +
    more_module_passed_on +
    more_creators +
    more_own_versions +
    more_in_components +
    more_imports_to_no_file;
  return [
    "Not checked:",
    ...same_name.map(
      ({ name, uses, more_uses }) =>
        `${name}: ${uses}${more_uses ? "+" : ""} ${uses === 1 ? "use" : "uses"} of this name on objects codemap doesn't know`,
    ),
    ...passed_on.map(
      ({ name, first_use, uses }) =>
        `${name}: used without a call ${uses}x, first in ${first_use}`,
    ),
    ...module_passed_on.map(
      ({ name, uses, places, more_uses }) =>
        `${name}: its whole module or object passed on ${uses}x: ${places.join(", ")}${more_uses === undefined ? "" : ` and ${more_uses} more`}`,
    ),
    ...creators.map(
      ({ name, file_path, line_start }) =>
        `${name} (${file_path}:${line_start}) creates an object with a function of the list: run impact for it`,
    ),
    ...own_versions.map(
      ({ name, file_path, line_start, calls, first_call }) =>
        `${name} (${file_path}:${line_start}) is a version of its own, called ${calls}x, first in ${first_call}: run impact for it`,
    ),
    ...in_components.map(
      ({ name, first_import, files }) =>
        `${name}: imported by ${count(files, "file")} whose calls codemap doesn't read, first in ${first_import}`,
    ),
    ...imports_to_no_file.map(
      ({ name, first_import, files }) =>
        `${name}: imported by ${count(files, "file")} from a path that leads to no file, first in ${first_import}`,
    ),
    ...(more > 0 ? [`and ${more} more`] : []),
  ].join("\n");
}
