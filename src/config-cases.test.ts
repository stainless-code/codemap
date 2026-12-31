import { expect, spyOn, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { resolveCodemapConfig } from "./config";
import type { ResolvedRulePack } from "./config";
import { parseCodemapUserConfig } from "./config-schema";

interface ConfigCase {
  config: unknown;
  warnings?: string[];
  is?: unknown;
}

const FILE = join(
  import.meta.dir,
  "../rust/crates/codemap_project/tests/configs.json",
);
const cases = JSON.parse(readFileSync(FILE, "utf8")) as ConfigCase[];
const ROOT = "/project";
const ONLY_IN_RUST = {
  include: ["**/*.{py,pyi}", "**/*.go", "!**/vendor/*/**/*.go"],
  exclude: [
    "__pycache__",
    ".venv",
    "venv",
    "site-packages",
    ".tox",
    ".mypy_cache",
  ],
};
interface Lists {
  include?: unknown;
  excludeDirNames?: unknown;
}

const ruleValues = (rule: ResolvedRulePack) => [
  rule.kind,
  rule.name,
  rule.from_glob,
  rule.kind === "banned-import" ? rule.source_glob : rule.callee_glob,
  rule.message,
];

function readConfig(config: unknown): unknown {
  let resolved: ReturnType<typeof resolveCodemapConfig>;
  try {
    resolved = resolveCodemapConfig(ROOT, parseCodemapUserConfig(config), {
      stateDir: `${ROOT}/.codemap`,
    });
  } catch (error) {
    return (error as Error).message.replace(
      "recipeRecency, testReads",
      "recipeRecency, python, go, testReads",
    );
  }
  const { churn } = resolved;
  const below = (path: string | null) => path?.replace(`${ROOT}/`, "") ?? null;
  return {
    database: below(resolved.databasePath),
    include:
      (config as Lists).include === undefined
        ? [...resolved.include, ...ONLY_IN_RUST.include]
        : resolved.include,
    exclude:
      (config as Lists).excludeDirNames === undefined
        ? [...resolved.excludeDirNames, ...ONLY_IN_RUST.exclude]
        : [...resolved.excludeDirNames],
    excludeTracked: [...resolved.excludeTrackedDirNames],
    skipBundledFiles: resolved.skipBundledFiles,
    clones: resolved.clones,
    configured: resolved.configured,
    churn: [churn.halfLifeDays, churn.since, churn.lines, below(churn.file)],
    boundaries: resolved.boundaries.map((rule) => [
      rule.name,
      rule.from_glob,
      rule.to_glob,
      rule.action,
    ]),
    rules: resolved.rules.map(ruleValues),
    entryFiles: resolved.entryFiles,
  };
}

test("the Rust version has to read all configs the same", () => {
  const warnings: string[] = [];
  using _warn = spyOn(console, "warn").mockImplementation((line: string) => {
    warnings.push(line);
  });
  const results = cases.map(({ config }) => ({
    config,
    is: readConfig(config),
    warnings: warnings.splice(0),
  }));
  if (process.env["UPDATE_CASES"]) {
    writeFileSync(FILE, `${JSON.stringify(results, null, 2)}\n`);
  }
  expect(results).toEqual(
    JSON.parse(readFileSync(FILE, "utf8")) as typeof results,
  );
});
