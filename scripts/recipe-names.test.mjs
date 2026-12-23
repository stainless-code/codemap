import { describe, expect, it } from "bun:test";
/**
 * Guardrail: nothing names a recipe that doesn't exist.
 * Run via `bun run test:scripts` (included in `bun run check`).
 */
import { readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";

const ROOT = join(import.meta.dir, "..");

/** Removing a recipe moves its id to {@link RETIRED}. */
const CURRENT = [
  "call-path",
  "churn-complexity-hotspots",
  "circular-imports",
  "clone-hotspots",
  "clones",
  "copies-of-file",
  "deprecated-symbols",
  "duplicates",
  "env-var-audit",
  "fan-in",
  "fan-out",
  "files-by-coverage",
  "files-largest",
  "find-await-in-loop",
  "find-barrel-files",
  "find-by-param-type",
  "find-call-sites",
  "find-decorator-usage",
  "find-dynamic-imports",
  "find-export-sites",
  "find-import-sites",
  "find-jsx-usages",
  "find-leftover-console",
  "find-references",
  "find-skipped-tests",
  "find-swallowed-errors",
  "find-symbol-references",
  "high-cognitive-complexity",
  "high-crap-score",
  "importers-of-file",
  "index-summary",
  "large-functions",
  "migrate-deprecated",
  "migrate-import-source",
  "migrate-jsx-prop",
  "package-usage",
  "public-api",
  "rename-preview",
  "rule-violations",
  "stale-imports",
  "tests-by-file",
  "type-ancestors",
  "type-descendants",
  "unimported-exports",
  "untested-and-dead",
  "visibility-tags",
  "worst-covered-exports",
];

/** Removed ids, with what to use now. No file may name one. */
const RETIRED = {
  "add-jsdoc-deprecated": "edit the file",
  "affected-tests": "codemap affected",
  "barrel-chains": "find-export-sites",
  "barrel-files": "find-barrel-files",
  "boundary-violations": "rule-violations",
  "call-resolution-stats": "index-summary",
  "calls-including-heuristic": "SQL on calls",
  "components-by-hooks": "SQL on components",
  "components-touching-deprecated": "codemap deprecated",
  "coverage-confirmed-dead": "untested-and-dead",
  "deeply-nested-functions": "high-cognitive-complexity",
  "deprecated-usages": "edit the file",
  "fan-out-sample": "fan-out",
  "fan-out-sample-json": "fan-out",
  "files-hashes": "SQL on files",
  "find-async-functions": "SQL on symbols",
  "find-re-exported-bindings": "find-symbol-references",
  "find-side-effect-files": "SQL on files",
  "find-side-effect-imports": "SQL on import_specifiers",
  "find-symbol-by-kind": "codemap show",
  "find-symbol-definitions": "codemap show",
  "find-throws-jsdoc": "SQL on jsdoc_tags",
  "find-write-sites": "find-references",
  "high-complexity-untested": "high-crap-score",
  "markers-by-kind": "SQL on markers",
  "refactor-risk-ranking": "fan-in",
  "replace-marker-kind": "edit the file",
  "symbol-neighborhood": "codemap impact",
  "text-in-deprecated-functions": "codemap deprecated",
  "unresolved-call-sites": "SQL on unresolved_calls",
  "unused-type-members": "codemap query on references",
};

/** How text refers to a recipe by id. */
const REFERENCES = [
  /(?:--recipe|\bquery -r)[ =]+["']?([a-z][a-z0-9-]*)/g,
  /\brecipe["']?:\s*["'`]([a-z][a-z0-9-]*)["'`]/g,
  /codemap:\/\/recipes\/([a-z][a-z0-9-]*)/g,
  /codemap apply ([a-z][a-z0-9-]*)/g,
  /(?:\]\(|contentHref\(["'])\/recipes\/([a-z][a-z0-9-]*)/g,
];

const SKIP = [
  /^CHANGELOG\.md$/,
  /^\.changeset\//,
  /^docs\/(plans|research)\//,
  /^fixtures\/db\//,
  /\.test\.(ts|mjs)$/,
  /\.(png|jpg|jpeg|gif|ico|webp|woff2?|db|lock)$/,
];

function trackedFiles() {
  const listed = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: ROOT });
  return listed.stdout
    .toString()
    .split("\0")
    .filter((path) => path !== "" && !SKIP.some((skip) => skip.test(path)));
}

function idsIn(folder) {
  return readdirSync(join(ROOT, folder))
    .filter((file) => file.endsWith(".sql"))
    .map((file) => basename(file, ".sql"))
    .sort();
}

const bundled = idsIn("templates/recipes");
const known = new Set([
  ...bundled,
  ...idsIn(".codemap/recipes"),
  ...idsIn("fixtures/minimal/.codemap/recipes"),
]);
const retired = new RegExp(
  `(?<![\\w-])(${Object.keys(RETIRED).join("|")})(?![\\w-])`,
);

describe("recipe names", () => {
  it("lists every bundled recipe, and no removed one", () => {
    expect(bundled).toEqual(CURRENT);
    expect(bundled.filter((id) => Object.hasOwn(RETIRED, id))).toEqual([]);
  });

  it("finds no removed or unknown recipe in any file", () => {
    const found = [];
    for (const path of trackedFiles()) {
      let text;
      try {
        text = readFileSync(join(ROOT, path), "utf8");
      } catch {
        continue;
      }
      const lines = `${path}\n${text}`.split("\n");
      lines.forEach((line, at) => {
        const where = at === 0 ? path : `${path}:${at}`;
        const old = line.match(retired)?.[1];
        if (old) found.push(`${where} ${old} → ${RETIRED[old]}`);
        for (const reference of REFERENCES) {
          for (const [, id] of line.matchAll(reference)) {
            // A plain word after a flag is prose, not an id.
            if (
              id.includes("-") &&
              !known.has(id) &&
              !Object.hasOwn(RETIRED, id)
            ) {
              found.push(`${where} ${id} does not exist`);
            }
          }
        }
      });
    }
    expect(found).toEqual([]);
  });

  it("recommends only bundled recipes in the change notes", () => {
    const found = [];
    for (const file of readdirSync(join(ROOT, ".changeset"))) {
      if (!file.endsWith(".md") || file === "README.md") continue;
      const text = readFileSync(join(ROOT, ".changeset", file), "utf8");
      const advice = [
        ...REFERENCES,
        /\b(?:[Uu]se|[Rr]un|[Ww]ith) `([a-z][a-z0-9-]*)/g,
      ]
        .flatMap((form) => [...text.matchAll(form)])
        .map(([, id]) => id);
      // In a table of removed recipes, the second column says what to use.
      for (const [, use] of text.matchAll(/^\| `[^|]*\|([^|]*)\|/gm)) {
        advice.push(
          ...[...use.matchAll(/`([a-z][a-z0-9-]*)/g)].map(([, id]) => id),
        );
      }
      found.push(
        ...advice
          .filter((id) => Object.hasOwn(RETIRED, id))
          .map((id) => `${file} ${id}`),
      );
    }
    expect(found).toEqual([]);
  });

  it("names only bundled recipes in the context recommendations", () => {
    const source = readFileSync(
      join(ROOT, "src/application/context-engine.ts"),
      "utf8",
    );
    const named = [...source.matchAll(/matched_recipes: \[([^\]]*)\]/g)]
      .flatMap(([, list]) => [...list.matchAll(/"([^"]+)"/g)])
      .map(([, id]) => id);
    expect(named.length).toBeGreaterThan(0);
    expect(named.filter((id) => !bundled.includes(id))).toEqual([]);
  });
});
