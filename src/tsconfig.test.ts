import { afterAll, beforeAll, describe, expect, it } from "bun:test";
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

import { NEAREST_TSCONFIG } from "./constants";
import { createTsconfigReader } from "./tsconfig";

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

let parent: string;
let root: string;

beforeAll(() => {
  parent = realpathSync(mkdtempSync(join(tmpdir(), "codemap-tsconfig-")));
  root = join(parent, "pro.ject");
  for (const file of FILES) write(file, "");
  write("tsconfig.json", {
    files: [],
    references: [{ path: "./tsconfig.app.json" }],
    compilerOptions: { customConditions: ["out"] },
  });
});

afterAll(() => {
  rmSync(parent, { recursive: true, force: true });
});

function write(path: string, content: string | object): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(
    join(root, path),
    typeof content === "string" ? content : JSON.stringify(content),
  );
}

interface Config {
  extends?: string;
  files?: string[];
  include?: string[];
  exclude?: string[];
  compilerOptions?: Record<string, unknown>;
}

function included(config: Config, base: Config = {}) {
  write("configs/base.json", base);
  write("tsconfig.app.json", {
    ...config,
    compilerOptions: { ...config.compilerOptions, customConditions: ["in"] },
  });
  const path = join(root, "tsconfig.app.json");
  const { fileNames } = ts.parseJsonConfigFileContent(
    ts.readConfigFile(path, ts.sys.readFile).config,
    ts.sys,
    root,
    undefined,
    path,
  );
  const found = new Set(fileNames.map(normalize));
  const reader = createTsconfigReader(NEAREST_TSCONFIG);
  return {
    typescript: FILES.filter((file) => found.has(join(root, file))),
    codemap: FILES.filter(
      (file) => reader.conditionsFor(join(root, file))[0] === "in",
    ),
  };
}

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

describe("the files of a tsconfig are the ones TypeScript finds", () => {
  for (const pattern of PATTERNS) {
    it(`for the pattern ${JSON.stringify(pattern)}`, () => {
      const options = { compilerOptions: { allowJs: true } };
      const include = included({ include: [pattern], ...options });
      expect(include.codemap).toEqual(include.typescript);
      const exclude = included({ exclude: [pattern], ...options });
      expect(exclude.codemap).toEqual(exclude.typescript);
    });
  }

  it.skipIf(process.platform === "win32")(
    "for a pattern that is the root of the disk",
    () => {
      const { codemap, typescript } = included({ exclude: ["/"] });
      expect(codemap).toEqual(typescript);
      expect(codemap).toEqual([]);
    },
  );

  it("for random configs, also extended ones", () => {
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
    for (let i = 0; i < 300; i++) {
      const own = { ...config(), extends: "./configs/base.json" };
      const base = config();
      const { codemap, typescript } = included(own, base);
      expect(codemap, JSON.stringify([own, base])).toEqual(typescript);
    }
  });
});

describe("reader rules beyond file inclusion", () => {
  function project(files: Record<string, string>): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "codemap-tsreader-")));
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    return dir;
  }

  it("a file no project includes gets the nearest tsconfig's conditions", () => {
    const dir = project({
      "tsconfig.json": JSON.stringify({
        include: ["src"],
        compilerOptions: { customConditions: ["near"] },
      }),
      "src/a.ts": "",
      "other/b.ts": "",
    });
    try {
      const reader = createTsconfigReader(NEAREST_TSCONFIG);
      expect(reader.conditionsFor(join(dir, "other", "b.ts"))).toEqual([
        "near",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("inputsOf reads referenced configs and missing extended files too", () => {
    const dir = project({
      "tsconfig.json": JSON.stringify({
        extends: "./missing-base.json",
        references: [{ path: "./tsconfig.app.json" }],
      }),
      "tsconfig.app.json": "{}",
    });
    try {
      const reader = createTsconfigReader(NEAREST_TSCONFIG);
      const inputs = reader.inputsOf([join(dir, "tsconfig.json")]);
      expect(inputs.has(join(dir, "tsconfig.app.json"))).toBe(true);
      expect(inputs.has(join(dir, "missing-base.json"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sourcesOf stays silent without rootDir or composite", () => {
    const dir = project({
      "tsconfig.json": JSON.stringify({
        compilerOptions: { outDir: "dist" },
      }),
    });
    try {
      const reader = createTsconfigReader(NEAREST_TSCONFIG);
      expect(reader.sourcesOf(dir, join(dir, "dist", "a.js"))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a bare * paths pattern is not an alias", () => {
    const dir = project({
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          baseUrl: ".",
          paths: { "*": ["./src/*"] },
        },
      }),
      "a.ts": "",
    });
    try {
      const reader = createTsconfigReader(NEAREST_TSCONFIG);
      expect(reader.isAlias(join(dir, "a.ts"), "anything")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads a tsconfig with comments and trailing commas", () => {
    const dir = project({
      "tsconfig.json":
        '{\n  // a comment\n  "compilerOptions": {\n    "customConditions": ["c"],\n  },\n}\n',
      "a.ts": "",
    });
    try {
      const reader = createTsconfigReader(NEAREST_TSCONFIG);
      expect(reader.conditionsFor(join(dir, "a.ts"))).toEqual(["c"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
