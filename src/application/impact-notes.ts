import type { ImpactNode } from "./impact-engine";
import type { PossibleCalls } from "./possible-calls";

export const MAX_CLASSES_PER_BASE_MEMBER = 5;

export function missingCallersWarning({
  places,
  more_places = [],
  places_left_out = 0,
}: PossibleCalls): string {
  const { callee_name, file_path, line_start } = places[0]!;
  const others = places.length - 1 + more_places.length + places_left_out;
  const more = others === 0 ? "" : `, and ${others} more like it`;
  return `Callers may be missing from this list. codemap can't tell what \`${callee_name}\` calls in ${file_path}:${line_start}${more}. Read these places in \`possible_calls\`. Where one calls a function of the list, run impact for the function around it too.`;
}

export const NOT_CHECKED_NOTE =
  "No missing call was found, but codemap couldn't check everything: see `not_checked`.";

export const SKIPPED_BASES_NOTE =
  "Callers that call an interface or a base class are left out (`skip_via_base`).";

export function byNameNote(rows: readonly ImpactNode[]): string | undefined {
  const marked = rows.filter(({ by_name }) => by_name);
  const [first, ...others] = marked.filter(
    ({ edge }) => edge === "called_by_name",
  );
  if (first === undefined) return undefined;
  const { name, file_path } = first;
  const more = others.length === 0 ? " is" : ` and ${others.length} more are`;
  const behind = marked.length - others.length - 1;
  const them = others.length === 0 ? "it" : "them";
  const rest =
    behind === 0
      ? ""
      : ` ${behind === 1 ? "1 caller" : `${behind} callers`} behind ${them} ${behind === 1 ? "has" : "have"} the mark too.`;
  return `\`${name}\` in ${file_path}${more} found by a name only and may call something else (\`by_name\`).${rest}`;
}

export function unfollowedWarning(rows: readonly ImpactNode[]): string | null {
  const [first, ...others] = rows.filter(({ not_followed }) => not_followed);
  if (first === undefined) return null;
  const { name, file_path } = first;
  const more = others.length === 0 ? "" : `, and ${others.length} more like it`;
  return `The walk ends at \`${name}\` in ${file_path}${more}, see \`not_followed\`: more than ${MAX_CLASSES_PER_BASE_MEMBER} classes implement what it calls, so the call says little about this one. For the callers behind such a row, run impact for it.`;
}
