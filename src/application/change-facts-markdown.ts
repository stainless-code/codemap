import { isAddedWithoutUseOutside, withMethods } from "./change-facts";
import type { ChangeFacts, DeclarationFacts, Measured } from "./change-facts";
import { isRemoved } from "./change-packages";
import type { ChangedPackage, PackageFileChange } from "./change-packages";
import type { CallPlace } from "./change-uses";
import { fitComment } from "./fit-comment";
import type { CommentParts, CommentRows } from "./fit-comment";
import { describeGrownCycle } from "./import-cycles";
import type { ImportCycle } from "./import-cycles";
import type { LostUse } from "./lost-uses";
import { code } from "./markdown-code";
import { importedName } from "./package-mentions";

export const CHANGES_COMMAND = "codemap changes --json";

const LISTED = 3;

const NAMES_LISTED = 10;

const CLASS_MEMBER_KINDS: ReadonlySet<string> = new Set([
  "getter",
  "method",
  "setter",
]);

export const renderChangeFacts = (facts: ChangeFacts): string =>
  fitComment(describeChanges(facts), CHANGES_COMMAND);

export function isWithoutFacts(facts: ChangeFacts): boolean {
  const { changed, added, removed, moved } = facts.declarations;
  const { not_parsed, not_in_base_index } = facts.unknown;
  return (
    changed + added + removed + moved === 0 &&
    [
      facts.changed_settings ?? [],
      facts.package_names,
      facts.removed_exports_in_use,
      facts.import_cycles,
      facts.grown_cycles,
      facts.declared_packages,
      facts.lost_last_use,
      not_parsed,
      not_in_base_index,
    ].every((list) => list.length === 0)
  );
}

export function describeChanges(facts: ChangeFacts): CommentParts {
  const { base, declarations, list, left_out } = facts;
  const removed = facts.removed_without_use_outside;
  const total = withMethods(list).length + left_out;
  const groups = Map.groupBy(list, (listed) =>
    isAddedWithoutUseOutside(listed, listed.used_in) ? "short" : "full",
  );
  const short = groups.get("short") ?? [];
  const sections: (string | CommentRows)[] = [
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
        counted(declarations.only_comments, "with changed comments only"),
      ]
        .filter(Boolean)
        .join(
          ", ",
        )}. Order: files outside this change that use it, then difference in lines. (%): functions outside of tests with a smaller value.`,
      listOf(
        (groups.get("full") ?? []).map(withMethodLines(describeDeclaration)),
      ),
    );
  }
  if (short.length > 0) {
    sections.push(
      "### Added, no use outside this change found except in tests, no package entry exports it",
      listOf(short.map(withMethodLines(describeAdded))),
    );
  }
  if (removed.length > 0) {
    sections.push(
      `Removed, and no file outside this change used or imported them, tests included: ${describeRemoved(removed)}.`,
    );
  }
  if (left_out > 0) {
    sections.push(
      `Left out: ${left_out} of ${total} declarations. The limit -1 lists all.`,
    );
  }
  sections.push(describeUnknown(facts));
  return [
    `## Changes since ${describeBase(base)}`,
    ...sections.filter(Boolean).flatMap((section) => ["", section]),
  ];
}

function describeRemoved(
  removed: ChangeFacts["removed_without_use_outside"],
): string {
  const shown = removed
    .slice(0, NAMES_LISTED)
    .map(({ name, methods = [] }) =>
      methods.length === 0
        ? code(name)
        : `${code(name)} (${plural(methods.length, "method")})`,
    )
    .join(", ");
  const rest = removed.length - NAMES_LISTED;
  return rest > 0 ? `${shown} +${rest}` : shown;
}

const listOf = (lines: string[]): CommentRows => ({
  lines,
  total: lines.length,
  command: CHANGES_COMMAND,
});

function describeBase({ ref, commit }: ChangeFacts["base"]): string {
  const short = commit.slice(0, 8);
  return commit === ref ? short : `${code(ref)} (${short})`;
}

