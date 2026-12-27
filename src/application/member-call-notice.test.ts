import { afterAll, beforeAll, expect, it } from "bun:test";

import { askMcp } from "../test-helpers/ask-server";
import { createRenameProject } from "../test-helpers/rename-project";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

installCodemapTestTeardown();

let project: ReturnType<typeof createRenameProject>;

beforeAll(async () => {
  project = createRenameProject();
  await project.index({
    "package.json": "{}",
    "store.ts": `export class Store { add() {} static of() {} }
export function plain() {}`,
    "use.ts": `import { Store, plain } from "./store";
const moduleRef = new Store();
moduleRef.add();
moduleRef.add();
other.add();
Store.of();
plain();`,
  });
});

afterAll(() => project.remove());

const HINT =
  "No call has the callee_name `add`, because it includes the object: 3 calls such as `moduleRef.add`. Write callee_name GLOB '*.add', or use `impact` for the callers.";

const hintFor = async (sql: string) =>
  (await project.run(["query", "--json", sql])).err;

it("says why a query for the calls of a method is empty", async () => {
  expect(
    await hintFor("SELECT * FROM calls WHERE callee_name = 'add'"),
  ).toContain(HINT);
  const answer = await askMcp(project.root, "query", {
    sql: "SELECT c.line_start FROM calls c WHERE c.callee_name = 'add'",
  });
  expect(answer).toContain(`@codemap/warning\n${HINT}`);
  const { out } = await project.run([
    "query",
    "--json",
    "SELECT COUNT(*) AS n FROM calls WHERE callee_name GLOB '*.add'",
  ]);
  expect(JSON.parse(out)).toEqual([{ n: 3 }]);
});

it.each([
  "SELECT * FROM calls WHERE callee_name = 'plain'",
  "SELECT * FROM calls WHERE callee_name = 'moduleRef.add'",
  "SELECT * FROM calls WHERE callee_name = 'nowhere'",
  "SELECT * FROM calls WHERE callee_name != 'add'",
  "SELECT 'add' AS callee_name",
])("says nothing for %s", async (sql) => {
  expect(await hintFor(sql)).not.toContain("No call has the callee_name");
});
