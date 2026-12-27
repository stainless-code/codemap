import { describe, expect, it } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";

const ROOT = join(import.meta.dir, "..");

const CURRENT = [
  "call-path",
  "churn-complexity",
  "circular-imports",
  "clones",
  "copies-of-file",
  "deprecated-symbols",
  "duplicates",
  "env-var-audit",
  "exported-functions-without-callers",
  "exports-by-coverage",
  "fan-in",
  "fan-out",
  "files-by-coverage",
  "files-by-duplicated-tokens",
  "files-largest",
  "find-await-in-loop",
  "find-barrel-files",
  "find-by-param-type",
  "find-call-sites",
  "find-console-calls",
  "find-decorator-usage",
  "find-dynamic-imports",
  "find-export-sites",
  "find-import-sites",
  "find-jsx-usages",
  "find-references",
  "find-skipped-tests",
  "find-swallowed-errors",
  "find-symbol-references",
  "find-text",
  "functions-by-cognitive-complexity",
  "importers-of-file",
  "index-summary",
  "large-functions",
  "migrate-deprecated",
  "migrate-import-source",
  "migrate-jsx-prop",
  "package-mismatches",
  "package-usage",
  "public-api",
  "rename-preview",
  "rule-violations",
  "symbols-by-crap-score",
  "tests-by-file",
  "type-ancestors",
  "type-descendants",
  "unimported-exports",
  "unreached-files",
  "unused-imports",
  "visibility-tags",
];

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
  "coverage-confirmed-dead": "exported-functions-without-callers",
  "deeply-nested-functions": "functions-by-cognitive-complexity",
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
  "find-throws-jsdoc": "SQL on symbols",
  "find-write-sites": "find-references",
  "high-complexity-untested": "symbols-by-crap-score",
  "markers-by-kind": "SQL on markers",
  "refactor-risk-ranking": "fan-in",
  "replace-marker-kind": "edit the file",
  "symbol-neighborhood": "codemap impact",
  "text-in-deprecated-functions": "codemap deprecated",
  "unresolved-call-sites": "SQL on calls",
  "unused-type-members": "codemap query on references",
  "churn-complexity-hotspots": "churn-complexity",
  "clone-hotspots": "files-by-duplicated-tokens",
  "find-leftover-console": "find-console-calls",
  "high-cognitive-complexity": "functions-by-cognitive-complexity",
  "high-crap-score": "symbols-by-crap-score",
  "stale-imports": "unused-imports",
  "untested-and-dead": "exported-functions-without-callers",
  "worst-covered-exports": "exports-by-coverage",
};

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
      const shown = new Set(
        Array.from(
          text.matchAll(/`\.codemap\/recipes\/([a-z0-9-]+)\.sql`/g),
          ([, id]) => id,
        ),
      );
      const lines = `${path}\n${text}`.split("\n");
      lines.forEach((line, at) => {
        const where = at === 0 ? path : `${path}:${at}`;
        const old = line.match(retired)?.[1];
        if (old && !line.includes(`"${RETIRED[old]}"`))
          found.push(`${where} ${old} → ${RETIRED[old]}`);
        for (const reference of REFERENCES) {
          for (const [, id] of line.matchAll(reference)) {
            if (
              id.includes("-") &&
              !known.has(id) &&
              !shown.has(id) &&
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
