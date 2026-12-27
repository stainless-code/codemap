import { expect, it } from "bun:test";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { tempDirs } from "../test-helpers/temp-dirs";

const DIST = join(import.meta.dir, "../../dist/index.mjs");
const makeDir = tempDirs();

const inherited = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) => !/^(NODE|CODEMAP)_/.test(name),
  ),
);

const start = (env: Record<string, string>, cwd = import.meta.dir) => {
  const { exitCode, stdout, stderr } = Bun.spawnSync(
    ["node", DIST, "--version"],
    { cwd, env: { ...inherited, ...env } },
  );
  return { exitCode, output: `${stdout}${stderr}` };
};

const startWithCacheIn = (folder: string) =>
  start({ XDG_CACHE_HOME: folder, LOCALAPPDATA: folder });

it.skipIf(!existsSync(DIST) || Bun.which("node") === null)(
  "keeps compiled code in the user's cache, and starts without a word when it can't",
  () => {
    const cache = makeDir("codemap-compiled-");
    const first = startWithCacheIn(cache);
    expect(first).toMatchObject({ exitCode: 0 });
    expect(existsSync(join(cache, "codemap", "compiled"))).toBe(true);

    const file = join(makeDir("codemap-compiled-"), "file");
    writeFileSync(file, "");
    expect(startWithCacheIn(file)).toEqual(first);
  },
);

it.skipIf(!existsSync(DIST) || Bun.which("node") === null)(
  "leaves the project alone when there is no home folder",
  () => {
    const project = makeDir("codemap-compiled-");
    const noHome = {
      HOME: "",
      USERPROFILE: "",
      XDG_CACHE_HOME: "",
      LOCALAPPDATA: "",
    };
    expect(start(noHome, project)).toMatchObject({ exitCode: 0 });
    expect(readdirSync(project)).toEqual([]);

    mkdirSync(join(project, ".codemap"));
    writeFileSync(join(project, ".codemap", "version"), "0.14.0\n");
    const pinned = start(noHome, project);
    expect(pinned.exitCode).toBe(1);
    expect(pinned.output).toMatch(
      /^codemap: no folder for codemap's cache: set [\w ]+\n$/,
    );
    expect(readdirSync(project)).toEqual([".codemap"]);
  },
);
