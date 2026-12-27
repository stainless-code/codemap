import type { PossibleCalls } from "./possible-calls";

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
