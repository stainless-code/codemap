import { describe, expect, it } from "bun:test";
import { mkdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";

import { initGitRepository, writeProjectFiles } from "../test-helpers/git-repo";
import { serverClients } from "../test-helpers/server-clients";
import type { Ask } from "../test-helpers/server-clients";
import { tempDirs } from "../test-helpers/temp-dirs";

const FIRST = "src/first/x.ts";
const SECOND = "src/second/x.ts";

const tempDir = tempDirs();
const { startMcp, startHttp } = serverClients();

function project() {
  const folder = realpathSync(tempDir("codemap-server-inputs-"));
  const root = join(folder, "app");
  const write = (path: string, content: object | string) =>
    writeProjectFiles(folder, {
      [path]: typeof content === "string" ? content : JSON.stringify(content),
    });
  const alias = (target: string) => ({
    compilerOptions: { paths: { "@x": [target] } },
  });
  write("app/.codemap/config.json", { include: ["**/*.ts"] });
  write(`app/${FIRST}`, "export const x = 1;\n");
  write(`app/${SECOND}`, "export const x = 2;\n");
  return { folder, root, write, alias };
}

async function importsOf(ask: Ask, file: string): Promise<(string | null)[]> {
  const answer = await ask("impact", {
    target: file,
    direction: "down",
    format: "json",
  });
  const { matches } = JSON.parse(answer) as {
    matches?: { file_path: string }[];
  };
  return matches?.map(({ file_path }) => file_path) ?? [answer];
}

async function expectImport(ask: Ask, file: string, target: string[]) {
  const deadline = Date.now() + 20_000;
  let found = await importsOf(ask, file);
  while (!Bun.deepEquals(found, target) && Date.now() < deadline) {
    await Bun.sleep(50);
    found = await importsOf(ask, file);
  }
  expect(found).toEqual(target);
}

describe.each<[string, (root: string) => Promise<Ask>]>([
  ["mcp", startMcp],
  ["http", startHttp],
])("a lookup of codemap %s follows a change of", (_name, start) => {
  it("each file that decides where an import leads, though `include` leaves it out", async () => {
    const { root, write, alias } = project();
    const inputs: Record<string, (target: string) => void> = {
      above: (target) => write("tsconfig.base.json", alias(`./app/${target}`)),
      excluded: (target) => write("app/build/base.json", alias(`../${target}`)),
      nearest: (target) =>
        write("app/nearest/tsconfig.json", alias(`../${target}`)),
      other: (target) => write("app/config/any.json", alias(`../${target}`)),
      manifest: (target) =>
        write("app/manifest/package.json", {
          name: "@x",
          exports: target.replace("src", "."),
        }),
    };
    write("app/above/tsconfig.json", { extends: "../../tsconfig.base.json" });
    write("app/excluded/tsconfig.json", { extends: "../build/base.json" });
    write("app/other/tsconfig.json", { extends: "../config/any.json" });
    write("app/manifest/first/x.ts", "export const x = 1;\n");
    write("app/manifest/second/x.ts", "export const x = 2;\n");
    for (const [folder, pointTo] of Object.entries(inputs)) {
      write(`app/${folder}/user.ts`, 'import { x } from "@x";\nx;\n');
      pointTo(FIRST);
    }
    const ask = await start(root);
    for (const [folder, pointTo] of Object.entries(inputs)) {
      const inFolder = (target: string) =>
        folder === "manifest" ? target.replace("src", folder) : target;
      for (const target of [FIRST, SECOND, FIRST]) {
        pointTo(target);
        await expectImport(ask, `${folder}/user.ts`, [inFolder(target)]);
      }
    }
  }, 120_000);

  it("a tsconfig that appears above the project, or leaves with its folder", async () => {
    const { folder, root, write, alias } = project();
    write("app/src/user.ts", 'import { x } from "@x";\nx;\n');
    write("app/moved/user.ts", 'import { x } from "@x";\nx;\n');
    write("app/moved/tsconfig.json", { extends: "../config/any.json" });
    write("app/config/any.json", alias(`../${FIRST}`));
    const ask = await start(root);
    await expectImport(ask, "moved/user.ts", [FIRST]);
    await expectImport(ask, "src/user.ts", []);

    write("tsconfig.json", alias(`./app/${SECOND}`));
    await expectImport(ask, "src/user.ts", [SECOND]);

    mkdirSync(join(folder, "gone"));
    renameSync(join(root, "config"), join(folder, "gone/config"));
    await expectImport(ask, "moved/user.ts", []);
  }, 60_000);

  it("a file outside the index right away", async () => {
    const root = tempDir("codemap-server-outside-");
    initGitRepository(root);
    writeProjectFiles(root, {
      ".gitignore": "src/gen/\n",
      "src/a.ts": 'import "./x.scss";\nimport { g } from "./gen/g";\ng;\n',
      "src/b.ts": 'import { d } from "./dist/d";\nd;\n',
    });
    const ask = await start(root);
    const targets = async () => {
      const rows = JSON.parse(
        await ask("query", {
          sql: "SELECT source, resolved_path FROM imports ORDER BY source",
        }),
      ) as { source: string; resolved_path: string | null }[];
      return rows.map(({ resolved_path }) => resolved_path);
    };
    const DIST = "src/dist/d.ts";
    const GEN = "src/gen/g.ts";
    const SCSS = "src/x.scss";
    const write = (path: string) => writeProjectFiles(root, { [path]: "" });
    const remove = (path: string) =>
      rmSync(join(root, path), { recursive: true });

    expect(await targets()).toEqual([null, null, null]);
    for (let round = 0; round < 3; round++) {
      write(GEN);
      expect(await targets()).toEqual([null, GEN, null]);
      write(SCSS);
      expect(await targets()).toEqual([null, GEN, SCSS]);
      write(DIST);
      expect(await targets()).toEqual([DIST, GEN, SCSS]);
      remove("src/gen");
      expect(await targets()).toEqual([DIST, null, SCSS]);
      remove(SCSS);
      remove("src/dist");
      expect(await targets()).toEqual([null, null, null]);
    }
  }, 60_000);
});
