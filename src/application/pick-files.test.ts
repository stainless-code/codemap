import { describe, expect, it } from "bun:test";
import { symlinkSync } from "node:fs";
import { join } from "node:path";

import { resolveCodemapConfig } from "../config";
import type { CodemapUserConfig } from "../config";
import { foldPath } from "../disk-spelling";
import { writeProjectFiles } from "../test-helpers/git-repo";
import { tempDirs } from "../test-helpers/temp-dirs";
import { pickFromList } from "./base-files";
import { collectFiles } from "./index-engine";

const makeFolder = tempDirs();

const FILES = [
  "a.ts",
  "B.TS",
  "README.MD",
  "Lib/Deep/c.ts",
  "Lib/Deep/d.TSX",
  "Lib/.cache/e.ts",
  "Lib/build/f.ts",
  "Lib/generated/g.ts",
  "Lib/logo.png",
  ".hidden/h.ts",
  ".hidden/.deep/i.json",
  ".env.ts",
  "app/[id]/page.tsx",
  "app/[...all]/page.tsx",
  "app/(group)/page.tsx",
  "app/{x}/page.tsx",
  "app/i/page.tsx",
  "app/a b/ü.ts",
  "node_modules/pkg/j.ts",
  "Lib/node_modules/pkg/k.ts",
  "vendor/l.min.js",
  "vendor/m.js",
  ".yarn/releases/yarn-4.cjs",
];
const LINKS = {
  linked: "Lib",
  "Lib/up": "../app",
  "link.ts": "a.ts",
  ".dots": ".hidden",
};

const project = (() => {
  let root: string | undefined;
  return () => {
    if (root === undefined) {
      root = makeFolder("pick-files-");
      writeProjectFiles(
        root,
        Object.fromEntries(FILES.map((path) => [path, "export {};\n"])),
      );
      for (const [path, target] of Object.entries(LINKS)) {
        symlinkSync(target, join(root, path));
      }
    }
    return root;
  };
})();

const INCLUDES: (string[] | undefined)[] = [
  undefined,
  ["**/*.ts"],
  ["**/*.{ts,tsx}"],
  ["**/*"],
  ["*"],
  ["*.ts"],
  ["Lib"],
  ["Lib/"],
  ["./Lib"],
  ["Lib/**"],
  ["Lib/**/*.ts"],
  ["Lib/Deep/c.ts"],
  [".hidden"],
  [".hidden/**"],
  [".hidden/.deep"],
  ["**/.deep/**"],
  [".*"],
  ["linked"],
  ["linked/**"],
  ["linked/Deep/**"],
  ["Lib/up/**"],
  [".dots/**"],
  ["link.ts"],
  ["app/[id]"],
  ["app/[id]/**"],
  ["app/[id]/page.tsx"],
  ["app/\\[id\\]/**"],
  ["app/\\[id\\]/page.tsx"],
  ["app/(group)/**"],
  ["app/{x}/**"],
  ["app/a b/**"],
  ["app/**", "!app/\\[id\\]/**"],
  ["**/*.ts", "!Lib"],
  ["**/*.ts", "!Lib/**", "Lib/Deep/c.ts"],
  ["!Lib/**"],
  ["node_modules/**"],
  ["Lib/node_modules/pkg/k.ts"],
  ["vendor/**"],
  ["Lib/build"],
  ["{Lib,app}/**/*.tsx"],
  ["Lib/?eep/*"],
  ["@(Lib|app)/**/*.ts"],
  ["+(Lib)/**"],
  ["none/**"],
  [],
];
const SPELLED_IN_ANOTHER_WAY = [
  ["lib"],
  ["lib/**"],
  ["lib/*/*.ts"],
  ["lib/Deep/c.ts"],
  ["lib/Deep/C.ts"],
  ["LIB/deep/**/*.ts"],
  ["LIB/deep/**/*.ts", "!Lib/Deep/**"],
  ["LIB/deep/{c,d}.{ts,TSX}"],
  ["APP/[ID]/**"],
  ["APP/\\[ID\\]/**/*.tsx"],
  ["APP/\\[ID\\]/page.tsx"],
  ["./LIB/deep/**/*.ts"],
  ["app/A B/Ü.ts"],
  ["{lib,app}/**/*.ts"],
  ["**/deep/*.ts"],
  ["**/*.TS"],
  [".HIDDEN/**/*.ts"],
];
const SETTINGS: CodemapUserConfig[] = [
  {},
  { excludeDirNames: ["generated"] },
  { excludeDirNames: ["Deep", ".hidden"], skipBundledFiles: false },
];

function pick(include: string[] | undefined, settings: CodemapUserConfig) {
  const userConfig = { ...settings, ...(include && { include }) };
  const config = resolveCodemapConfig(project(), userConfig);
  return {
    fromList: pickFromList(userConfig, FILES).toSorted(),
    onDisk: collectFiles({ config, isExtractedCommit: true }).toSorted(),
  };
}

describe("the files picked from a list", () => {
  it.each(INCLUDES.map((include) => [include] as const))(
    "are those picked on the disk for %j",
    (include) => {
      for (const settings of SETTINGS) {
        const { fromList, onDisk } = pick(include, settings);
        expect({ settings, files: fromList }).toEqual({
          settings,
          files: onDisk,
        });
      }
    },
  );

  it.each(SPELLED_IN_ANOTHER_WAY.map((include) => [include] as const))(
    "lack none of those picked on a disk that ignores case for %j",
    (include) => {
      for (const settings of SETTINGS) {
        const { fromList, onDisk } = pick(include, settings);
        const known = new Set(fromList.map(foldPath));
        const lacking = onDisk.filter((path) => !known.has(foldPath(path)));
        expect({ settings, lacking }).toEqual({ settings, lacking: [] });
      }
    },
  );
});