export const describeCycle = ({ kind, files, path }: ImportCycle): string =>
  `import cycle (${kind}, ${files} files): ${code(path)}`;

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
  const settings = facts.changed_settings ?? [];
  const sameNames = Map.groupBy(facts.package_names, ({ added, removed }) =>
    [
      added.length > 0 ? `added ${firstOf(added, NAMES_LISTED)}` : "",
      removed.length > 0 ? `removed ${firstOf(removed, NAMES_LISTED)}` : "",
    ]
      .filter(Boolean)
      .join("; "),
  );
  const packages = [...sameNames].map(
    ([names, entries]) =>
      `Exports of ${firstOf(
        entries.map(({ entry }) => entry),
        LISTED,
      )}: ${names}`,
  );
  const stillImported = facts.removed_exports_in_use.map(
    ({ name, file_path, files_outside_change }) =>
      `${code(name)} is no longer exported by ${code(file_path)}, but still imported by ${firstOf(files_outside_change, LISTED)}`,
  );
  const cycles = facts.import_cycles.map(
    (cycle) => `New ${describeCycle(cycle)}`,
  );
  const grown = facts.grown_cycles.map((cycle) =>
    describeGrownCycle(cycle, code),
  );
  return [
    ...(settings.length === 0
      ? []
      : [`- Changed settings of Codemap: ${settings.map(code).join(", ")}`]),
    ...firstLines(packages, "other exports of packages"),
    ...firstLines(stillImported, "removed exports that are still imported"),
    ...firstLines(cycles, "new import cycles"),
    ...firstLines(grown, "old import cycles with more files"),
    ...firstLines(describePackages(facts), "added and removed packages"),
    ...describeLostUses(facts),
  ].join("\n");
}

function describePackages({ declared_packages }: ChangeFacts): string[] {
  const sameFacts = Map.groupBy(declared_packages, describePackage);
  return [...sameFacts].map(([what, packages]) => {
    const names = packages.map(({ name }) => name);
    return `Package${names.length === 1 ? "" : "s"} ${firstOf(names, NAMES_LISTED)} ${what}`;
  });
}

function describePackage(changed: ChangedPackage): string {
  const { package_files, other_package_files: others } = changed;
  const sameKinds = Map.groupBy(
    package_files,
    ({ kinds_before, kinds_now }) => `${kinds_before}>${kinds_now}`,
  );
  const steps = [...sameKinds.values()].map((files) =>
    describeStep(
      files[0]!,
      firstOf(
        files.map(({ file_path }) => file_path),
        1,
      ),
    ),
  );
  const elsewhere =
    others === 0
      ? ""
      : `, ${isRemoved(changed) ? "still" : "also"} in ${plural(others, "other")}`;
  return `${steps.join(", ")}${elsewhere}: ${describeImports(changed)}`;
}

const KIND_NOTES: ReadonlyMap<string, string> = new Map([
  ["dependencies", ""],
  ["devDependencies", " (dev)"],
  ["optionalDependencies", " (optional)"],
  ["peerDependencies", " (peer)"],
]);

function describeStep(
  { kinds_before, kinds_now }: PackageFileChange,
  where: string,
): string {
  const noteOf = (kinds: readonly string[]): string =>
    kinds.length === 1
      ? KIND_NOTES.get(kinds[0]!)!
      : ` (${kinds.map(code).join(", ")})`;
  if (kinds_before.length === 0) return `added to ${where}${noteOf(kinds_now)}`;
  if (kinds_now.length === 0)
    return `removed from ${where}${noteOf(kinds_before)}`;
  const gained = kinds_now.filter((kind) => !kinds_before.includes(kind));
  const lost = kinds_before.filter((kind) => !kinds_now.includes(kind));
  const listed = (kinds: readonly string[]): string =>
    kinds.map(code).join(" and ");
  if (lost.length === 0) return `added to ${listed(gained)} in ${where}`;
  if (gained.length === 0) return `removed from ${listed(lost)} in ${where}`;
  return `moved from ${listed(lost)} to ${listed(gained)} in ${where}`;
}

