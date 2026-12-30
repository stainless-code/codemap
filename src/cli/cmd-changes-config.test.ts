import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ChangeFacts } from "../application/change-facts";
import {
  commitProjectFiles,
  gitRun,
  initGitRepository,
} from "../test-helpers/git-repo";
import { serverClients } from "../test-helpers/server-clients";
import type { Ask } from "../test-helpers/server-clients";
import { tempDirs } from "../test-helpers/temp-dirs";

const makeDir = tempDirs();
const { startMcp, startHttp } = serverClients();
const CLI = join(import.meta.dir, "..", "index.ts");
const JSON_FILE = ".codemap/config.json";
const TS_FILE = ".codemap/config.ts";

const jsonConfig = (config: object) => JSON.stringify(config);
const plainConfig = (config: object) =>
  `import { defineConfig } from "@stainless-code/codemap";\nexport default defineConfig(${JSON.stringify(config)});\n`;
const codeConfig = (config: object) =>
  `import { writeFileSync } from "node:fs";\nwriteFileSync(new URL("../ran", import.meta.url), "");\nexport default ${JSON.stringify(config)};\n`;

const old = { include: ["old/**"] };
const fresh = {
  include: ["fresh/**"],
  excludeDirNames: ["node_modules", "tmp"],
  boundaries: [{ name: "apart", from_glob: "old/**", to_glob: "fresh/**" }],
};

const unread = (whatCounts: string) =>
  `Codemap can't tell whether this change alters a setting.* run the config file.* ${whatCounts}`;
const BASE_COUNTS = unread("The version at the merge base counts.");

function project(base: Record<string, string>, head: Record<string, string>) {
  const root = makeDir("codemap-changes-config-");
  initGitRepository(root);
  commitProjectFiles(root, "base", {
    "old/a.ts": "export const inOld = 1;\n",
    "fresh/b.ts": "export const inFresh = 1;\n",
    ...base,
  });
  gitRun(root, "switch", "-q", "-c", "change");
  commitProjectFiles(root, "head", {
    "old/a.ts": "export const inOld = 2;\n",
    "fresh/b.ts": "export const inFresh = 2;\n",
    ...head,
  });
  return root;
}

const FILES = { sql: "SELECT path FROM files" };
const hasRun = (root: string) => existsSync(join(root, "ran"));

const changes = (root: string, ...args: string[]) =>
  changesFrom(root, root, ...args);

function changesFrom(cwd: string, root: string, ...args: string[]) {
  const { exitCode, stdout } = Bun.spawnSync(
    [process.execPath, CLI, "--root", root, ...args],
    { cwd, env: { ...process.env }, timeout: 20_000 },
  );
  return { code: exitCode, out: stdout.toString().trimEnd() };
}

const factsOf = (json: string) => {
  const { list, changed_settings, unknown } = JSON.parse(json) as ChangeFacts;
  return {
    names: list.map(({ name }) => name),
    changed_settings,
    unknown: unknown.settings,
  };
};

const askJson = (root: string, ...args: string[]) =>
  factsOf(changes(root, ...args, "changes", "--base", "main", "--json").out);

