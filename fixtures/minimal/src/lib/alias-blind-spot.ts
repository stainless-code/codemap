// A package that isn't installed — `imports.resolved_path` is null.
// Its path fits no file here, so it's no use of `orphanHelper` in `src/orphan.ts`.
import { orphanHelper } from "@codemap-fixture/unresolved-orphan";

void orphanHelper;
