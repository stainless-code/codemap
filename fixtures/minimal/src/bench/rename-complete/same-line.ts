// Two occurrences of `sameLineTarget` on one line. Each `rename-preview` row
// carries its own column, so `apply` rewrites both right-to-left instead of
// aborting with `duplicate edit on same line`.
import { sameLineTarget } from "./lib";

const nestedCall = sameLineTarget(sameLineTarget(1));

void nestedCall;