function describeImports(changed: ChangedPackage): string {
  const { name, import_files, undeclared_in, possible_uses } = changed;
  const module = importedName(name);
  const missing = undeclared_in.length;
  const named =
    import_files === 0 && changed.named_in !== null ? changed.named_in : [];
  const what = module === name ? "" : `${code(module)} `;
  const parts = [
    import_files === 0
      ? `no import found${changed.other_package_files > 0 ? " there" : ""}`
      : `${what}${isRemoved(changed) ? "still " : ""}imported by ${plural(import_files, "file")}`,
  ];
  if (missing > 0) {
    parts[0] += `${missing === import_files ? "" : `, ${missing}`} without a declaration: ${firstOf(undeclared_in, LISTED)}`;
  }
  if (named.length > 0) {
    parts.push(
      `named in ${firstOf(
        named.map(({ file_path, line_start }) =>
          line_start === null ? file_path : placeOf({ file_path, line_start }),
        ),
        1,
      )}`,
    );
  }
  if (possible_uses.length > 0) {
    parts.push(
      `may be imported in ${firstOf(possible_uses.map(placeOf), LISTED)}`,
    );
  }
  return parts.join(", ");
}

function describeLostUses({ lost_last_use }: ChangeFacts): string[] {
  const groups = Map.groupBy(lost_last_use, (lost) => {
    if (lost.possible_uses.length > 0) return "unclear";
    return lost.test_files.length > 0 ? "tests" : "all";
  });
  const describeGroup = (group: "all" | "tests" | "unclear", what: string) => {
    const rows = groups.get(group) ?? [];
    const rest = rows.length - NAMES_LISTED;
    return rows.length === 0
      ? ""
      : `- ${what}: ${rows.slice(0, NAMES_LISTED).map(describeLostUse).join(", ")}${rest > 0 ? ` +${rest}` : ""}`;
  };
  return [
    describeGroup("all", "Lost the last use"),
    describeGroup("tests", "Lost the last use outside of tests"),
    describeGroup("unclear", "Lost the last known use, but may be used in"),
  ].filter(Boolean);
}

function describeLostUse(lost: LostUse): string {
  const { name, file_path, line_start, used_before, possible_uses } = lost;
  const what =
    name === null || line_start === null
      ? `file ${code(file_path)}`
      : `${code(name)} ${code(placeOf({ file_path, line_start }))}`;
  const notes = [
    possible_uses.length > 0 ? firstOf(possible_uses.map(placeOf), 1) : "",
    used_before.files.length === 0 ? "only tests used it" : "",
    lost.package_entries.length > 0 ? "package export" : "",
    lost.is_framework_entry ? "framework entry" : "",
  ].filter(Boolean);
  return notes.length === 0 ? what : `${what} (${notes.join(", ")})`;
}

function firstLines(lines: readonly string[], what: string): string[] {
  const shown = lines.slice(0, NAMES_LISTED).map((line) => `- ${line}`);
  const rest = lines.length - shown.length;
  return rest === 0 ? shown : [...shown, `- Left out: ${rest} more, ${what}`];
}

