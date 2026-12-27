import type { WalkedImpact, WalkedNode } from "./impact-engine";
import { count, namePaths } from "./name-paths";
import type { NotChecked, PossibleCalls } from "./possible-calls";
import type { ResolutionCoverage } from "./resolution-coverage";
import { isSubtype } from "./subtypes";

export const MAX_CLASSES_PER_BASE_MEMBER = 5;

const PLACES_NAMED = 3;

interface Place {
  file_path: string;
  line_start: number;
}

const placeOf = ({ file_path, line_start }: Place): string =>
  `${file_path}:${line_start}`;

export function missingCallersWarnings({
  total,
  direct,
  places,
}: PossibleCalls): string[] {
  const named = places
    .slice(0, Math.min(direct, PLACES_NAMED))
    .map((place) => `\`${place.callee_name}\` in ${placeOf(place)}`);
  const more = direct - named.length;
  const behind = total - direct;
  return [
    ...(direct === 0
      ? []
      : [
          `${count(direct, "more place")} may call it, codemap can't tell: ${named.join(", ")}${more > 0 ? ` and ${more} more` : ""}. Look at ${direct === 1 ? "it" : "them"}.`,
        ]),
    ...(behind === 0
      ? []
      : [
          `Further up, callers may be missing: ${count(behind, "place")} may call a function that leads here (\`possible_calls\`).`,
        ]),
  ];
}

export function uncheckedOfTarget(
  name: string,
  notChecked: NotChecked,
  createdBy: readonly { name?: string; file_path: string }[],
): string[] {
  const { passed_on, module_passed_on, same_name, creators, in_components } =
    notChecked;
  const isTarget = (entry: { name: string }): boolean => entry.name === name;
  const holders = (creators ?? []).filter((creator) =>
    createdBy.some(
      (row) => row.name === creator.name && row.file_path === creator.file_path,
    ),
  );
  const where = (use: { uses: number; first_use: string; only_tests?: true }) =>
    [
      use.uses === 1 ? `in ${use.first_use}` : `in ${use.uses} lines`,
      use.only_tests
        ? use.uses === 1
          ? ", a test file"
          : ", all in test files"
        : "",
      use.uses === 1 ? "" : `, first ${use.first_use}`,
    ].join("");
  return [
    ...(passed_on ?? [])
      .filter(isTarget)
      .map((use) => `\`${name}\` is used without a call ${where(use)}`),
    ...(module_passed_on ?? [])
      .filter(isTarget)
      .map(
        (use) => `the whole module of \`${name}\` is passed on ${where(use)}`,
      ),
    ...(same_name ?? [])
      .filter(isTarget)
      .map(
        ({ uses, more_uses }) =>
          `${more_uses ? "more than " : ""}${count(uses, "use")} of the name \`${name}\` ${uses === 1 ? "is" : "are"} on objects codemap doesn't know`,
      ),
    ...holders.map(
      (holder) =>
        `\`${holder.name}\` in ${placeOf(holder)} creates an object with it, whose calls codemap doesn't follow`,
    ),
    ...(in_components ?? [])
      .filter(isTarget)
      .map(
        ({ files, first_import }) =>
          `${count(files, "file")} whose calls codemap doesn't read ${files === 1 ? "imports" : "import"} it, first ${first_import}`,
      ),
  ];
}

export const uncheckedNote = (
  facts: readonly string[],
  mayMissOne: boolean,
): string =>
  `${mayMissOne ? "Not checked either:" : "No missing caller was found, but"} ${facts.join(", and ")} (\`not_checked\`).`;

export const SKIPPED_BASES_NOTE =
  "Callers that call an interface or a base class are left out (`skip_via_base`).";

