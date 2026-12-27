import { beforeAll, describe, expect, it } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { createCodemap } from "../src/api.ts";
import {
  getQueryRecipeCatalogEntry,
  getQueryRecipeIdentity,
  getQueryRecipeParams,
} from "../src/application/query-recipes.ts";
import { isListLimit, noLimits } from "../src/application/recipe-params.ts";
import { pathColumnsOf } from "../src/application/row-groups.ts";
import { queryRowKey } from "../src/application/row-identity.ts";
import { closeDb, openDb } from "../src/db.ts";
import { diffRows } from "../src/diff-rows.ts";
import { isolatedMinimalFixture } from "../src/test-helpers/minimal-fixture.ts";
import { queryScenario } from "./query-golden/query-scenario.ts";
import { runGoldenSetup } from "./query-golden/run-setup.ts";

const COUNTS_THE_INDEX = "index-summary";

const NEW_COPY = "src/one-more-copy.ts";
const NEW_FUNCTION = "addedAtTop";
const ADDED_FUNCTION = `function ${NEW_FUNCTION}() {
  return [1].map((a) => [a].map((b) => b));
}
`;
const ADDED_LINES = ADDED_FUNCTION.split("\n").length - 1;

const { setup, scenarios } = JSON.parse(
  readFileSync(join(import.meta.dir, "../fixtures/golden/scenarios.json")),
);
const recipes = Map.groupBy(
  scenarios.filter(({ recipe }) => recipe !== undefined),
  ({ recipe }) => recipe,
);
const compared = [...recipes.keys()].filter(
  (id) =>
    id !== COUNTS_THE_INDEX &&
    getQueryRecipeCatalogEntry(id)?.source === "bundled",
);
const root = isolatedMinimalFixture();
const churn = { kind: "seed-file-churn", path: "file-churn-seed.json" };

async function readFindings() {
  const findings = new Map();
  for (const [recipe, asked] of recipes) {
    const limits = getQueryRecipeParams(recipe)?.filter(({ name }) =>
      isListLimit(name),
    );
    const answers = [];
    for (const scenario of asked) {
      const params = { ...scenario.params, ...noLimits(limits) };
      answers.push(await queryScenario({ ...scenario, params }, root));
    }
    findings.set(recipe, answers);
  }
  return findings;
}

function addFunctionAndParameter(path) {
  const file = join(root, path);
  const source = readFileSync(file, "utf8").replace(
    /(export (?:async )?function \w+\()(\)?)/g,
    (_, head, end) => `${head}added: number${end || ", "}`,
  );
  writeFileSync(file, ADDED_FUNCTION + source);
}

function moveCoverage() {
  const db = openDb();
  try {
    db.run("UPDATE coverage SET line_start = line_start + ?", [ADDED_LINES]);
  } finally {
    closeDb(db);
  }
}

function isNewCode(row) {
  const values = Object.values(row);
  return values.includes(NEW_COPY) || values.includes(NEW_FUNCTION);
}

describe("a finding in code that didn't change", () => {
  let before;
  let after;
  let paths;

  beforeAll(async () => {
    const codemap = await createCodemap({ root });
    await codemap.index({ mode: "full", quiet: true });
    runGoldenSetup([...setup, churn], root);
    before = await readFindings();
    paths = new Set(
      codemap.query("SELECT path FROM files").map(({ path }) => path),
    );

    const original = readFileSync(
      join(root, "src/bench/duplicate-body-a.ts"),
      "utf8",
    );
    for (const { path } of codemap.query(
      "SELECT path FROM files WHERE language IN ('ts', 'tsx') AND is_barrel = 0",
    )) {
      addFunctionAndParameter(path);
    }
    writeFileSync(join(root, NEW_COPY), original);
    await codemap.index({ mode: "full", quiet: true });
    runGoldenSetup([churn], root);
    moveCoverage();
    after = await readFindings();
  }, 60_000);

  it.each(compared)("%s keeps its keys", (recipe) => {
    const identity = getQueryRecipeIdentity(recipe);
    const keyForRow = (row) => queryRowKey(row, identity);
    expect(before.get(recipe).flat()).not.toBeEmpty();
    before.get(recipe).forEach((rows, i) => {
      const untouched = after.get(recipe)[i].filter((row) => !isNewCode(row));
      expect(diffRows(rows, untouched, keyForRow)).toEqual({
        added: [],
        removed: [],
      });
    });
  });

  it.each(compared)("%s follows a renamed file in its keys", (recipe) => {
    const identity = getQueryRecipeIdentity(recipe);
    const rows = before.get(recipe).flat();
    const withPath = rows.flatMap((row) =>
      Object.keys(JSON.parse(queryRowKey(row, identity))).filter((column) =>
        paths.has(row[column]),
      ),
    );
    const followed = pathColumnsOf(recipe);
    expect(withPath.filter((column) => !followed.includes(column))).toEqual([]);
  });
});
