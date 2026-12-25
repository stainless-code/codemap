import { beforeAll, describe, expect, it } from "bun:test";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { createCodemap } from "../src/api.ts";
import { queryRows } from "../src/application/index-engine.ts";
import { isolatedMinimalFixture } from "../src/test-helpers/minimal-fixture.ts";
import { resolveGoldenQuery } from "./query-golden/resolve-golden-query.ts";
import { runGoldenSetup } from "./query-golden/run-setup.ts";

const { setup, scenarios } = JSON.parse(
  readFileSync(join(import.meta.dir, "../fixtures/golden/scenarios.json")),
);
const recipes = scenarios.filter(({ recipe }) => recipe !== undefined);
const root = isolatedMinimalFixture();
const twinForTiesInEveryRanking = join(root, "twin");
cpSync(join(root, "src"), twinForTiesInEveryRanking, { recursive: true });

async function writeRowsInReverseOrder(codemap) {
  const files = codemap
    .query(
      `SELECT path FROM files WHERE path GLOB 'src/*' OR path GLOB 'twin/*'
       ORDER BY path DESC`,
    )
    .map(({ path }) => path);
  for (const file of files) {
    const source = readFileSync(join(root, file));
    writeFileSync(join(root, file), "");
    await codemap.index({ mode: "files", files: [file], quiet: true });
    writeFileSync(join(root, file), source);
    await codemap.index({ mode: "files", files: [file], quiet: true });
  }
}

describe("a recipe on unchanged code", () => {
  const rebuilt = new Map();
  const updated = new Map();

  beforeAll(async () => {
    const codemap = await createCodemap({ root });
    const readAnswers = (answers) => {
      runGoldenSetup(
        [...setup, { kind: "seed-file-churn", path: "file-churn-seed.json" }],
        root,
      );
      for (const scenario of recipes) {
        const { sql, bindValues } = resolveGoldenQuery(scenario);
        answers.set(
          scenario.id,
          queryRows(sql, bindValues, { recipeId: scenario.recipe, root }),
        );
      }
    };
    await codemap.index({ mode: "full", quiet: true });
    readAnswers(rebuilt);

    await writeRowsInReverseOrder(codemap);
    readAnswers(updated);
  }, 120_000);

  it.each(recipes.map(({ id }) => [id]))(
    "%s answers the same after updates as after a rebuild",
    (id) => {
      expect(updated.get(id)).toEqual(rebuilt.get(id));
    },
  );
});
