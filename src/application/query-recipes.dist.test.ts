import { describe, expect, it } from "bun:test";
import { existsSync, readdirSync } from "node:fs";

import {
  listQueryRecipeCatalog,
  resolveBundledRecipesDir,
} from "./query-recipes";

describe("resolveBundledRecipesDir — published artifact path resolution", () => {
  it("returns an existing directory", () => {
    const dir = resolveBundledRecipesDir();
    expect(existsSync(dir)).toBe(true);
  });

  it("contains at least one bundled .sql recipe", () => {
    const dir = resolveBundledRecipesDir();
    const sqls = readdirSync(dir).filter((f) => f.endsWith(".sql"));
    expect(sqls.length).toBeGreaterThan(0);
  });

  it("contains at least one bundled .md sibling", () => {
    const dir = resolveBundledRecipesDir();
    const mds = readdirSync(dir).filter((f) => f.endsWith(".md"));
    expect(mds.length).toBeGreaterThan(0);
  });

  it("populates `listQueryRecipeCatalog()` with the bundled set", () => {
    const catalog = listQueryRecipeCatalog();
    expect(catalog.length).toBeGreaterThan(0);
    expect(catalog.some((r) => r.source === "bundled")).toBe(true);
  });

  it("assigns every bundled recipe a catalog category", () => {
    const categories = [
      "Apply / migrate",
      "CI / dead code / boundaries",
      "Coverage & churn risk",
      "Graphs & types",
      "Index / ops",
      "Smells & quality",
      "Symbol & reference lookup",
    ];
    for (const recipe of listQueryRecipeCatalog()) {
      if (recipe.source === "bundled") {
        expect(categories).toContain(recipe.category);
      }
    }
  });
});
