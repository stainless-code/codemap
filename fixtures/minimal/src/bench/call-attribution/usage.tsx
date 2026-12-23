import * as Fixture from "./exports";
import {
  UsedAsJsx,
  passedByValue,
  unusedCallFixture,
  usedAtModuleScope,
  usedInTestCallback,
  usedViaAlias as aliased,
} from "./exports";

describe("call attribution", () => {
  it("uses an exported function", function () {
    usedInTestCallback();
  });
});
usedAtModuleScope();
function useImports() {
  Fixture.usedViaNamespace();
  aliased();
}
[1].map(passedByValue);
const element = <UsedAsJsx />;
// Nothing declares this name, so the call stays unresolved.
registerFixturePlugin();