function describeDeclaration(facts: DeclarationFacts): string {
  const { change, name, kind, moved_from, renamed_from } = facts;
  const { kind_before } = facts;
  const what = [
    change === "moved" ? "" : change,
    moved_from === null ? "" : `moved from ${code(moved_from)}`,
    renamed_from === null ? "" : `renamed from ${code(renamed_from)}`,
    kind_before === null || kind_before === kind ? "" : `was a ${kind_before}`,
    facts.signature_changed ? "other signature" : "",
    facts.export === "added" && change !== "added" ? "now exported" : "",
    facts.export === "removed" && change !== "removed"
      ? "no longer exported"
      : "",
  ];
  return `- **${code(name)}** ${kind} ${code(placeOf(facts))}: ${[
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

const withMethodLines =
  (describe: (facts: DeclarationFacts) => string) =>
  (facts: DeclarationFacts): string => {
    const { methods = [] } = facts;
    if (methods.length === 0) return describe(facts);
    const shown = methods.filter(hasComplexity).slice(0, LISTED);
    const rest = shown.length < methods.length ? ", the most complex" : "";
    return [
      `${describe(facts)}; ${plural(methods.length, "method")}${shown.length === 0 ? "" : `${rest}:`}`,
      ...shown.map((method) => `  - ${describePlaceAndSize(method)}`),
    ].join("\n");
  };

const describePlaceAndSize = (facts: DeclarationFacts): string =>
  `${code(facts.name)} ${facts.kind} ${code(placeOf(facts))}, ${describeSize(facts)}`;

function describeAdded(facts: DeclarationFacts): string {
  const tests = facts.used_in.test_files.length;
  return `- ${[
    describePlaceAndSize(facts),
    ...(tests > 0 ? [`used in ${plural(tests, "test file")}`] : []),
    ...describePossibleUses(facts),
  ].join(", ")}`;
}

function describeUses(facts: DeclarationFacts): string {
  const { change, used_in } = facts;
  const { places, files_outside_change, through } = used_in;
  const parts = [
    places.length === 0
      ? "no use outside of tests found"
      : `${change === "removed" ? "was used" : "used"} in ${describeFileCount(places.length, files_outside_change)}: ${firstOf(places.map(placeOf), LISTED)}`,
  ];
  if (through.length > 0) {
    parts.push(`calls of ${firstOf(through, LISTED)} included`);
  }
  return [...parts, ...describePossibleUses(facts)].join(", ");
}

function describeFileCount(all: number, outside: number): string {
  if (outside === 0) return plural(all, "changed file");
  return outside === all
    ? plural(all, "unchanged file")
    : `${all} files, ${outside} unchanged`;
}

function describePossibleUses({
  kind,
  possible_uses: { count, first },
}: DeclarationFacts): string[] {
  if (count === 0) return [];
  const where =
    count === first.length ? `: ${firstOf(first.map(placeOf), LISTED)}` : "";
  return [
    CLASS_MEMBER_KINDS.has(kind)
      ? `${plural(count, "call")} of that name on an unknown class${where}`
      : `unknown in ${plural(count, "file")} that take${count === 1 ? "s" : ""} the whole module${where}`,
  ];
}

const hasComplexity = ({
  cognitive_complexity: { base, now },
}: DeclarationFacts): boolean => (base ?? 0) > 0 || (now ?? 0) > 0;

function describeSize(facts: DeclarationFacts): string {
  const { name, lines, cognitive_complexity: complexity } = facts;
  const parts = [
    describeMeasured("lines", lines, `${lines.base}`, `${lines.now}`),
  ];
  if (hasComplexity(facts)) {
    const { base_function, now_function } = complexity;
    const inFunction = (value: number | null, local: string | null): string =>
      local === null || local === name
        ? `${value}`
        : `${value} in ${code(local)}`;
    parts.push(
      describeMeasured(
        "cognitive complexity",
        complexity,
        base_function === now_function
          ? `${complexity.base}`
          : inFunction(complexity.base, base_function),
        inFunction(complexity.now, now_function),
      ),
    );
  }
  return parts.join(", ");
}

function describeMeasured(
  what: string,
  { base, now, position_pct }: Measured,
  baseText: string,
  nowText: string,
): string {
  const share = position_pct === null ? "" : ` (${position_pct}%)`;
  if (base === null || base === now) return `${what} ${nowText}${share}`;
  if (now === null) return `${what} ${baseText}`;
  return `${what} ${baseText} → ${nowText}${share}`;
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
    parts.push("no test reaches its file through imports");
  else if (nearest_test !== undefined) {
    const { file_path, imports, in_change } = nearest_test;
    parts.push(
      `no use in tests found, ${in_change ? "changed test" : "nearest"} ${plural(imports, "import")} away: ${code(file_path)}`,
    );
  }
  if (coverage_pct !== null) parts.push(`${coverage_pct}% covered`);
  return parts.join(", ");
}

function describeUnknown({
  list,
  lost_last_use,
  unknown,
}: ChangeFacts): string {
  const lines: string[] = [];
  if (unknown.settings !== null) lines.push(code(unknown.settings));
  if (unknown.without_code.length > 0) {
    const types = unknown.without_code.map(
      ({ extension, files }) =>
        `${extension === "" ? "no extension" : code(extension)} ${files}`,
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
  if (
    [...list, ...lost_last_use].some(
      ({ package_entries }) => package_entries.length > 0,
    )
  ) {
    lines.push("Uses of package exports outside this repository");
  }
  if (!unknown.is_coverage_measured) lines.push("Coverage wasn't measured");
  return lines.length === 0
    ? ""
    : `### Unknown\n\n${lines.map((line) => `- ${line}`).join("\n")}`;
}
