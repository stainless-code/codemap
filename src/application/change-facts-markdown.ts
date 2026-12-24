import type { ChangeFacts, DeclarationFacts, Measured } from "./change-facts";
import type { CallPlace } from "./impact-engine";

const LISTED = 3;

const NAMES_LISTED = 10;

export function renderChangeFacts(facts: ChangeFacts): string {
  const { base, declarations, list, left_out } = facts;
  const removed = facts.removed_without_use_outside;
  const total = list.length + left_out;
  const sections = [
    `## Changes since \`${base.ref}\` (${base.commit.slice(0, 8)})`,
    describeFiles(facts),
    describeExports(facts),
  ];
  if (total + removed.length > 0) {
    sections.push(
      `### Declarations\n\n${[
        counted(declarations.changed, "changed"),
        counted(declarations.added, "added"),
        counted(declarations.removed, "removed"),
        counted(declarations.moved, "moved"),
        counted(declarations.only_comments, "with other comments only"),
      ]
        .filter(Boolean)
        .join(
          ", ",
        )}. Order: files outside this change that use it, then difference in lines. A share says how many functions of this project (without tests) have a smaller value.`,
      list.map(describeDeclaration).join("\n"),
    );
  }
  if (removed.length > 0) {
    sections.push(
      `Removed, and no file outside this change used them: ${firstOf(
        removed.map(({ name }) => name),
        NAMES_LISTED,
      )}.`,
    );
  }
  if (left_out > 0) {
    sections.push(
      `Left out: ${left_out} of ${total} declarations. All of them: \`--limit -1\`.`,
    );
  }
  sections.push(describeUnknown(facts));
  return sections.filter(Boolean).join("\n\n");
}

const code = (text: string): string => `\`${text}\``;

const placeOf = ({ file_path, line_start }: CallPlace): string =>
  `${file_path}:${line_start}`;

const counted = (count: number, what: string): string =>
  count === 0 ? "" : `${count} ${what}`;

const plural = (count: number, one: string): string =>
  `${count} ${one}${count === 1 ? "" : "s"}`;

function firstOf(items: readonly string[], limit: number): string {
  const shown = items.slice(0, limit).map(code).join(", ");
  return items.length > limit ? `${shown} +${items.length - limit}` : shown;
}

function describeFiles({ files }: ChangeFacts): string {
  const { changed, compared, tests } = files;
  if (changed === 0) return "No file differs.";
  const unchanged = files.without_changed_declarations;
  const lines = [
    `${plural(changed, "file")}: ${compared} compared, ${tests} in tests, ${changed - compared - tests} not compared.`,
  ];
  if (unchanged.length > 0) {
    lines.push(
      `Changed only outside of declarations: ${firstOf(unchanged, LISTED)}.`,
    );
  }
  return lines.join("\n");
}

function describeExports(facts: ChangeFacts): string {
  const sameNames = Map.groupBy(facts.package_names, ({ added, removed }) =>
    [
      added.length > 0 ? `added ${firstOf(added, NAMES_LISTED)}` : "",
      removed.length > 0 ? `removed ${firstOf(removed, NAMES_LISTED)}` : "",
    ]
      .filter(Boolean)
      .join("; "),
  );
  const lines = [...sameNames].slice(0, NAMES_LISTED).map(
    ([names, entries]) =>
      `- Exports of ${firstOf(
        entries.map(({ entry }) => entry),
        LISTED,
      )}: ${names}`,
  );
  if (sameNames.size > NAMES_LISTED) {
    const rest = [...sameNames.values()].slice(NAMES_LISTED).flat();
    lines.push(
      `- Left out: ${plural(rest.length, "more package entry")} with other exports`,
    );
  }
  for (const removed of facts.removed_exports_in_use) {
    const { name, file_path, files_outside_change } = removed;
    lines.push(
      `- ${code(name)} is no longer exported by ${code(file_path)}, but still imported by ${firstOf(files_outside_change, LISTED)}`,
    );
  }
  for (const { kind, files, path } of facts.import_cycles) {
    lines.push(`- New import cycle (${kind}, ${files} files): ${code(path)}`);
  }
  return lines.join("\n");
}

