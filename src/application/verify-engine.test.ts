import { describe, expect, it } from "bun:test";

import { SCHEMA_VERSION } from "../db";
import { buildDecisionSurface } from "./decision-surface";
import type { DecisionSurfaceDocument } from "./decision-surface";
import {
  buildVerifyReport,
  citationExitCode,
  classifyCitations,
  collectCitations,
  collectInlineCitations,
  parseCitationIds,
  parseCitationTokens,
  resolveSurfaceBinds,
  validateSurfaceForVerify,
} from "./verify-engine";

const ROW = {
  file_path: "src/entry.ts",
  name: "entry",
  kind: "function",
  line_start: 1,
};

function makeSurface(
  opts: {
    rows?: Record<string, unknown>[];
    params?: Record<string, string>;
    param_order?: string[] | undefined;
    recipeId?: string | null;
    identity?: string[] | undefined;
    fileHash?: string;
  } = {},
): DecisionSurfaceDocument {
  return buildDecisionSurface({
    recipeId: opts.recipeId === undefined ? "entry" : opts.recipeId,
    sql: "SELECT file_path, name, kind, line_start FROM symbols",
    identity: opts.identity,
    params: opts.params ?? {},
    param_order: opts.param_order ?? [],
    rows: opts.rows ?? [ROW],
    fileHashes: new Map([["src/entry.ts", opts.fileHash ?? "hash-a"]]),
    index: {
      commit: "c1",
      last_indexed_commit: "c1",
      schema_version: SCHEMA_VERSION,
      fingerprint: "fp",
    },
  });
}

function evidenceOf(
  surface: DecisionSurfaceDocument,
): Map<string, readonly string[]> {
  const grouped = new Map<string, string[]>();
  for (const row of surface.rows) {
    const hashes = grouped.get(row.signal_id) ?? [];
    hashes.push(row.evidence_hash);
    grouped.set(row.signal_id, hashes);
  }
  for (const hashes of grouped.values()) hashes.sort();
  return grouped;
}

describe("parseCitationIds", () => {
  it("finds signal ids in prose, bare and wrapped", () => {
    const id = `sig_${"a".repeat(32)}`;
    const other = `sig_${"0123456789abcdef".repeat(2)}`;
    const text = `Dead export [codemap:${id}] — see \`${other}\`.\nAgain: ${id}.`;
    expect(parseCitationIds(text)).toEqual([id, other]);
  });

  it("ignores ids that are not exactly 32 lowercase hex chars", () => {
    const text = [
      `sig_${"A".repeat(32)}`, // uppercase
      `sig_${"a".repeat(31)}`, // short
      `sig_${"a".repeat(33)}`, // long
      "sig_", // prefix only
    ].join("\n");
    expect(parseCitationIds(text)).toEqual([]);
  });
});