export function unfollowedWarning(rows: readonly WalkedNode[]): string | null {
  const [first, ...others] = rows.filter(({ not_followed }) => not_followed);
  if (first === undefined) return null;
  const { name, file_path } = first;
  const more = others.length === 0 ? "" : `, and ${others.length} more like it`;
  return `The walk ends at \`${name}\` in ${file_path}${more}, see \`not_followed\`: more than ${MAX_CLASSES_PER_BASE_MEMBER} classes implement what it calls, so the call says little about this one. For the callers behind such a row, run impact for it.`;
}

export const changedFilesNote = (files: readonly string[]): string =>
  `The code of these calls is left out, because the file changed after the last index: ${namePaths(files)}.`;

export const unresolvedSubtypesNote = (
  name: string,
  [first, ...others]: readonly [
    Place & { name: string },
    ...(Place & { name: string })[],
  ],
): string =>
  `\`${first.name}\` in ${placeOf(first)}${others.length > 0 ? ` and ${others.length} more` : ""} ${others.length > 0 ? "extend or implement" : "extends or implements"} a \`${name}\` that codemap can't resolve.`;

export function unfollowedImportsNote(
  who: "caller" | "importer",
  {
    unresolved,
    not_indexed,
    top_unresolved,
    top_not_indexed,
  }: ResolutionCoverage,
): string {
  const imports = who === "caller" ? unresolved + not_indexed : unresolved;
  const example = top_unresolved[0] ?? top_not_indexed[0];
  return `${who === "caller" ? "A caller" : "An importer"} may be missing: ${count(imports, "import")} of the project ${imports === 1 ? "leads" : "lead"} to no file in the index${example === undefined ? "" : `, such as \`${example.specifier}\``}.`;
}

export const isDirectCaller = ({ depth, edge }: WalkedNode): boolean =>
  depth === 1 &&
  (edge === "called_by" ||
    edge === "called_by_name" ||
    edge === "called_via_base");

export const isDirectImporter = ({ depth, direction, kind }: WalkedNode) =>
  depth === 1 && direction === "up" && kind === "file";

export interface Reach {
  walk: WalkedImpact;
  rows: readonly WalkedNode[];
  tests: ReadonlySet<string>;
  isIndexed: boolean;
  selfCall: "itself" | "a namesake" | undefined;
  isSure: boolean;
}

export function describeReach(reach: Reach): string {
  const { walk, rows, isSure } = reach;
  const { target, direction, skipped_backends = [] } = walk;
  const { name, matched_in } = target;
  const [skipped] = skipped_backends;
  if (skipped !== undefined) return `Nothing to follow: ${skipped.reason}.`;
  const isFile = target.kind === "file";
  const sentences: string[] = [];
  if (matched_in.length > 1) {
    sentences.push(
      `${count(matched_in.length, "file")} define \`${name}\`, and this covers all of them: \`in\` picks one, such as ${matched_in[0]}.`,
    );
  }
  if (direction !== "down") {
    sentences.push(isFile ? describeImporters(reach) : describeCallers(reach));
    if (reach.selfCall !== undefined) {
      sentences.push(
        reach.selfCall === "itself"
          ? "It also calls itself."
          : "Functions with that name also call one another or themselves.",
      );
    }
    if (isSure) {
      const isFound = rows.some(isFile ? isDirectImporter : isDirectCaller);
      sentences.push(
        isFound
          ? "codemap knows of no missing one."
          : `codemap knows of no place that may ${isFile ? "import" : "call"} it.`,
      );
    }
    sentences.push(...describeSubtypes(rows), ...describeBehind(reach));
  }
  if (direction !== "up") {
    const next = rows.filter(
      (row) => row.direction === "down" && row.depth === 1,
    ).length;
    if (direction === "down") {
      sentences.push(
        `\`${name}\` ${isFile ? "imports" : "calls"} ${next === 0 ? "nothing in the index" : count(next, isFile ? "file" : "function")}.`,
      );
    } else if (next > 0) {
      sentences.push(
        `It ${isFile ? "imports" : "calls"} ${count(next, isFile ? "file" : "function")}.`,
      );
    }
  }
  return sentences.join(" ");
}