function describeDeclaration(facts: DeclarationFacts): string {
  const { change, name, kind, file_path, line_start, moved_from } = facts;
  const { kind_before } = facts;
  const what = [
    change === "moved" ? "" : change,
    moved_from === null ? "" : `moved from ${code(moved_from)}`,
    kind_before === null || kind_before === kind ? "" : `was a ${kind_before}`,
    facts.signature_changed ? "other signature" : "",
    facts.export === "added" && change !== "added" ? "now exported" : "",
    facts.export === "removed" && change !== "removed"
      ? "no longer exported"
      : "",
  ];
  return `- **${code(name)}** ${kind} ${code(`${file_path}:${line_start}`)}: ${[
    what.filter(Boolean).join(", "),
    describeUses(facts),
    describeSize(facts),
    describeTests(facts),
    facts.package_entries.length > 0
      ? `exported by ${firstOf(facts.package_entries, LISTED)}`
      : "",
  ]
    .filter(Boolean)
    .join("; ")}`;
}

function describeUses(facts: DeclarationFacts): string {
  const { change, used_in, possible_calls } = facts;
  const { places, files_outside_change, through } = used_in;
  const parts = [
    places.length === 0
      ? "no use outside of tests found"
      : `${change === "removed" ? "was used" : "used"} in ${plural(places.length, "file")}, ${files_outside_change} outside this change: ${firstOf(places.map(placeOf), LISTED)}`,
  ];
  if (through.length > 0) {
    parts.push(`calls of ${firstOf(through, LISTED)} included`);
  }
  const { count, first } = possible_calls;
  if (count > 0) {
    const where =
      count === first.length ? `: ${firstOf(first.map(placeOf), LISTED)}` : "";
    parts.push(
      `${plural(count, "call")} of that name on an unknown class${where}`,
    );
  }
  return parts.join(", ");
}

function describeSize(facts: DeclarationFacts): string {
  const parts = [describeMeasured(facts.lines, "lines")];
  const { cognitive_complexity: complexity } = facts;
  if ((complexity.base ?? 0) > 0 || (complexity.now ?? 0) > 0) {
    parts.push(describeMeasured(complexity, "cognitive complexity"));
  }
  return parts.join(", ");
}

function describeMeasured(
  { base, now, position_pct }: Measured,
  what: string,
): string {
  const values = [...new Set([base, now])].filter((value) => value !== null);
  const share = position_pct === null ? "" : ` (${position_pct}%)`;
  return `${what} ${values.join(" → ")}${share}`;
}

function describeTests(facts: DeclarationFacts): string {
  const { change, used_in, nearest_test, coverage_pct } = facts;
  const { test_files } = used_in;
  const parts: string[] = [];
  if (test_files.length > 0) {
    const verb = change === "removed" ? "was used" : "used";
    parts.push(
      `${verb} in ${plural(test_files.length, "test file")}: ${firstOf(test_files, 1)}`,
    );
  } else if (nearest_test === null)
    parts.push("no test imports its file, also not through other files");
  else if (nearest_test !== undefined) {
    const { file_path, imports } = nearest_test;
    parts.push(
      `no use in tests found, nearest test ${plural(imports, "import")} away: ${code(file_path)}`,
    );
  }
  if (coverage_pct !== null) parts.push(`${coverage_pct}% covered`);
  return parts.join(", ");
}

function describeUnknown({ unknown }: ChangeFacts): string {
  const lines: string[] = [];
  if (unknown.without_code.length > 0) {
    const types = unknown.without_code.map(
      ({ extension, files }) => `${extension || "no extension"} ${files}`,
    );
    lines.push(
      `Changed files that aren't TypeScript or JavaScript: ${types.join(", ")}`,
    );
  }
  if (unknown.not_indexed.length > 0) {
    lines.push(`Not in the index: ${firstOf(unknown.not_indexed, LISTED)}`);
  }
  if (unknown.not_parsed.length > 0) {
    lines.push(`Not parsed: ${firstOf(unknown.not_parsed, LISTED)}`);
  }
  if (unknown.not_in_base_index.length > 0) {
    lines.push(
      `Not in the index of the base commit: ${firstOf(unknown.not_in_base_index, LISTED)}`,
    );
  }
  if (unknown.outside_project > 0) {
    lines.push(
      `${plural(unknown.outside_project, "changed file")} outside of this project folder`,
    );
  }
  if (unknown.unresolved_imports.length > 0) {
    const sources = unknown.unresolved_imports.map(({ source }) => source);
    lines.push(
      `Imports that lead to no file: ${firstOf([...new Set(sources)], LISTED)}`,
    );
  }
  if (!unknown.is_coverage_measured) lines.push("Coverage wasn't measured");
  return `### Unknown\n\n${lines.map((line) => `- ${line}`).join("\n")}`;
}