describe("parseCitationTokens", () => {
  it("finds valid ids and reports broken id-like tokens as malformed", () => {
    const valid = `sig_${"a".repeat(32)}`;
    const broken = [
      `sig_${"0".repeat(16)}`,
      `sig_${"a".repeat(31)}`,
      `sig_${"a".repeat(33)}`,
      `sig_${"A".repeat(32)}`,
      "sig_0123456789abcdef0123456789abcdeg",
      "sig_deadbeef",
      `sig_${"0".repeat(80)}`,
      `sig_${"a".repeat(31)}g`,
      "sig_0123456789abcde_0123456789abcdef",
      "SIG_0123456789ABCDEF0123456789ABCDEF",
      "sig_0123456789abcdef0123456789abcdefreference",
    ];
    const text = `See ${valid} also ${broken.join(" and ")}.`;
    expect(parseCitationTokens(text)).toEqual([
      { signal_id: valid, malformed: false },
      ...broken.map((signal_id) => ({ signal_id, malformed: true })),
    ]);
  });

  it("ignores ordinary words that only look a little like ids", () => {
    const text = [
      "sig_made_up",
      "sig_handler",
      "sig_ign",
      "my_sig_00000000",
      "sig_",
      "sig_value",
      "sig_algorithm",
      "sig_verification",
      "sig_verify256",
      "sig_secp256k1",
      "sig_ed25519",
      "sig_verifyCryptographicSignature256",
      "sig_decode_base64_and_feed_cache_data",
      "SIG_BLOCK",
    ].join("\n");
    expect(parseCitationTokens(text)).toEqual([]);
    expect(parseCitationIds(text)).toEqual([]);
  });

  it("reads an id in Markdown italics, where an underscore follows it", () => {
    const valid = `sig_${"a".repeat(32)}`;
    expect(parseCitationTokens(`_see ${valid}_`)).toEqual([
      { signal_id: valid, malformed: false },
    ]);
    expect(parseCitationTokens(`_see sig_${"a".repeat(31)}_`)).toEqual([
      { signal_id: `sig_${"a".repeat(31)}`, malformed: true },
    ]);
  });

  it("reads ids wrapped directly in Markdown underscores", () => {
    const valid = `sig_${"a".repeat(32)}`;
    const cut = `sig_${"a".repeat(31)}`;
    expect(parseCitationTokens(`_${valid}_ and __${cut}__`)).toEqual([
      { signal_id: valid, malformed: false },
      { signal_id: cut, malformed: true },
    ]);
  });

  it("keeps an underscore that is literal in inline code", () => {
    const literal = `sig_${"a".repeat(32)}_`;
    expect(parseCitationTokens(`\`${literal}\``)).toEqual([
      { signal_id: literal, malformed: true },
    ]);
  });

  it("reports a shorter id with one wrong character", () => {
    expect(parseCitationTokens("sig_0123456789abcdef012345g")).toEqual([
      { signal_id: "sig_0123456789abcdef012345g", malformed: true },
    ]);
  });

  it("stays fast on long underscore runs", () => {
    const start = performance.now();
    parseCitationTokens(`sig_${"_".repeat(200_000)}x`);
    parseCitationTokens(`${"_".repeat(200_000)}sig_x`);
    parseCitationTokens("sig_".repeat(200_000));
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it("dedupes a broken token cited twice", () => {
    const broken = `sig_${"0".repeat(16)}`;
    expect(parseCitationTokens(`${broken} and ${broken}.`)).toEqual([
      { signal_id: broken, malformed: true },
    ]);
  });
});

describe("collectInlineCitations", () => {
  it("returns a broken id in text as a citation, not the no-tokens error", () => {
    const broken = `sig_${"0".repeat(16)}`;
    expect(collectInlineCitations({ text: `Broken: ${broken}.` })).toEqual({
      ok: true,
      cited: [{ signal_id: broken, malformed: true, sources: ["text"] }],
    });
  });

  it("keeps the no-tokens error for text with no id-like token", () => {
    const collected = collectInlineCitations({
      text: "sig_made_up and sig_handler",
    });
    expect(collected.ok).toBe(false);
    if (!collected.ok)
      expect(collected.error).toContain("no citation tokens found");
  });
});

describe("collectCitations", () => {
  it("keeps first-cited order and merges sources per id", () => {
    const cited = collectCitations([
      { signal_id: "sig_a", source: "--cite" },
      { signal_id: "sig_b", source: "review.md" },
      { signal_id: "sig_a", source: "review.md" },
      { signal_id: "sig_a", source: "--cite" },
    ]);
    expect(cited).toEqual([
      { signal_id: "sig_a", sources: ["--cite", "review.md"] },
      { signal_id: "sig_b", sources: ["review.md"] },
    ]);
  });
});

describe("classifyCitations", () => {
  it("marks a row with an unchanged evidence hash valid", () => {
    const surface = makeSurface();
    const cited = [
      { signal_id: surface.rows[0]!.signal_id, sources: ["--cite"] },
    ];
    expect(
      classifyCitations({ surface, current: evidenceOf(surface), cited }),
    ).toEqual([
      {
        signal_id: surface.rows[0]!.signal_id,
        status: "valid",
        recipe_id: "entry",
        row_key: surface.rows[0]!.row_key,
        sources: ["--cite"],
      },
    ]);
  });

  it("marks a row whose evidence changed stale", () => {
    const surface = makeSurface();
    const current = evidenceOf(makeSurface({ fileHash: "hash-b" }));
    const [citation] = classifyCitations({
      surface,
      current,
      cited: [{ signal_id: surface.rows[0]!.signal_id, sources: ["--cite"] }],
    });
    expect(citation?.status).toBe("stale");
    expect(citation).not.toHaveProperty("reason");
  });

  it("marks an id absent from the surface unknown (not-in-surface)", () => {
    const surface = makeSurface();
    const [citation] = classifyCitations({
      surface,
      current: evidenceOf(surface),
      cited: [{ signal_id: "sig_invented", sources: ["review.md"] }],
    });
    expect(citation).toEqual({
      signal_id: "sig_invented",
      status: "unknown",
      reason: "not-in-surface",
      sources: ["review.md"],
    });
  });

  it("marks a malformed citation unknown (malformed)", () => {
    const surface = makeSurface();
    const [citation] = classifyCitations({
      surface,
      current: evidenceOf(surface),
      cited: [
        {
          signal_id: `sig_${"0".repeat(16)}`,
          malformed: true,
          sources: ["text"],
        },
      ],
    });
    expect(citation).toEqual({
      signal_id: `sig_${"0".repeat(16)}`,
      status: "unknown",
      reason: "malformed",
      sources: ["text"],
    });
  });

  it("marks a surface id the re-run no longer returns unknown (missing)", () => {
    const surface = makeSurface();
    const [citation] = classifyCitations({
      surface,
      current: new Map(),
      cited: [{ signal_id: surface.rows[0]!.signal_id, sources: ["--cite"] }],
    });
    expect(citation).toMatchObject({
      status: "unknown",
      reason: "missing",
      recipe_id: "entry",
      row_key: surface.rows[0]!.row_key,
    });
  });

  // Rows that differ only outside the identity columns share a `signal_id`
  // but keep distinct evidence hashes. A replay that returns them in another
  // order must not report the unchanged citation stale.
  function sharedIdSurface(): DecisionSurfaceDocument {
    return makeSurface({
      identity: ["name"],
      rows: [
        {
          file_path: "src/entry.ts",
          name: "entry",
          kind: "function",
          line_start: 1,
        },
        {
          file_path: "src/entry.ts",
          name: "entry",
          kind: "class",
          line_start: 5,
        },
      ],
    });
  }

  it("stays valid when rows under a shared id replay in reverse order", () => {
    const surface = sharedIdSurface();
    const [first, second] = surface.rows;
    expect(first!.signal_id).toBe(second!.signal_id);
    expect(first!.evidence_hash).not.toBe(second!.evidence_hash);
    // Deliberately unsorted: comparison owns the ordering, not the caller.
    const current = new Map<string, readonly string[]>([
      [first!.signal_id, [second!.evidence_hash, first!.evidence_hash]],
    ]);
    const [citation] = classifyCitations({
      surface,
      current,
      cited: [{ signal_id: first!.signal_id, sources: ["--cite"] }],
    });
    expect(citation?.status).toBe("valid");
  });

  it("reports stale when one of several rows under a shared id changed", () => {
    const surface = sharedIdSurface();
    const [first] = surface.rows;
    const changedHash = "a".repeat(64);
    const current = new Map<string, readonly string[]>([
      [first!.signal_id, [changedHash, first!.evidence_hash]],
    ]);
    const [citation] = classifyCitations({
      surface,
      current,
      cited: [{ signal_id: first!.signal_id, sources: ["--cite"] }],
    });
    expect(citation?.status).toBe("stale");
  });
});

describe("buildVerifyReport", () => {
  it("counts a malformed citation as unknown and fails the run", () => {
    const report = buildVerifyReport({
      surface: "s.json",
      surface_version: 1,
      citations: [
        {
          signal_id: `sig_${"0".repeat(16)}`,
          status: "unknown",
          reason: "malformed",
          sources: ["text"],
        },
      ],
    });
    expect(report.ok).toBe(false);
    expect(report.counts).toEqual({ total: 1, valid: 0, stale: 0, unknown: 1 });
    expect(citationExitCode(report)).toBe(1);
  });

  it("counts statuses and fails the run on stale or unknown", () => {
    const valid = {
      signal_id: "sig_a",
      status: "valid" as const,
      sources: ["--cite"],
    };
    const stale = {
      signal_id: "sig_b",
      status: "stale" as const,
      sources: ["--cite"],
    };
    const unknown = {
      signal_id: "sig_c",
      status: "unknown" as const,
      reason: "not-in-surface" as const,
      sources: ["--cite"],
    };
    const ok = buildVerifyReport({
      surface: "s.json",
      surface_version: 1,
      citations: [valid],
    });
    expect(ok.ok).toBe(true);
    expect(ok.counts).toEqual({ total: 1, valid: 1, stale: 0, unknown: 0 });
    expect(citationExitCode(ok)).toBe(0);

    for (const bad of [stale, unknown]) {
      const report = buildVerifyReport({
        surface: "s.json",
        surface_version: 1,
        citations: [valid, bad],
      });
      expect(report.ok).toBe(false);
      expect(report.counts.total).toBe(2);
      expect(citationExitCode(report)).toBe(1);
    }
  });
});

describe("validateSurfaceForVerify", () => {
  it("accepts a freshly written surface", () => {
    expect(validateSurfaceForVerify(makeSurface())).toBeNull();
  });

  it("rejects a surface written for another index schema", () => {
    const surface = makeSurface();
    surface.index.schema_version = SCHEMA_VERSION - 1;
    expect(validateSurfaceForVerify(surface)).toContain("index schema");
  });

  it("rejects a surface with no statement or rows to re-run", () => {
    const noSql = makeSurface();
    noSql.recipe.sql = "  ";
    expect(validateSurfaceForVerify(noSql)).toContain("recipe.sql");

    const noRows = makeSurface();
    (noRows as { rows: unknown }).rows = null;
    expect(validateSurfaceForVerify(noRows)).toContain("rows");
  });

  it("rejects malformed rows as a client error", () => {
    const nullRow = makeSurface();
    (nullRow as { rows: unknown }).rows = [null];
    expect(validateSurfaceForVerify(nullRow)).toContain("is malformed");

    const numberRow = makeSurface();
    (numberRow as { rows: unknown }).rows = [1];
    expect(validateSurfaceForVerify(numberRow)).toContain("is malformed");

    const badId = makeSurface();
    (badId.rows as unknown[]) = [{ ...badId.rows[0], signal_id: 123 }];
    expect(validateSurfaceForVerify(badId)).toContain("signal_id");
  });

  it("rejects malformed recipe, params, param_order and identity", () => {
    const badRecipeId = makeSurface();
    (badRecipeId.recipe as { id: unknown }).id = 123;
    expect(validateSurfaceForVerify(badRecipeId)).toContain("recipe.id");

    const badRecipeSql = makeSurface();
    (badRecipeSql.recipe as { sql: unknown }).sql = 123;
    expect(validateSurfaceForVerify(badRecipeSql)).toContain("recipe.sql");

    const badParamOrder = makeSurface();
    (badParamOrder as { param_order: unknown }).param_order = "name";
    expect(validateSurfaceForVerify(badParamOrder)).toContain("param_order");

    const badIdentity = makeSurface();
    (badIdentity.recipe as { identity: unknown }).identity = 123;
    expect(validateSurfaceForVerify(badIdentity)).toContain("identity");

    const badParams = makeSurface();
    (badParams as { params: unknown }).params = [];
    expect(validateSurfaceForVerify(badParams)).toContain("params");

    const nonStringParam = makeSurface({ recipeId: "find-symbol-definitions" });
    (nonStringParam as { params: unknown }).params = { name: 123 };
    expect(validateSurfaceForVerify(nonStringParam)).toContain("params");
  });
});

describe("resolveSurfaceBinds", () => {
  it("binds nothing for an ad-hoc surface without params", () => {
    const surface = makeSurface({ recipeId: null });
    expect(resolveSurfaceBinds(surface)).toEqual({ ok: true, values: [] });
  });

  it("refuses params recorded for ad-hoc SQL", () => {
    const surface = makeSurface({ recipeId: null, params: { name: "entry" } });
    const resolved = resolveSurfaceBinds(surface);
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) expect(resolved.error).toContain("ad-hoc SQL");
  });

  it("refuses params for a recipe that is no longer available", () => {
    const surface = makeSurface({
      recipeId: "no-such-recipe",
      params: { name: "entry" },
    });
    const resolved = resolveSurfaceBinds(surface);
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) expect(resolved.error).toContain("no-such-recipe");
  });

  it("binds a known recipe's params in declaration order", () => {
    const surface = makeSurface({
      recipeId: "find-symbol-definitions",
      params: { name: "entry" },
      param_order: ["name"],
    });
    expect(resolveSurfaceBinds(surface)).toEqual({
      ok: true,
      values: ["entry"],
    });
  });

  // The replay binds the *recorded* SQL, so bind order must follow the order
  // the surface recorded (`param_order`), not the recipe's current
  // declaration order. Two-parameter recipe: declares [name, file_path].
  function multiParamSurface(param_order?: string[]): DecisionSurfaceDocument {
    return makeSurface({
      recipeId: "find-symbol-references",
      params: { name: "entry", file_path: "src/entry.ts" },
      param_order: param_order ?? ["name", "file_path"],
    });
  }

  it("refuses a multi-param surface with no recorded parameter order", () => {
    // A surface written before `param_order` existed — or hand-cut — carries
    // no field at all; with 2+ params its placeholder order is unknowable.
    const surface = multiParamSurface();
    delete (surface as { param_order?: string[] }).param_order;
    const resolved = resolveSurfaceBinds(surface);
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) {
      expect(resolved.error).toContain("parameter order");
      expect(resolved.error).toContain("codemap query --surface");
    }
  });

  it("binds in the recorded order when the surface records one", () => {
    const surface = multiParamSurface(["file_path", "name"]);
    expect(resolveSurfaceBinds(surface)).toEqual({
      ok: true,
      values: ["src/entry.ts", "entry"],
    });
  });

  it("refuses a recorded order that does not match the declaration", () => {
    const surface = multiParamSurface(["name"]);
    const resolved = resolveSurfaceBinds(surface);
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) expect(resolved.error).toContain("parameter order");
  });

  it("refuses a malformed recorded order", () => {
    const surface = multiParamSurface(["name", "file_path"]);
    (surface as { param_order?: unknown }).param_order = "name,file_path";
    const resolved = resolveSurfaceBinds(surface);
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) expect(resolved.error).toContain("parameter order");
  });
});
