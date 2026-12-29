import type { ImpactTarget, WalkedNode } from "./impact-engine";
import { count, namePaths } from "./name-paths";
import type { NotChecked, PossibleCalls } from "./possible-calls";
import type { ResolutionCoverage } from "./resolution-coverage";

export const MAX_CLASSES_PER_BASE_MEMBER = 5;

const PLACES_NAMED = 3;

interface Place {
  file_path: string;
  line_start: number;
}

export const placeOf = ({ file_path, line_start }: Place): string =>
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
  const {
    module_passed_on,
    same_name,
    creators,
    own_versions = [],
    more_own_versions = 0,
    in_components,
    imports_to_no_file,
  } = notChecked;
  const [version] = own_versions;
  const isTarget = (entry: { name: string }): boolean => entry.name === name;
  const holders = (creators ?? []).filter((creator) =>
    createdBy.some(
      (row) => row.name === creator.name && row.file_path === creator.file_path,
    ),
  );
  return [
    ...(module_passed_on ?? []).filter(isTarget).map(({ uses, ...use }) => {
      const first = use.places[0]!.split(",")[0];
      const where = [
        uses === 1 ? `in ${first}` : `in ${uses} lines`,
        ...(use.only_tests
          ? [uses === 1 ? "a test file" : "all in test files"]
          : []),
        ...(uses === 1 ? [] : [`first ${first}`]),
      ];
      return `the whole module or object with \`${name}\` is passed on ${where.join(", ")}`;
    }),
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
    ...(version === undefined
      ? []
      : own_versions.length === 1
        ? [
            `${count(version.calls, "call")} of its version \`${version.name}\` in ${placeOf(version)} ${version.calls === 1 ? "isn't" : "aren't"} listed, first ${version.first_call}`,
          ]
        : [
            `the calls of its versions in ${own_versions.length + more_own_versions} classes aren't listed, such as \`${version.name}\` in ${placeOf(version)}`,
          ]),
    ...(in_components ?? [])
      .filter(isTarget)
      .map(
        ({ files, first_import }) =>
          `${count(files, "file")} whose calls codemap doesn't read ${files === 1 ? "imports" : "import"} it, first ${first_import}`,
      ),
    ...(imports_to_no_file ?? [])
      .filter(isTarget)
      .map(
        ({ files, first_import }) =>
          `${count(files, "file")} ${files === 1 ? "imports" : "import"} its name from a path that leads to no file, first ${first_import}`,
      ),
  ];
}

export const uncheckedNote = (
  facts: readonly string[],
  mayMissOne: boolean,
): string =>
  `${mayMissOne ? "Not checked either:" : "No missing caller was found, but"} ${facts.join(", and ")} (\`not_checked\`).`;

export function usesOfOthersNote(
  name: string,
  {
    uses,
    linesOfOtherClasses,
  }: { uses: readonly unknown[]; linesOfOtherClasses: number },
): string {
  const isOne = linesOfOtherClasses === 1;
  const lines = count(
    linesOfOtherClasses,
    uses.length === 0 ? "line" : "more line",
  );
  return `${lines} ${isOne ? "uses" : "use"} the name \`${name}\` for another class and ${isOne ? "is" : "are"} left out.`;
}

export const privateNamesakesNote = (
  name: string,
  files: readonly string[],
): string =>
  `The private \`#${name}\` in ${namePaths(files)} is another property and not covered.`;

export function privatePropertyNote({
  name,
  matched_in: [file, ...others],
}: Pick<ImpactTarget, "name" | "matched_in">): string {
  const place =
    file === undefined || others.length > 0 ? "" : ` --in "${file}"`;
  return `To find them: \`codemap search "#${name}"${place}\`.`;
}

export const objectKeysNote = (name: string): string =>
  `Lines that build an object with \`${name}: …\` are not listed. To find them: \`codemap search -w "${name}:"\`.`;

export const SKIPPED_BASES_NOTE =
  "Callers that call an interface or a base class are left out (`skip_via_base`).";

export function unfollowedWarning(rows: readonly WalkedNode[]): string | null {
  const [first, ...others] = rows.filter(({ not_followed }) => not_followed);
  if (first === undefined) return null;
  const { name, file_path } = first;
  const more = others.length === 0 ? "" : `, and ${others.length} more like it`;
  return `The walk ends at \`${name}\` in ${file_path}${more}, see \`not_followed\`: more than ${MAX_CLASSES_PER_BASE_MEMBER} classes implement what it calls, so the call says little about this one. For the callers behind such a row, run impact for it.`;
}

export function leftOutCodeNotes(
  files: ReadonlyMap<string, "changed" | "gone">,
): string[] {
  const named = (why: "changed" | "gone"): string[] =>
    [...files].flatMap(([file, reason]) => (reason === why ? [file] : []));
  return [
    [named("changed"), "changed after the last index"] as const,
    [named("gone"), "is gone or can't be read"] as const,
  ].flatMap(([paths, why]) =>
    paths.length === 0
      ? []
      : [
          `The code of some rows is left out, because the file ${why}: ${namePaths(paths)}.`,
        ],
  );
}

export const outdatedIndexNote = (warning: string): string =>
  `The index may be outdated, so something can be missing here. ${warning}`;

export const unresolvedSubtypesNote = (
  name: string,
  [first, ...others]: readonly [
    Place & { name: string },
    ...(Place & { name: string })[],
  ],
): string =>
  `\`${first.name}\` in ${placeOf(first)}${others.length > 0 ? ` and ${others.length} more` : ""} ${others.length > 0 ? "extend or implement" : "extends or implements"} a \`${name}\` that codemap can't resolve.`;

export const importedByItselfNote = (name: string): string =>
  `Nuxt or \`unplugin-auto-import\` can make \`${name}\` known without an import, and codemap doesn't see such uses.`;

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
