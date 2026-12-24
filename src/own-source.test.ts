import { describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { DiskAnswers } from "./disk-answers";
import type { OwnPackage } from "./own-packages";
import { createSourceFinder } from "./own-source";
import { createTsconfigReader } from "./tsconfig";

function project(
  files: string[],
  exports: unknown,
): {
  root: string;
  finder: ReturnType<typeof createSourceFinder>;
  own: OwnPackage;
} {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "codemap-ownsrc-")));
  for (const file of files) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), "");
  }
  const own: OwnPackage = {
    name: "pkg",
    directory: ".",
    exports,
    main: undefined,
    module: undefined,
    types: undefined,
    version: undefined,
  };
  const finder = createSourceFinder(
    root,
    () => createTsconfigReader(null),
    new DiskAnswers(),
  );
  return { root, finder, own };
}

const IMPORT_EXPORTS = {
  ".": {
    import: "./dist/esm/index.js",
    default: "./dist/default.js",
  },
};

describe("createSourceFinder.sourceOf", () => {
  it("the first matching condition in the manifest wins, as in Node", () => {
    const { root, finder, own } = project(["src/index.ts"], IMPORT_EXPORTS);
    try {
      expect(finder.sourceOf(own, ".", ["import"])).toBe("src/index.ts");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("answers only where one source file is certain", () => {
    const { root, finder, own } = project(
      ["src/index.ts", "src/index.tsx"],
      IMPORT_EXPORTS,
    );
    try {
      expect(finder.sourceOf(own, ".", ["import"])).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a TypeScript source goes before a JavaScript one", () => {
    const { root, finder, own } = project(
      ["src/index.js", "src/index.ts"],
      IMPORT_EXPORTS,
    );
    try {
      expect(finder.sourceOf(own, ".", ["import"])).toBe("src/index.ts");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
