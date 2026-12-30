/**
 * Asks TypeScript which files belong to a tsconfig, for the test in
 * `crates/codemap_modules/src/tsconfig`. The first line of the cases has all
 * files, and each other one the places of those that belong to its configs.
 *
 *     bun rust/tasks/tsconfig-files.ts
 */
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize } from "node:path";

import ts from "typescript";

const CASES = join(
  import.meta.dir,
  "../crates/codemap_modules/tests/files-of-tsconfigs.jsonl",
);
const RANDOM_CONFIGS = 300;

const FILES = [
  "a.ts",
  "a.b.ts",
  ".hidden.ts",
  "plain.js",
  "lib.min.js",
  "src/a.ts",
  "src/a.test.ts",
  "src/.gen.ts",
  "src/view.tsx",
  "src/plain.jsx",
  "src/deep/er/b.ts",
  "src/deep/node_modules/c.ts",
  "src/.gen/d.ts",
  "src/.gen/deep/e.ts",
  "src.v2/f.ts",
  "a[1]/(g)+.ts",
  "node_modules/h/index.ts",
  "dist/i.ts",
  "types/j.d.ts",
];

const PATTERNS = [
  "",
  "*",
  "**",
  "***",
  "**/",
  "**/*",
  "**/**/*",
  "*.ts",
  "?.ts",
  "a**.ts",
  "*.*",
  "src",
  "src/",
  "./src",
  "src/*",
  "src/**",
  "src/**/*",
  "src/**/**/*.ts",
  "src/***/*",
  "src/**/*.test.ts",
  "src/*/*/b.ts",
  "**/deep",
  "**/.*",
  "src/.gen",
  "src/.gen/**/*",
  "src/.*/*",
  "src/?gen/*",
  "src/deep/../*",
  "**/../src/*",
  "src\\*.ts",
  "src.v2",
  "src.v2/*",
  "a[1]/*",
  "a[1]",
  "[a-z].ts",
  "a[1]/(g)+.ts",
  "(",
  "node_modules",
  "node_modules/h",
  "node_modules/h/*",
  "**/node_modules/*",
  "../*",
  "${configDir}/src",
];

interface Config {
  files?: string[];
  include?: string[];
  exclude?: string[];
  compilerOptions?: Record<string, unknown>;
}

function randomConfigs(): [own: Config, base: Config][] {
  let seed = 565;
  const random = (limit: number): number => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return Math.floor((seed / 0x80000000) * limit);
  };
  const pick = <T>(values: readonly T[]): T => values[random(values.length)]!;
  const some = <T>(values: readonly T[]): T[] =>
    Array.from({ length: random(3) }, () => pick(values));
  const config = (): Config => ({
    ...(random(5) === 0 ? { files: some([...FILES, "src\\a.ts"]) } : {}),
    ...(random(2) === 0 ? { include: some(PATTERNS) } : {}),
    ...(random(2) === 0 ? { exclude: some(PATTERNS) } : {}),
    compilerOptions: {
      ...(random(3) === 0 ? { allowJs: pick([true, false, null]) } : {}),
      ...(random(3) === 0 ? { checkJs: pick([true, false, null]) } : {}),
      ...(random(4) === 0 ? { outDir: pick(["dist", "src", null]) } : {}),
      ...(random(4) === 0 ? { declarationDir: pick(["types", null]) } : {}),
    },
  });
  return Array.from({ length: RANDOM_CONFIGS }, () => [config(), config()]);
}

const parent = realpathSync(mkdtempSync(join(tmpdir(), "codemap-tsconfig-")));
const root = join(parent, "pro.ject");

function write(path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

function filesOf(own: Config, base: Config): number[] {
  write("configs/base.json", JSON.stringify(base));
  const config = { ...own, extends: "./configs/base.json" };
  const path = join(root, "tsconfig.app.json");
  const { fileNames } = ts.parseJsonConfigFileContent(
    config,
    ts.sys,
    root,
    undefined,
    path,
  );
  const found = new Set(fileNames.map(normalize));
  return [...FILES.keys()].filter((at) => found.has(join(root, FILES[at]!)));
}

try {
  for (const file of FILES) write(file, "");
  const compilerOptions = { allowJs: true };
  const configs: [own: Config, base: Config][] = [
    ...PATTERNS.flatMap((pattern): [Config, Config][] => [
      [{ include: [pattern], compilerOptions }, {}],
      [{ exclude: [pattern], compilerOptions }, {}],
    ]),
    [{ exclude: ["/"] }, {}],
    ...randomConfigs(),
  ];
  const cases = configs.map(([own, base]) => ({
    own,
    base,
    files: filesOf(own, base),
  }));
  const lines = [FILES, ...cases].map((line) => `${JSON.stringify(line)}\n`);
  writeFileSync(CASES, lines.join(""));
} finally {
  rmSync(parent, { recursive: true, force: true });
}