describe("codemap changes", () => {
  it.each([
    [
      "new next to a config.json",
      { [JSON_FILE]: jsonConfig(old) },
      { [TS_FILE]: codeConfig(fresh) },
      [],
    ],
    [
      "with autoIndex off at the merge base",
      { [JSON_FILE]: jsonConfig({ ...old, autoIndex: false }) },
      { [TS_FILE]: codeConfig(fresh) },
      [],
    ],
    [
      "code on both sides",
      { [TS_FILE]: 'export default { include: ["old"].map(String) };\n' },
      { [TS_FILE]: codeConfig(fresh) },
      [],
    ],
    [
      "named with --config",
      { "tools/map.ts": plainConfig(old) },
      { "tools/map.ts": codeConfig(fresh) },
      ["--config", "tools/map.ts"],
    ],
  ])(
    "doesn't run a config of the change, and takes the settings of the merge base: %s",
    (_, base, head, args) => {
      const root = project(base, head);
      expect(askJson(root, ...args)).toEqual({
        names: ["inOld"],
        changed_settings: null,
        unknown: expect.stringMatching(BASE_COUNTS),
      });
      const { out } = changes(root, ...args, "changes", "--base", "main");
      expect(out).toMatch(new RegExp(`### Unknown\n\n- \`${BASE_COUNTS}\`\n`));
      expect(hasRun(root)).toBe(false);
    },
  );

  it.each([
    ["config.json", { [JSON_FILE]: jsonConfig(fresh) }],
    ["config.ts with plain values", { [TS_FILE]: plainConfig(fresh) }],
    [
      "config.js with module.exports",
      { ".codemap/config.js": `module.exports = ${jsonConfig(fresh)};\n` },
    ],
  ])("uses and names the changed settings of a %s", (_, head) => {
    const root = project({ [JSON_FILE]: jsonConfig(old) }, head);
    const changed = ["include", "excludeDirNames", "boundaries"];
    expect(askJson(root)).toEqual({
      names: ["inFresh"],
      changed_settings: changed,
      unknown: null,
    });
    expect(changes(root, "changes", "--base", "main").out).toContain(
      "- Changed settings of Codemap: `include`, `excludeDirNames`, `boundaries`\n",
    );
  });

  it.each(["changes", "gate"])(
    "%s compares the settings the same way from another folder",
    (command) => {
      const root = project(
        { [JSON_FILE]: jsonConfig({ include: ["old"] }) },
        { [JSON_FILE]: jsonConfig({ include: ["old/**"] }) },
      );
      const args = [command, "--base", "main", "--json"];
      const { out } = changesFrom(tmpdir(), root, ...args);
      const { changed_settings, changes: ofGates } = JSON.parse(out);
      expect(changed_settings ?? ofGates.settings).toEqual([]);
    },
  );

  const putFolder = (path: string) => mkdirSync(path);
  const putPipe = (path: string) => {
    expect(spawnSync("mkfifo", [path]).status).toBe(0);
  };

  it.each([
    ["changes", "folder", putFolder],
    ["gate", "folder", putFolder],
    ...(process.platform === "win32"
      ? []
      : [
          ["changes", "pipe", putPipe] as const,
          ["gate", "pipe", putPipe] as const,
        ]),
  ])("%s says that the config.ts is a %s", (command, _, put) => {
    const root = project({}, {});
    mkdirSync(join(root, ".codemap"), { recursive: true });
    put(join(root, TS_FILE));
    const { code, out } = changes(root, command, "--base", "main", "--json");
    expect(code).toBe(1);
    expect(JSON.parse(out).error).toContain("isn't a regular file");
    expect(JSON.parse(out).error).toContain(join(".codemap", "config.ts"));
  });

  it("describes a change with an absurdly nested config.ts", () => {
    const deep = "[".repeat(20_000) + "]".repeat(20_000);
    const root = project(
      { [JSON_FILE]: jsonConfig(old) },
      { [TS_FILE]: `export default { include: ${deep} };\n` },
    );
    expect(askJson(root)).toEqual({
      names: ["inOld"],
      changed_settings: null,
      unknown: expect.stringMatching(BASE_COUNTS),
    });
    expect(changes(root, "gate", "--base", "main").code).toBe(0);
  });

  const NEEDS_PACKAGE =
    'import { words } from "not-there";\nexport default { include: words };\n';
  const cantBeUsed = /the config at the merge base \w{10} can't be used\. /;

  it("stops when it needs the config of the merge base and can't use it", () => {
    const root = project(
      { [TS_FILE]: NEEDS_PACKAGE },
      { [TS_FILE]: codeConfig(fresh) },
    );
    const { code, out } = changes(root, "changes", "--base", "main", "--json");
    expect(code).toBe(1);
    expect(JSON.parse(out).error).toMatch(cantBeUsed);
    expect(hasRun(root)).toBe(false);
  });

  it("still answers when the change replaces a config that can't be used", () => {
    const root = project(
      { [TS_FILE]: NEEDS_PACKAGE },
      { [TS_FILE]: plainConfig(fresh) },
    );
    const { names, changed_settings, unknown } = askJson(root);
    expect({ names, changed_settings }).toEqual({
      names: ["inFresh"],
      changed_settings: null,
    });
    expect(unknown).toMatch(cantBeUsed);
  });
});

describe.each<[string, (root: string) => Promise<Ask>]>([
  ["mcp", startMcp],
  ["http", startHttp],
])("a running codemap %s", (_, start) => {
  it("doesn't run a config of the change for changes and gate --base", async () => {
    const root = project(
      { [JSON_FILE]: jsonConfig(old) },
      { [TS_FILE]: codeConfig(old) },
    );
    gitRun(root, "switch", "-q", "main");
    const ask = await start(root);
    await ask("query", FILES);
    gitRun(root, "switch", "-q", "change");

    const answer = await ask("changes", { base: "main", format: "json" });
    expect(factsOf(answer)).toEqual({
      names: ["inOld"],
      changed_settings: null,
      unknown: expect.stringMatching(
        unread("The version that this server has loaded counts."),
      ),
    });
    expect(JSON.parse(await ask("gate", { base: "main" })).status).toBe("pass");
    expect(hasRun(root)).toBe(false);

    await ask("query", FILES);
    expect(hasRun(root)).toBe(true);
  }, 60_000);
});