function describeCallers({ walk, rows, tests }: Reach): string {
  const { name } = walk.target;
  const {
    certain = [],
    base = [],
    sameName = [],
  } = Object.groupBy(rows.filter(isDirectCaller), ({ edge }) =>
    edge === "called_by"
      ? "certain"
      : edge === "called_via_base"
        ? "base"
        : "sameName",
  );
  const calls = certain.reduce(
    (sum, row) => sum + (row.calls?.lines.length ?? 1),
    0,
  );
  const isUnsure = base.length + sameName.length > 0;
  const caller = certain.length === 0 ? "caller" : "more caller";
  return [
    certain.length === 0
      ? `\`${name}\` has no ${isUnsure ? "certain " : ""}direct caller.`
      : `\`${name}\` has ${count(certain.length, "direct caller")}${calls === certain.length ? "" : ` (${count(calls, "call")})`} in ${inFiles(certain, tests)}.`,
    base.length === 0
      ? ""
      : `${count(base.length, caller)} ${base.length === 1 ? "calls" : "call"} an interface or a base class of it and may run another class (\`via_base\`).`,
    sameName.length === 0
      ? ""
      : `${count(sameName.length, caller)} ${sameName.length === 1 ? "calls" : "call"} something with that name that codemap can't resolve, so it may be something else (\`by_name\`).`,
  ]
    .filter(Boolean)
    .join(" ");
}

function describeImporters({ walk, rows, tests, isIndexed }: Reach): string {
  const { name } = walk.target;
  const importers = rows.filter(isDirectImporter);
  if (!isIndexed) return `\`${name}\` is not in the index.`;
  return importers.length === 0
    ? `No file imports \`${name}\`.`
    : `\`${name}\` has direct imports in ${inFiles(importers, tests)}.`;
}

function inFiles(
  rows: readonly WalkedNode[],
  tests: ReadonlySet<string>,
): string {
  const files = new Set(rows.map(({ file_path }) => file_path));
  const inTests = [...files].filter((file) => tests.has(file)).length;
  const all = count(files.size, "file");
  if (inTests === 0) return all;
  if (inTests < files.size) {
    return `${all}, ${inTests} of them ${inTests === 1 ? "a test file" : "test files"}`;
  }
  return files.size === 1 ? "1 test file" : `${files.size} files, all tests`;
}

function describeSubtypes(rows: readonly WalkedNode[]): string[] {
  const subtypes = rows.filter(isSubtype);
  if (subtypes.length === 0) return [];
  const direct = subtypes.filter(({ depth }) => depth === 1);
  const extending = direct.filter(({ edge }) => edge === "extended_by").length;
  const implementing = direct.length - extending;
  const parts = [
    extending > 0
      ? `${extending} ${extending === 1 ? "extends" : "extend"} it`
      : "",
    implementing > 0
      ? `${implementing} ${implementing === 1 ? "implements" : "implement"} it`
      : "",
    subtypes.length > direct.length
      ? `${subtypes.length - direct.length} more ${subtypes.length - direct.length === 1 ? "is" : "are"} below these`
      : "",
  ].filter(Boolean);
  return [`Classes and interfaces: ${parts.join(", ")}.`];
}

function describeBehind({ walk, rows }: Reach): string[] {
  const { summary, target, depth_limit } = walk;
  const behind = rows.filter(
    (row) => row.direction === "up" && row.depth > 1 && !isSubtype(row),
  );
  if (behind.length === 0) return [];
  const steps = Math.max(...behind.map(({ depth }) => depth));
  const isOpen = summary.terminated_by === "limit";
  const what = target.kind === "file" ? "file" : "caller";
  const end = isOpen
    ? ". The walk stopped there, because there are many"
    : steps === depth_limit
      ? ", where the walk stops"
      : "";
  return [
    `${isOpen ? "At least " : ""}${count(behind.length, `more ${what}`)} ${behind.length === 1 ? "is" : "are"} behind these, up to ${steps} steps away${end}.`,
  ];
}
