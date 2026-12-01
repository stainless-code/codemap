// Namespace import of the star barrel: `Lib.renameMe()` resolves through
// `re_export_chains`, not through the defining module. `Hom.renameMe()` is the
// homonym in another module — scoped renames must skip it.
import * as Lib from "./barrel";
import * as Hom from "./homonym";

const renameValue = Lib.renameMe(["a", "b"]);
const homonymValue = Hom.renameMe();

void renameValue;
void homonymValue;
