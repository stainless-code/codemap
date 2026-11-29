import { describe, expect, it } from "bun:test";

import {
  getQueryRecipeActions,
  getQueryRecipeActionsRendered,
  getQueryRecipeSql,
  listQueryRecipeCatalog,
} from "../application/query-recipes";
import { parseQueryRest } from "./cmd-query";

describe("parseQueryRest", () => {
  it("errors when only query", () => {
    const r = parseQueryRest(["query"]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("missing SQL");
  });

  it("returns help for query --help", () => {
    expect(parseQueryRest(["query", "--help"]).kind).toBe("help");
    expect(parseQueryRest(["query", "-h"]).kind).toBe("help");
  });

  it("parses SQL after query", () => {
    const r = parseQueryRest(["query", "SELECT", "1"]);
    expect(r).toEqual({
      badgeStyle: "markdown",
      kind: "run",
      sql: "SELECT 1",
      json: false,
      format: "text",
      ci: false,
      summary: false,
      changedSince: undefined,
      recipeId: undefined,
      groupBy: undefined,
      saveBaseline: undefined,
      baseline: undefined,
    });
  });

  it("parses --json and SQL", () => {
    const r = parseQueryRest(["query", "--json", "SELECT", "1"]);
    expect(r).toEqual({
      badgeStyle: "markdown",
      kind: "run",
      sql: "SELECT 1",
      json: true,
      format: "json",
      ci: false,
      summary: false,
      changedSince: undefined,
      recipeId: undefined,
      groupBy: undefined,
      saveBaseline: undefined,
      baseline: undefined,
    });
  });

  it("parses --summary and SQL", () => {
    const r = parseQueryRest(["query", "--summary", "SELECT", "1"]);
    expect(r).toEqual({
      badgeStyle: "markdown",
      kind: "run",
      sql: "SELECT 1",
      json: false,
      format: "text",
      ci: false,
      summary: true,
      changedSince: undefined,
      recipeId: undefined,
      groupBy: undefined,
      saveBaseline: undefined,
      baseline: undefined,
    });
  });

  it("parses --json --summary and SQL", () => {
    const r = parseQueryRest(["query", "--json", "--summary", "SELECT", "1"]);
    expect(r).toEqual({
      badgeStyle: "markdown",
      kind: "run",
      sql: "SELECT 1",
      json: true,
      format: "json",
      ci: false,
      summary: true,
      changedSince: undefined,
      recipeId: undefined,
      groupBy: undefined,
      saveBaseline: undefined,
      baseline: undefined,
    });
  });

  it("parses --summary --recipe fan-out", () => {
    const r = parseQueryRest(["query", "--summary", "-r", "fan-out"]);
    const sql = getQueryRecipeSql("fan-out");
    expect(sql).toBeDefined();
    expect(r).toEqual({
      badgeStyle: "markdown",
      kind: "run",
      sql: sql!,
      json: false,
      format: "text",
      ci: false,
      summary: true,
      changedSince: undefined,
      recipeId: "fan-out",
      groupBy: undefined,
      saveBaseline: undefined,
      baseline: undefined,
    });
  });

  it("parses --changed-since <ref> with SQL", () => {
    const r = parseQueryRest([
      "query",
      "--changed-since",
      "origin/main",
      "SELECT 1",
    ]);
    expect(r).toEqual({
      badgeStyle: "markdown",
      kind: "run",
      sql: "SELECT 1",
      json: false,
      format: "text",
      ci: false,
      summary: false,
      changedSince: "origin/main",
      recipeId: undefined,
      groupBy: undefined,
      saveBaseline: undefined,
      baseline: undefined,
    });
  });

  it("parses --json --changed-since HEAD~3 -r fan-out", () => {
    const r = parseQueryRest([
      "query",
      "--json",
      "--changed-since",
      "HEAD~3",
      "-r",
      "fan-out",
    ]);
    const sql = getQueryRecipeSql("fan-out");
    expect(sql).toBeDefined();
    expect(r).toEqual({
      badgeStyle: "markdown",
      kind: "run",
      sql: sql!,
      json: true,
      format: "json",
      ci: false,
      summary: false,
      changedSince: "HEAD~3",
      recipeId: "fan-out",
      groupBy: undefined,
      saveBaseline: undefined,
      baseline: undefined,
    });
  });

  it("parses --group-by directory with SQL", () => {
    const r = parseQueryRest([
      "query",
      "--json",
      "--group-by",
      "directory",
      "SELECT * FROM symbols",
    ]);
    expect(r).toEqual({
      badgeStyle: "markdown",
      kind: "run",
      sql: "SELECT * FROM symbols",
      json: true,
      format: "json",
      ci: false,
      summary: false,
      changedSince: undefined,
      recipeId: undefined,
      groupBy: "directory",
      saveBaseline: undefined,
      baseline: undefined,
    });
  });

  it("parses --group-by owner --recipe fan-in", () => {
    const r = parseQueryRest(["query", "--group-by", "owner", "-r", "fan-in"]);
    const sql = getQueryRecipeSql("fan-in");
    expect(sql).toBeDefined();
    expect(r).toEqual({
      badgeStyle: "markdown",
      kind: "run",
      sql: sql!,
      json: false,
      format: "text",
      ci: false,
      summary: false,
      changedSince: undefined,
      recipeId: "fan-in",
      groupBy: "owner",
      saveBaseline: undefined,
      baseline: undefined,
    });
  });

  it("parses --ci as alias for --format sarif + ci flag", () => {
    const r = parseQueryRest(["query", "--ci", "-r", "deprecated-symbols"]);
    if (r.kind !== "run") throw new Error("expected run");
    expect(r.format).toBe("sarif");
    expect(r.ci).toBe(true);
  });

  it("rejects --ci + --json (mutually exclusive aliases)", () => {
    const r = parseQueryRest([
      "query",
      "--ci",
      "--json",
      "-r",
      "deprecated-symbols",
    ]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("--ci");
  });

  it("rejects --ci + --format json (contradicting alias)", () => {
    const r = parseQueryRest([
      "query",
      "--ci",
      "--format",
      "json",
      "-r",
      "deprecated-symbols",
    ]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("--ci");
  });

  it("accepts --ci + --format sarif (redundant but consistent)", () => {
    const r = parseQueryRest([
      "query",
      "--ci",
      "--format",
      "sarif",
      "-r",
      "deprecated-symbols",
    ]);
    if (r.kind !== "run") throw new Error("expected run");
    expect(r.format).toBe("sarif");
    expect(r.ci).toBe(true);
  });

  it("errors when --group-by has no mode", () => {
    const r = parseQueryRest(["query", "--group-by"]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("--group-by");
  });

  it("errors on unknown --group-by mode", () => {
    const r = parseQueryRest(["query", "--group-by", "branch", "SELECT 1"]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("unknown --group-by");
  });

  // ---------- baseline flags ----------

  it("parses bare --save-baseline + --recipe (default name = recipe id)", () => {
    const r = parseQueryRest(["query", "--save-baseline", "-r", "fan-out"]);
    if (r.kind !== "run") throw new Error("expected run");
    expect(r.recipeId).toBe("fan-out");
    expect(r.saveBaseline).toBe(true);
    expect(r.baseline).toBeUndefined();
  });

  it("parses --save-baseline=<name> with ad-hoc SQL", () => {
    const r = parseQueryRest([
      "query",
      "--save-baseline=pre-refactor",
      "SELECT 1",
    ]);
    if (r.kind !== "run") throw new Error("expected run");
    expect(r.saveBaseline).toBe("pre-refactor");
  });

  it("errors when bare --save-baseline meets ad-hoc SQL with no following name", () => {
    const r = parseQueryRest(["query", "--save-baseline"]);
    expect(r.kind).toBe("error");
  });

  it("errors when --save-baseline= has empty name", () => {
    const r = parseQueryRest(["query", "--save-baseline=", "SELECT 1"]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("non-empty name");
  });

  it("errors when --save-baseline has empty two-token name", () => {
    const r = parseQueryRest(["query", "--save-baseline", "", "-r", "fan-out"]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("non-empty name");
  });

  it("errors when --baseline has empty two-token name", () => {
    const r = parseQueryRest(["query", "--baseline", "", "-r", "fan-out"]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("non-empty name");
  });

  it("errors when --params= has empty value", () => {
    const r = parseQueryRest(["query", "-r", "fan-out", "--params="]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("--params");
  });

  it("parses --baseline=<name> with ad-hoc SQL", () => {
    const r = parseQueryRest(["query", "--baseline=pre-refactor", "SELECT 1"]);
    if (r.kind !== "run") throw new Error("expected run");
    expect(r.baseline).toBe("pre-refactor");
  });

  it("parses bare --baseline + --recipe", () => {
    const r = parseQueryRest(["query", "--baseline", "-r", "fan-out"]);
    if (r.kind !== "run") throw new Error("expected run");
    expect(r.baseline).toBe(true);
    expect(r.recipeId).toBe("fan-out");
  });

  it("errors when --save-baseline and --baseline are combined", () => {
    const r = parseQueryRest([
      "query",
      "--save-baseline",
      "--baseline",
      "-r",
      "fan-out",
    ]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("mutually exclusive");
  });

  it("parses --baselines as a list operation", () => {
    expect(parseQueryRest(["query", "--baselines"])).toEqual({
      kind: "listBaselines",
      json: false,
    });
    expect(parseQueryRest(["query", "--json", "--baselines"])).toEqual({
      kind: "listBaselines",
      json: true,
    });
  });

  it("rejects --baselines combined with SQL or other flags", () => {
    expect(parseQueryRest(["query", "--baselines", "SELECT 1"]).kind).toBe(
      "error",
    );
    expect(parseQueryRest(["query", "--baselines", "-r", "fan-out"]).kind).toBe(
      "error",
    );
  });

  it("parses --drop-baseline <name>", () => {
    expect(
      parseQueryRest(["query", "--drop-baseline", "pre-refactor"]),
    ).toEqual({
      kind: "dropBaseline",
      name: "pre-refactor",
      json: false,
    });
  });

  it("errors when --drop-baseline has no name", () => {
    const r = parseQueryRest(["query", "--drop-baseline"]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("--drop-baseline");
  });

  it("errors when --group-by is combined with --save-baseline or --baseline", () => {
    const r1 = parseQueryRest([
      "query",
      "--group-by",
      "directory",
      "--save-baseline",
      "-r",
      "fan-out",
    ]);
    expect(r1.kind).toBe("error");
    if (r1.kind === "error") expect(r1.message).toContain("--group-by");

    const r2 = parseQueryRest([
      "query",
      "--group-by",
      "directory",
      "--baseline",
      "-r",
      "fan-out",
    ]);
    expect(r2.kind).toBe("error");
    if (r2.kind === "error") expect(r2.message).toContain("--group-by");
  });

  it("errors when --baselines is combined with no-op flags", () => {
    expect(parseQueryRest(["query", "--summary", "--baselines"]).kind).toBe(
      "error",
    );
    expect(
      parseQueryRest(["query", "--changed-since", "main", "--baselines"]).kind,
    ).toBe("error");
    expect(
      parseQueryRest(["query", "--group-by", "directory", "--baselines"]).kind,
    ).toBe("error");
  });

  it("errors when --drop-baseline is combined with no-op flags", () => {
    expect(
      parseQueryRest(["query", "--summary", "--drop-baseline", "x"]).kind,
    ).toBe("error");
    expect(
      parseQueryRest([
        "query",
        "--group-by",
        "directory",
        "--drop-baseline",
        "x",
      ]).kind,
    ).toBe("error");
  });
});

describe("parseQueryRest (continued — these were mis-nested in a prior PR)", () => {
  it("errors when --changed-since has no ref", () => {
    const r = parseQueryRest(["query", "--changed-since"]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("--changed-since");
  });

  it("errors when --changed-since ref looks like another flag", () => {
    const r = parseQueryRest([
      "query",
      "--changed-since",
      "--json",
      "SELECT 1",
    ]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("--changed-since");
  });

  it("errors when --json has no SQL", () => {
    const r = parseQueryRest(["query", "--json"]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") {
      expect(r.message).toContain("missing SQL or recipe");
    }
  });

  it("returns help for query --json --help", () => {
    expect(parseQueryRest(["query", "--json", "--help"]).kind).toBe("help");
  });

  it("parses --recipe fan-out-sample-json", () => {
    const r = parseQueryRest(["query", "--recipe", "fan-out-sample-json"]);
    const sql = getQueryRecipeSql("fan-out-sample-json");
    expect(sql).toBeDefined();
    expect(r).toEqual({
      badgeStyle: "markdown",
      kind: "run",
      sql: sql!,
      json: false,
      format: "text",
      ci: false,
      summary: false,
      changedSince: undefined,
      recipeId: "fan-out-sample-json",
      groupBy: undefined,
      saveBaseline: undefined,
      baseline: undefined,
    });
  });

  it("parses --recipe fan-out", () => {
    const r = parseQueryRest(["query", "--recipe", "fan-out"]);
    const sql = getQueryRecipeSql("fan-out");
    expect(sql).toBeDefined();
    expect(r).toEqual({
      badgeStyle: "markdown",
      kind: "run",
      sql: sql!,
      json: false,
      format: "text",
      ci: false,
      summary: false,
      changedSince: undefined,
      recipeId: "fan-out",
      groupBy: undefined,
      saveBaseline: undefined,
      baseline: undefined,
    });
  });

  it("parses comma-separated --params for a recipe", () => {
    const r = parseQueryRest([
      "query",
      "--recipe",
      "find-symbol-by-kind",
      "--params",
      "kind=function,name_pattern=%Query%",
    ]);
    if (r.kind !== "run") throw new Error("expected run");
    expect(r.recipeId).toBe("find-symbol-by-kind");
    expect(r.recipeParams).toEqual({
      kind: "function",
      name_pattern: "%Query%",
    });
  });

  it("parses repeated --params with last-write semantics", () => {
    const r = parseQueryRest([
      "query",
      "--recipe",
      "find-symbol-by-kind",
      "--params",
      "kind=const",
      "--params",
      "kind=function",
      "--params=name_pattern=a=b",
    ]);
    if (r.kind !== "run") throw new Error("expected run");
    expect(r.recipeParams).toEqual({
      kind: "function",
      name_pattern: "a=b",
    });
  });

  it("rejects --params without --recipe", () => {
    const r = parseQueryRest([
      "query",
      "--params",
      "kind=function",
      "SELECT",
      "1",
    ]);
    expect(r.kind).toBe("error");
    if (r.kind === "error")
      expect(r.message).toContain("only be used with --recipe");
  });

  it("parses --json --recipe fan-out-sample", () => {
    const r = parseQueryRest(["query", "--json", "--recipe", "fan-out-sample"]);
    const sql = getQueryRecipeSql("fan-out-sample");
    expect(sql).toBeDefined();
    expect(r).toEqual({
      badgeStyle: "markdown",
      kind: "run",
      sql: sql!,
      json: true,
      format: "json",
      ci: false,
      summary: false,
      changedSince: undefined,
      recipeId: "fan-out-sample",
      groupBy: undefined,
      saveBaseline: undefined,
      baseline: undefined,
    });
  });

  it("parses --recipe fan-out --json", () => {
    const r = parseQueryRest(["query", "--recipe", "fan-out", "--json"]);
    const sql = getQueryRecipeSql("fan-out");
    expect(sql).toBeDefined();
    expect(r).toEqual({
      badgeStyle: "markdown",
      kind: "run",
      sql: sql!,
      json: true,
      format: "json",
      ci: false,
      summary: false,
      changedSince: undefined,
      recipeId: "fan-out",
      groupBy: undefined,
      saveBaseline: undefined,
      baseline: undefined,
    });
  });

  it("accepts -r as a short alias for --recipe", () => {
    const r = parseQueryRest(["query", "--json", "-r", "fan-out"]);
    const sql = getQueryRecipeSql("fan-out");
    expect(sql).toBeDefined();
    expect(r).toEqual({
      badgeStyle: "markdown",
      kind: "run",
      sql: sql!,
      json: true,
      format: "json",
      ci: false,
      summary: false,
      changedSince: undefined,
      recipeId: "fan-out",
      groupBy: undefined,
      saveBaseline: undefined,
      baseline: undefined,
    });
  });

  it("errors when -r has no id", () => {
    const r = parseQueryRest(["query", "-r"]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("-r");
  });

  it("errors on unknown recipe", () => {
    const r = parseQueryRest(["query", "--recipe", "nope"]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") {
      expect(r.message).toContain("unknown recipe");
      expect(r.message).toContain("codemap recipes <term>");
    }
  });

  it("errors when --recipe has no id", () => {
    const r = parseQueryRest(["query", "--recipe"]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("--recipe");
  });

  it("errors when extra tokens after recipe", () => {
    const r = parseQueryRest(["query", "--recipe", "fan-out", "SELECT", "1"]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("does not take");
  });

  it("parses --recipes-json", () => {
    expect(parseQueryRest(["query", "--recipes-json"])).toEqual({
      kind: "recipesCatalog",
    });
  });

  it("parses --json --recipes-json", () => {
    expect(parseQueryRest(["query", "--json", "--recipes-json"])).toEqual({
      kind: "recipesCatalog",
    });
  });

  it("errors when --recipes-json has extra args", () => {
    const r = parseQueryRest(["query", "--recipes-json", "SELECT", "1"]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("--recipes-json");
  });

  it("errors when --recipes-json combines with --recipe", () => {
    const r = parseQueryRest([
      "query",
      "--recipes-json",
      "--recipe",
      "fan-out",
    ]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("--recipe");
  });

  it("parses --print-sql fan-out", () => {
    expect(parseQueryRest(["query", "--print-sql", "fan-out"])).toEqual({
      kind: "printRecipeSql",
      id: "fan-out",
    });
  });

  it("errors when --print-sql has unknown id", () => {
    const r = parseQueryRest(["query", "--print-sql", "nope"]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("unknown recipe");
  });

  it("errors when --print-sql has no id", () => {
    const r = parseQueryRest(["query", "--print-sql"]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("--print-sql");
  });
});

describe("parseQueryRest — --format flag", () => {
  it("defaults to text when neither --json nor --format is passed", () => {
    const r = parseQueryRest(["query", "SELECT 1"]);
    if (r.kind !== "run") throw new Error("expected run");
    expect(r.format).toBe("text");
    expect(r.json).toBe(false);
  });

  it("--json implies format=json", () => {
    const r = parseQueryRest(["query", "--json", "SELECT 1"]);
    if (r.kind !== "run") throw new Error("expected run");
    expect(r.format).toBe("json");
  });

  it("accepts --format text|json|sarif|annotations|codeclimate|badge", () => {
    for (const fmt of [
      "text",
      "json",
      "sarif",
      "annotations",
      "codeclimate",
      "badge",
    ] as const) {
      const r = parseQueryRest(["query", "--format", fmt, "SELECT 1"]);
      if (r.kind !== "run") throw new Error(`expected run for ${fmt}`);
      expect(r.format).toBe(fmt);
    }
  });

  it("accepts --format=<value> equals form", () => {
    const r = parseQueryRest(["query", "--format=sarif", "SELECT 1"]);
    if (r.kind !== "run") throw new Error("expected run");
    expect(r.format).toBe("sarif");
  });

  it("--format overrides --json (precedence per plan § D9)", () => {
    const r = parseQueryRest([
      "query",
      "--json",
      "--format",
      "sarif",
      "SELECT 1",
    ]);
    if (r.kind !== "run") throw new Error("expected run");
    expect(r.format).toBe("sarif");
    expect(r.json).toBe(true); // unchanged — flag still set, just overridden
  });

  it("--format text wins over --json (resolved format honored at render time)", () => {
    const r = parseQueryRest([
      "query",
      "--json",
      "--format",
      "text",
      "SELECT 1",
    ]);
    if (r.kind !== "run") throw new Error("expected run");
    expect(r.format).toBe("text");
    // Renderer reads `format`, not `json` (post-PR #43 fix per CodeRabbit).
  });

  it("--format json wins over no flag (renderer uses JSON path)", () => {
    const r = parseQueryRest(["query", "--format", "json", "SELECT 1"]);
    if (r.kind !== "run") throw new Error("expected run");
    expect(r.format).toBe("json");
    expect(r.json).toBe(false);
  });

  it("rejects --format with no value", () => {
    const r = parseQueryRest(["query", "--format"]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("--format");
  });

  it("rejects unknown --format value", () => {
    const r = parseQueryRest(["query", "--format", "xml", "SELECT 1"]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") {
      expect(r.message).toContain("xml");
      expect(r.message).toContain("sarif");
    }
  });

  it("rejects --format=", () => {
    const r = parseQueryRest(["query", "--format=", "SELECT 1"]);
    expect(r.kind).toBe("error");
  });

  // Combo-guard regression suite — locks the parse-time rejection of
  // `--format sarif|annotations` with flags that change the output shape
  // (different shapes — sarif/annotations only support flat row lists).
  // Mirrors the formatToolIncompatibility check on the MCP side.
  describe("combo guards (--format sarif|annotations + summary/group-by/baseline)", () => {
    it("rejects --format sarif + --summary on ad-hoc SQL", () => {
      const r = parseQueryRest([
        "query",
        "--format",
        "sarif",
        "--summary",
        "SELECT 1",
      ]);
      expect(r.kind).toBe("error");
      if (r.kind === "error") {
        expect(r.message).toContain("sarif");
        expect(r.message).toContain("--summary");
      }
    });

    it("rejects --format annotations + --group-by on a recipe", () => {
      const r = parseQueryRest([
        "query",
        "--format",
        "annotations",
        "--group-by",
        "directory",
        "-r",
        "fan-in",
      ]);
      expect(r.kind).toBe("error");
      if (r.kind === "error") {
        expect(r.message).toContain("annotations");
        expect(r.message).toContain("--group-by");
      }
    });

    it("rejects --format sarif + --baseline=<name> on ad-hoc SQL", () => {
      const r = parseQueryRest([
        "query",
        "--format",
        "sarif",
        "--baseline=base",
        "SELECT 1",
      ]);
      expect(r.kind).toBe("error");
      if (r.kind === "error") {
        expect(r.message).toContain("sarif");
        expect(r.message).toContain("--baseline");
      }
    });

    it("rejects --format annotations + --save-baseline=<name> on ad-hoc SQL", () => {
      const r = parseQueryRest([
        "query",
        "--format",
        "annotations",
        "--save-baseline=base",
        "SELECT 1",
      ]);
      expect(r.kind).toBe("error");
      if (r.kind === "error") {
        expect(r.message).toContain("annotations");
        expect(r.message).toContain("--save-baseline");
      }
    });

    it("rejects --format sarif + --baseline on a recipe (default-name form)", () => {
      const r = parseQueryRest([
        "query",
        "--format",
        "sarif",
        "--baseline",
        "-r",
        "deprecated-symbols",
      ]);
      expect(r.kind).toBe("error");
      if (r.kind === "error") expect(r.message).toContain("sarif");
    });

    it("--format text composes freely with --summary (text/json don't trigger the guard)", () => {
      const r = parseQueryRest([
        "query",
        "--format",
        "text",
        "--summary",
        "SELECT 1",
      ]);
      expect(r.kind).toBe("run");
    });

    it("--format json composes freely with --group-by", () => {
      const r = parseQueryRest([
        "query",
        "--format",
        "json",
        "--group-by",
        "directory",
        "SELECT file_path FROM symbols",
      ]);
      expect(r.kind).toBe("run");
    });

    it("rejects --format badge + --summary", () => {
      const r = parseQueryRest([
        "query",
        "--format",
        "badge",
        "--summary",
        "-r",
        "boundary-violations",
      ]);
      expect(r.kind).toBe("error");
      if (r.kind === "error") {
        expect(r.message).toContain("badge");
        expect(r.message).toContain("--summary");
      }
    });

    it("rejects --format badge + --group-by", () => {
      const r = parseQueryRest([
        "query",
        "--format",
        "badge",
        "--group-by",
        "directory",
        "-r",
        "fan-in",
      ]);
      expect(r.kind).toBe("error");
      if (r.kind === "error") {
        expect(r.message).toContain("badge");
        expect(r.message).toContain("--group-by");
      }
    });

    it("rejects --format codeclimate + --summary", () => {
      const r = parseQueryRest([
        "query",
        "--format",
        "codeclimate",
        "--summary",
        "-r",
        "boundary-violations",
      ]);
      expect(r.kind).toBe("error");
      if (r.kind === "error") {
        expect(r.message).toContain("codeclimate");
        expect(r.message).toContain("--summary");
      }
    });

    it("rejects --format codeclimate + --group-by", () => {
      const r = parseQueryRest([
        "query",
        "--format",
        "codeclimate",
        "--group-by",
        "directory",
        "-r",
        "fan-in",
      ]);
      expect(r.kind).toBe("error");
      if (r.kind === "error") {
        expect(r.message).toContain("codeclimate");
        expect(r.message).toContain("--group-by");
      }
    });

    it("rejects --format codeclimate + --baseline=<name>", () => {
      const r = parseQueryRest([
        "query",
        "--format",
        "codeclimate",
        "--baseline=base",
        "SELECT 1",
      ]);
      expect(r.kind).toBe("error");
      if (r.kind === "error") {
        expect(r.message).toContain("codeclimate");
        expect(r.message).toContain("--baseline");
      }
    });

    it("rejects --format badge + --baseline on a recipe", () => {
      const r = parseQueryRest([
        "query",
        "--format",
        "badge",
        "--baseline",
        "-r",
        "boundary-violations",
      ]);
      expect(r.kind).toBe("error");
      if (r.kind === "error") expect(r.message).toContain("badge");
    });
  });

  it("parses --badge-style json with --format badge", () => {
    const r = parseQueryRest([
      "query",
      "--format",
      "badge",
      "--badge-style",
      "json",
      "-r",
      "boundary-violations",
    ]);
    if (r.kind !== "run") throw new Error("expected run");
    expect(r.format).toBe("badge");
    expect(r.badgeStyle).toBe("json");
  });

  it("rejects unknown --badge-style", () => {
    const r = parseQueryRest([
      "query",
      "--format",
      "badge",
      "--badge-style",
      "xml",
      "-r",
      "boundary-violations",
    ]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("xml");
  });

  it("accepts --badge-style=json equals form", () => {
    const r = parseQueryRest([
      "query",
      "--format=badge",
      "--badge-style=json",
      "-r",
      "boundary-violations",
    ]);
    if (r.kind !== "run") throw new Error("expected run");
    expect(r.badgeStyle).toBe("json");
  });

  it("rejects --badge-style without --format badge", () => {
    const r = parseQueryRest([
      "query",
      "--badge-style",
      "json",
      "-r",
      "boundary-violations",
    ]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") {
      expect(r.message).toContain("--badge-style");
    }
  });
});

describe("listQueryRecipeCatalog", () => {
  it("matches QUERY_RECIPES ids and sql", () => {
    const cat = listQueryRecipeCatalog();
    expect(cat.length).toBeGreaterThan(0);
    for (const row of cat) {
      expect(getQueryRecipeSql(row.id)).toBe(row.sql);
      expect(row.description.length).toBeGreaterThan(0);
      expect(["symbol", "file", "global"]).toContain(row.anchor);
    }
  });

  it("includes actions templates on recipes that define them", () => {
    const cat = listQueryRecipeCatalog();
    const fanOut = cat.find((r) => r.id === "fan-out");
    expect(fanOut?.actions).toBeDefined();
    expect(fanOut?.actions?.[0]).toMatchObject({ type: "review-coupling" });

    const deprecated = cat.find((r) => r.id === "deprecated-symbols");
    expect(deprecated?.actions?.[0]).toMatchObject({ type: "flag-caller" });
  });

  it("omits actions when the recipe doesn't define them", () => {
    const cat = listQueryRecipeCatalog();
    const indexSummary = cat.find((r) => r.id === "index-summary");
    expect(indexSummary).toBeDefined();
    expect(indexSummary?.actions).toBeUndefined();
  });
});

describe("getQueryRecipeActions", () => {
  it("returns the action template for a recipe with actions", () => {
    const actions = getQueryRecipeActions("barrel-files");
    expect(actions).toBeDefined();
    expect(actions?.[0]?.type).toBe("split-barrel");
    expect(actions?.[0]?.description).toMatch(/barrel/i);
  });

  it("returns undefined for recipes without actions", () => {
    expect(getQueryRecipeActions("index-summary")).toBeUndefined();
  });

  it("returns undefined for unknown recipes", () => {
    expect(getQueryRecipeActions("nope-not-real")).toBeUndefined();
  });
});

describe("getQueryRecipeActionsRendered — audit→apply pairs (C.6)", () => {
  it("deprecated-symbols exposes copy-paste apply hints without angle-bracket drift", () => {
    const actions = getQueryRecipeActions("deprecated-symbols");
    const migrate = actions?.find((a) => a.type === "apply-migrate-deprecated");
    expect(migrate?.command).toBe(
      "codemap apply migrate-deprecated --params symbol=SYMBOL,replacement=REPLACEMENT --dry-run",
    );
    expect(
      actions?.find((a) => a.type === "apply-deprecated-usages")?.command,
    ).toBe(
      "codemap apply deprecated-usages --params symbol=SYMBOL,replacement_message=MESSAGE --dry-run",
    );
    expect(
      actions?.find((a) => a.type === "apply-add-jsdoc-deprecated")?.command,
    ).toBe(
      "codemap apply add-jsdoc-deprecated --params name=SYMBOL,replacement=REPLACEMENT --dry-run --force",
    );
  });

  it("find-symbol-definitions renders rename-preview command from name param", () => {
    const actions = getQueryRecipeActionsRendered("find-symbol-definitions", {
      name: "Bar",
    });
    expect(
      actions?.find((a) => a.type === "apply-rename-preview")?.command,
    ).toBe("codemap apply rename-preview --params old=Bar,new=NEW --dry-run");
  });

  it("find-symbol-references renders rename-preview command from name param", () => {
    const actions = getQueryRecipeActionsRendered("find-symbol-references", {
      name: "Foo",
      file_path: "src/a.ts",
    });
    const apply = actions?.find((a) => a.type === "apply-rename-preview");
    expect(apply?.command).toBe(
      "codemap apply rename-preview --params old=Foo,new=NEW,define_in=src/a.ts --dry-run",
    );
  });

  it("find-jsx-usages renders {{component_name}} and jsx-prop sentinels", () => {
    const actions = getQueryRecipeActionsRendered("find-jsx-usages", {
      component_name: "ProductCard",
    });
    expect(
      actions?.find((a) => a.type === "apply-rename-preview")?.command,
    ).toBe(
      "codemap apply rename-preview --params old=ProductCard,new=NEW --dry-run",
    );
    expect(
      actions?.find((a) => a.type === "apply-migrate-jsx-prop")?.command,
    ).toBe(
      "codemap apply migrate-jsx-prop --params old_name=OLD_ATTR,new_name=NEW_ATTR,component_name=ProductCard --dry-run --force",
    );
  });

  it("find-import-sites uses sentinel module path placeholders", () => {
    const actions = getQueryRecipeActionsRendered("find-import-sites", {
      imported_name: "usePermissions",
    });
    expect(
      actions?.find((a) => a.type === "apply-migrate-import-source")?.command,
    ).toBe(
      "codemap apply migrate-import-source --params old_source=OLD_SOURCE,new_source=NEW_SOURCE --dry-run",
    );
  });

  it("migrate-jsx-prop action includes scoped optional params when bound", () => {
    const actions = getQueryRecipeActionsRendered("migrate-jsx-prop", {
      old_name: "data-id",
      new_name: "data-testid",
      component_name: "ProductCard",
      in_file: "src/ui",
    });
    expect(actions?.[0]?.command).toBe(
      "codemap apply migrate-jsx-prop --params old_name=data-id,new_name=data-testid,component_name=ProductCard,in_file=src/ui --dry-run --force",
    );
  });

  it("stale-imports action renders in_file and include_type_only default", () => {
    const actions = getQueryRecipeActionsRendered("stale-imports", {
      in_file: "src/widget",
    });
    expect(actions?.[0]?.command).toBe(
      "codemap apply stale-imports --params in_file=src/widget,include_type_only=0 --dry-run --force",
    );
  });

  it("markers-by-kind uses FROM_KIND/TO_KIND sentinels", () => {
    const actions = getQueryRecipeActions("markers-by-kind");
    expect(
      actions?.find((a) => a.type === "apply-replace-marker-kind")?.command,
    ).toBe(
      "codemap apply replace-marker-kind --params from_kind=FROM_KIND,to_kind=TO_KIND --dry-run",
    );
  });
});

describe("parseQueryRest --print-plan", () => {
  it("parses --recipe + --params + --print-plan", () => {
    const r = parseQueryRest([
      "query",
      "-r",
      "find-symbol-definitions",
      "--params",
      "name=foo",
      "--print-plan",
    ]);
    expect(r).toEqual({
      kind: "printPlan",
      recipeId: "find-symbol-definitions",
      recipeParams: { name: "foo" },
      json: false,
    });
  });

  it("carries --json into the plan kind", () => {
    const r = parseQueryRest([
      "query",
      "--json",
      "--params",
      "name=foo",
      "-r",
      "find-symbol-definitions",
      "--print-plan",
    ]);
    expect(r.kind).toBe("printPlan");
    if (r.kind === "printPlan") expect(r.json).toBe(true);
  });

  it("rejects a missing recipe id", () => {
    const r = parseQueryRest(["query", "--print-plan"]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") {
      expect(r.message).toContain("--print-plan requires --recipe");
    }
  });

  it("rejects unknown recipes with the catalog hint", () => {
    const r = parseQueryRest(["query", "-r", "fan-ot", "--print-plan"]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("Did you mean");
  });

  it("rejects SQL, --print-sql, and output-shaping flags", () => {
    const cases: string[][] = [
      ["query", "-r", "duplicates", "--print-plan", "SELECT 1"],
      ["query", "-r", "duplicates", "--print-plan", "--print-sql", "fan-out"],
      ["query", "-r", "duplicates", "--print-plan", "--summary"],
      ["query", "-r", "duplicates", "--print-plan", "--max-depth", "2"],
      ["query", "-r", "duplicates", "--print-plan", "--no-auto-index"],
      ["query", "-r", "duplicates", "--print-plan", "--badge-style", "json"],
    ];
    for (const rest of cases) {
      expect(parseQueryRest(rest).kind).toBe("error");
    }
  });
});
