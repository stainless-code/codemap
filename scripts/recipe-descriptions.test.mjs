import { describe, expect, it } from "bun:test";
import { join } from "node:path";

import { loadAllRecipes } from "../src/application/recipes-loader.ts";

const DESCRIPTION_BUDGET = 160;
const normalize = (text) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

function descriptionProblems(id, description) {
  const problems = [];
  if (!description?.trim()) problems.push("empty description");
  else {
    if (description.length > DESCRIPTION_BUDGET)
      problems.push("exceeds 160 characters");
    if (` ${normalize(description)} `.includes(` ${normalize(id)} `))
      problems.push("echoes recipe id");
  }
  return problems;
}

describe("bundled recipe context pointers", () => {
  const { recipes } = loadAllRecipes({
    bundledDir: join(import.meta.dir, "../templates/recipes"),
    projectDir: undefined,
  });

  it("loads a nonempty bundled catalog", () => {
    expect(recipes.length).toBeGreaterThan(0);
  });

  for (const { id, description } of recipes) {
    it(`${id} has a concise description beyond its id`, () => {
      expect(descriptionProblems(id, description)).toEqual([]);
    });
  }

  it("rejects missing, blank, id-echo, and over-budget descriptions", () => {
    for (const description of [
      undefined,
      " ",
      "call-path",
      "Call path.",
      "Use call-path for tracing.",
      "x".repeat(161),
    ]) {
      expect(
        descriptionProblems("call-path", description).length,
      ).toBeGreaterThan(0);
    }
    expect(descriptionProblems("call-path", "x".repeat(160))).toEqual([]);
  });
});
