import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { removeTree } from "../test-helpers/remove-tree";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

installCodemapTestTeardown();

import { resolveCodemapConfig } from "../config";
import { closeDb, openDb } from "../db";
import * as lazyPackages from "../lazy-packages";
import { configureResolver } from "../resolver";
import {
  getCodemapConfig,
  getExcludeDirNames,
  getProjectRoot,
  getTsconfigPath,
  initCodemap,
} from "../runtime";
import { queryRows } from "./index-engine";
import { createNativeBackend } from "./native-watch-backend";
import { readFreshLookup } from "./query-freshness";
import type { WatchBackend } from "./watcher";
import {
  catchUpWithDisk,
  createPrimeIndex,
  createReindexOnChange,
  createWatchIgnore,
  DEFAULT_RECIPES_WATCH_PREFIX,
  getWatchSyncState,
  isWatchActive,
  runWatchLoop,
} from "./watcher";

const isNative = process.platform === "darwin" || process.platform === "win32";

let root: string;
let batches: string[][];
let watching: ReturnType<typeof runWatchLoop> | undefined;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "codemap-watch-")));
  batches = [];
  write("src/a.ts", "export const a = 1;\n");
  write("src/lib/b.ts", "export const b = 1;\n");
  write("src/lib/deep/c.ts", "export const c = 1;\n");
});

afterEach(async () => {
  await watching?.stop();
  watching = undefined;
  await removeTree(root);
});

const at = (path: string) => join(root, path);

function write(path: string, text: string): void {
  mkdirSync(join(at(path), ".."), { recursive: true });
  writeFileSync(at(path), text);
}

function git(...args: string[]): void {
  const run = spawnSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
    { cwd: root, encoding: "utf8" },
  );
  if (run.status !== 0) throw new Error(run.stderr);
}

async function start(
  opts: { config?: object; backend?: WatchBackend } = {},
): Promise<void> {
  initCodemap(resolveCodemapConfig(root, opts.config ?? {}));
  configureResolver(getProjectRoot(), getTsconfigPath());
  const reindex = createReindexOnChange({ quiet: true });
  watching = runWatchLoop({
    root,
    excludeDirNames: getExcludeDirNames(),
    excludeTrackedDirNames: getCodemapConfig().excludeTrackedDirNames,
    include: getCodemapConfig().include,
    debounceMs: 100,
    onPrime: createPrimeIndex({ quiet: true }),
    onChange: async (paths) => {
      batches.push([...paths].sort());
      await reindex(paths);
    },
    ...(opts.backend ? { backend: opts.backend } : {}),
  });
  await watching.ready;
  // macOS also reports changes from just before the start, and chokidar none
  // before it has read the tree.
  await settled();
  batches = [];
}

/** Wait until the watcher has been idle for longer than all its delays. */
async function settled(): Promise<void> {
  await catchUpWithDisk();
  let quietSince = Date.now();
  let seen = batches.length;
  while (Date.now() - quietSince < 550) {
    await Bun.sleep(20);
    const { pending_paths, reindex_in_flight } = getWatchSyncState();
    if (batches.length > seen || pending_paths > 0 || reindex_in_flight) {
      quietSince = Date.now();
      seen = batches.length;
    }
  }
}

// External: macOS reports the root folder itself under its own name. Windows can
// report a change without a name: then the whole project ("") is checked.
function needlessChanges(): string[] {
  const harmless = [basename(root)];
  if (process.platform === "win32") harmless.push("");
  return batches.flat().filter((path) => !harmless.includes(path));
}

function indexed(): Record<string, string> {
  const db = openDb();
  try {
    const rows = db
      .query<{ path: string; names: string | null }>(
        "SELECT path, (SELECT group_concat(name) FROM (SELECT name FROM symbols WHERE file_path = path ORDER BY id)) AS names FROM files ORDER BY path",
      )
      .all();
    return Object.fromEntries(rows.map((row) => [row.path, row.names ?? ""]));
  } finally {
    closeDb(db);
  }
}

const START = {
  "src/a.ts": "a",
  "src/lib/b.ts": "b",
  "src/lib/deep/c.ts": "c",
};

/**
 * chokidar reports what is gone at once, and a new file 200 ms later, when it
 * is complete. A busy system can also deliver one change in two parts.
 */
const MOST_BATCHES = 2;

describe("changes on disk reach the index in one or two batches", () => {
  it.each<[string, () => void, Record<string, string>]>([
    [
      "a new file",
      () => write("src/n.ts", "export const n = 1;\n"),
      { ...START, "src/n.ts": "n" },
    ],
    [
      "a new file in new folders",
      () => write("src/x/y/n.ts", "export const n = 1;\n"),
      { ...START, "src/x/y/n.ts": "n" },
    ],
    [
      "a changed file",
      () => write("src/a.ts", "export const changed = 1;\n"),
      { ...START, "src/a.ts": "changed" },
    ],
    [
      "a file saved through a temporary one",
      () => {
        write("src/a.ts.tmp.123", "export const saved = 1;\n");
        renameSync(at("src/a.ts.tmp.123"), at("src/a.ts"));
      },
      { ...START, "src/a.ts": "saved" },
    ],
    [
      "a deleted file",
      () => rmSync(at("src/a.ts")),
      { "src/lib/b.ts": "b", "src/lib/deep/c.ts": "c" },
    ],
    [
      "a renamed file",
      () => renameSync(at("src/a.ts"), at("src/z.ts")),
      { "src/lib/b.ts": "b", "src/lib/deep/c.ts": "c", "src/z.ts": "a" },
    ],
    [
      "a moved folder",
      () => renameSync(at("src/lib"), at("moved")),
      { "moved/b.ts": "b", "moved/deep/c.ts": "c", "src/a.ts": "a" },
    ],
    [
      "a deleted folder",
      () => rmSync(at("src/lib"), { recursive: true }),
      { "src/a.ts": "a" },
    ],
    [
      "a folder that replaces another one",
      () => {
        write("new/only.ts", "export const only = 1;\n");
        renameSync(at("src/lib"), at("node_modules"));
        renameSync(at("new"), at("src/lib"));
      },
      { "src/a.ts": "a", "src/lib/only.ts": "only" },
    ],
  ])(
    "%s",
    async (_name, change, expected) => {
      await start();
      expect(indexed()).toEqual(START);
      change();
      await settled();
      expect(indexed()).toEqual(expected);
      expect(batches.length).toBeLessThanOrEqual(MOST_BATCHES);
    },
    20_000,
  );

  it("a branch switch", async () => {
    write(".gitignore", ".codemap/\n");
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-qm", "one");
    git("checkout", "-qb", "other");
    write("src/a.ts", "export const other = 1;\n");
    rmSync(at("src/lib"), { recursive: true });
    write("src/more.ts", "export const more = 1;\n");
    git("add", "-A");
    git("commit", "-qm", "two");
    await start();
    git("checkout", "-q", "main");
    await settled();
    expect(indexed()).toEqual(START);
    expect(batches.length).toBeLessThanOrEqual(MOST_BATCHES);
  }, 20_000);

  it("a file that is still being written is read once it is complete", async () => {
    await start();
    const file = openSync(at("src/slow.ts"), "w");
    for (let i = 0; i < 8; i++) {
      writeSync(file, `export const s${i} = 1;\n`);
      await Bun.sleep(80);
    }
    expect(batches).toEqual([]);
    closeSync(file);
    await settled();
    expect(indexed()["src/slow.ts"]).toBe("s0,s1,s2,s3,s4,s5,s6,s7");
    expect(batches).toEqual([["src/slow.ts"]]);
  }, 20_000);

  it("more files than one targeted run takes", async () => {
    await start();
    for (let i = 0; i < 700; i++) {
      write(`src/many/m${i}.ts`, `export const m${i} = 1;\n`);
    }
    await settled();
    expect(Object.keys(indexed())).toHaveLength(703);
  }, 30_000);
});

describe("changes that need no work", () => {
  it("ignored folders, .git, the state folder and temporary files", async () => {
    git("init", "-q");
    write("node_modules/pkg/old.js", "1");
    write("generated/old.ts", "1");
    await start({
      config: { excludeDirNames: ["node_modules", ".git", "generated"] },
    });
    for (let i = 0; i < 300; i++) {
      write(`node_modules/pkg/lib${i}/index.js`, "1");
      write(`generated/deep/g${i}.ts`, "1");
    }
    renameSync(at("node_modules/pkg"), at("node_modules/pkg2"));
    rmSync(at("generated/deep"), { recursive: true });
    write(".codemap/something.ts", "1");
    git("add", "src");
    write("README.txt", "1");
    await settled();
    expect(needlessChanges()).toEqual([]);
    expect(indexed()).toMatchObject(START);
    const ignored = /^(?:node_modules|generated)\//;
    expect(Object.keys(indexed()).filter((path) => ignored.test(path))).toEqual(
      [],
    );
  }, 20_000);

  it("looks into the recipes of the state folder", () => {
    const isIgnored = createWatchIgnore(
      new Set(["dist"]),
      DEFAULT_RECIPES_WATCH_PREFIX,
    );
    const paths = [
      "src/a.ts",
      ".codemap",
      ".codemap/recipes",
      ".codemap/recipes/mine.sql",
      ".codemap/index.db-wal",
      ".codemap/recipes-old/mine.sql",
      "packages/x/node_modules",
      "packages/x/dist/a.js",
      ".git/index",
      ".github/x.ts",
    ];
    expect(paths.filter(isIgnored)).toEqual([
      ".codemap/index.db-wal",
      ".codemap/recipes-old/mine.sql",
      "packages/x/node_modules",
      "packages/x/dist/a.js",
      ".git/index",
    ]);
  });
});

describe("files that Git ignores", () => {
  function repository(ignore = "generated/\n"): void {
    write(".gitignore", `.codemap/\n${ignore}`);
    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "one");
  }

  const after = async (change: () => void) => {
    change();
    await settled();
    return indexed();
  };

  it("stay out of the index when they are new or change", async () => {
    repository();
    write("generated/old.ts", "export const old = 1;\n");
    await start();
    expect(
      await after(() => {
        write("generated/old.ts", "export const changed = 1;\n");
        write("generated/deep/client.ts", "export const client = 1;\n");
        write("src/n.ts", "export const n = 1;\n");
      }),
    ).toEqual({ ...START, "src/n.ts": "n" });
    expect(
      await after(() => renameSync(at("generated"), at("src/out"))),
    ).toEqual({
      ...START,
      "src/n.ts": "n",
      "src/out/deep/client.ts": "client",
      "src/out/old.ts": "changed",
    });
    expect(
      await after(() => renameSync(at("src/out"), at("generated"))),
    ).toEqual({ ...START, "src/n.ts": "n" });
  }, 30_000);

  it("leave out what another repository inside the project holds", async () => {
    repository();
    await start();
    expect(
      await after(() => {
        git("init", "-q", "packages/lib");
        write("packages/lib/v.ts", "export const v = 1;\n");
        write("src/caf\u00e9.ts".normalize("NFD"), "export const c = 1;\n");
      }),
    ).toEqual({ ...START, ["src/caf\u00e9.ts".normalize("NFD")]: "c" });
  }, 20_000);

  it("do not stop the other files when Git can't list them", async () => {
    repository();
    await start();
    const stderr = spyOn(console, "error").mockImplementation(() => {});
    try {
      writeFileSync(at(".git/index"), "broken");
      expect(
        await after(() => {
          write("src/a.ts", "export const changed = 1;\n");
          write("src/n.ts", "export const n = 1;\n");
        }),
      ).toEqual({ ...START, "src/a.ts": "changed" });
      expect(String(stderr.mock.calls[0]?.[0])).toStartWith(
        "codemap watch: new files are not indexed yet: git ls-files failed:",
      );
    } finally {
      stderr.mockRestore();
    }
  }, 20_000);

  it("are indexed all the same when Git tracks them", async () => {
    repository();
    write("generated/kept.ts", "export const kept = 1;\n");
    git("add", "-f", "generated/kept.ts");
    await start();
    expect(
      await after(() =>
        write("generated/kept.ts", "export const changed = 1;\n"),
      ),
    ).toEqual({ ...START, "generated/kept.ts": "changed" });
  }, 20_000);

  it("are found in a folder called build once Git tracks them", async () => {
    write("src/build/b.ts", "export const built = 1;\n");
    repository();
    write("src/build/out.ts", "export const out = 1;\n");
    await start();
    const all = { ...START, "src/build/b.ts": "built" };
    expect(indexed()).toEqual(all);

    const edited = { ...all, "src/build/b.ts": "edited" };
    expect(
      await after(() => write("src/build/b.ts", "export const edited = 1;\n")),
    ).toEqual(edited);

    batches = [];
    expect(
      await after(() => {
        write("src/build/new.ts", "export const fresh = 1;\n");
        write("dist/first.ts", "export const first = 1;\n");
      }),
    ).toEqual(edited);
    expect(batches).toEqual([]);

    const added = {
      ...edited,
      "dist/first.ts": "first",
      "src/build/new.ts": "fresh",
    };
    expect(
      await after(() => git("add", "src/build/new.ts", "dist/first.ts")),
    ).toEqual(added);
    batches = [];
    git("commit", "-qm", "two");
    await settled();
    expect(needlessChanges()).toEqual([]);
    expect(
      await after(() => write("dist/first.ts", "export const second = 1;\n")),
    ).toEqual({ ...added, "dist/first.ts": "second" });

    expect(
      await after(() => git("rm", "-q", "--cached", "src/build/b.ts")),
    ).toEqual({
      ...START,
      "dist/first.ts": "second",
      "src/build/new.ts": "fresh",
    });
  }, 30_000);

  it("start no run of their own, however many change", async () => {
    repository();
    await start();
    const stderr = spyOn(console, "error").mockImplementation(() => {});
    const reindex = createReindexOnChange({ quiet: false });
    try {
      const paths = new Set<string>();
      for (let i = 0; i < 200; i++) {
        write(`generated/g${i}.ts`, `export const g${i} = 1;\n`);
        paths.add(`generated/g${i}.ts`);
        paths.add(`generated/gone${i}.ts`);
      }
      await reindex(paths);
      expect(stderr.mock.calls).toEqual([]);
    } finally {
      stderr.mockRestore();
    }
    await settled();
    expect(indexed()).toEqual(START);
  }, 30_000);

  it.each<[string, string]>([
    [".gitignore", "out/"],
    ["src/.gitignore", "out/"],
    [".git/info/exclude", "out/"],
  ])(
    "follow a change of %s in both directions",
    async (rules, pattern) => {
      repository("");
      write("src/out/o.ts", "export const o = 1;\n");
      await start();
      const all = { ...START, "src/out/o.ts": "o" };
      expect(indexed()).toEqual(all);
      const before = rules === ".gitignore" ? ".codemap/\n" : "";
      expect(await after(() => write(rules, `${before}${pattern}\n`))).toEqual(
        START,
      );
      expect(await after(() => write(rules, before))).toEqual(all);
    },
    30_000,
  );

  it("follow the .gitignore above a project in a subfolder", async () => {
    const repo = root;
    write(".gitignore", ".codemap/\n");
    write("app/src/a.ts", "export const a = 1;\n");
    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "one");
    root = join(repo, "app");
    try {
      await start();
      expect(
        await after(() =>
          writeFileSync(join(repo, ".gitignore"), ".codemap/\nout/\n"),
        ),
      ).toEqual({ "src/a.ts": "a" });
      expect(
        await after(() => write("out/o.ts", "export const o = 1;\n")),
      ).toEqual({ "src/a.ts": "a" });
      expect(
        await after(() =>
          writeFileSync(join(repo, ".gitignore"), ".codemap/\n"),
        ),
      ).toEqual({ "out/o.ts": "o", "src/a.ts": "a" });
    } finally {
      await watching?.stop();
      watching = undefined;
      root = repo;
    }
  }, 30_000);

  it("are indexed in a project without Git", async () => {
    write(".gitignore", "generated/\n");
    await start();
    expect(
      await after(() => write("generated/g.ts", "export const g = 1;\n")),
    ).toEqual({ ...START, "generated/g.ts": "g" });
  }, 20_000);
});

describe("on Linux", () => {
  it.skipIf(process.platform === "win32").each(["0", "1"])(
    "indexes changes with CHOKIDAR_USEPOLLING=%s",
    async (polling) => {
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
      const before = process.env.CHOKIDAR_USEPOLLING;
      process.env.CHOKIDAR_USEPOLLING = polling;
      Object.defineProperty(process, "platform", { value: "linux" });
      try {
        await start();
      } finally {
        Object.defineProperty(process, "platform", platform);
        if (before === undefined) delete process.env.CHOKIDAR_USEPOLLING;
        else process.env.CHOKIDAR_USEPOLLING = before;
      }
      write("src/a.ts", "export const changed = 1;\n");
      write("src/n.ts", "export const n = 1;\n");
      await settled();
      expect(indexed()).toEqual({
        ...START,
        "src/a.ts": "changed",
        "src/n.ts": "n",
      });
    },
    20_000,
  );
});

describe("an import of a file that the watcher doesn't report", () => {
  const target = () => {
    const db = openDb();
    try {
      return db
        .query<{ resolved_path: string | null }>(
          "SELECT resolved_path FROM imports WHERE file_path = 'src/user.ts'",
        )
        .get()?.resolved_path;
    } finally {
      closeDb(db);
    }
  };
  const use = 'import { g } from "../gen/g";\nexport const user = g;\n';

  it("leads there once the file is there, and nowhere once it is gone", async () => {
    Bun.spawnSync(["git", "init", "-q"], { cwd: root });
    write(".gitignore", ".codemap/\ngen/\n");
    await start();
    write("src/user.ts", use);
    await settled();
    expect(target()).toBeNull();

    write("gen/g.ts", "export const g = 1;\n");
    await settled();
    expect(target()).toBe("gen/g.ts");

    rmSync(at("gen"), { recursive: true });
    await settled();
    expect(target()).toBeNull();
  }, 20_000);

  it("reads no indexed file again when others come, and does nothing when they change", async () => {
    write("src/user.ts", use);
    write("gen/g.png", "");
    await start({ config: { excludeDirNames: ["gen"] } });
    for (let i = 0; i < 20; i++) write(`gen/${i}.png`, "");
    await settled();
    expect(new Set(needlessChanges())).toEqual(new Set(["./"]));

    batches = [];
    write("gen/0.png", "changed");
    await settled();
    expect(needlessChanges()).toEqual([]);
  }, 20_000);
});

it("a lookup right after a change above the project gives the new answer", async () => {
  const folder = root;
  write("app/src/a.ts", "export const a = 1;\n");
  write("app/src/b.ts", "export const b = 1;\n");
  write("app/src/user.ts", 'import * as x from "@x";\nx;\n');
  write("app/tsconfig.json", '{"extends":"../base.json"}');
  const pointTo = (file: string) =>
    writeFileSync(
      join(folder, "base.json"),
      JSON.stringify({ compilerOptions: { paths: { "@x": [file] } } }),
    );
  pointTo("./app/src/a.ts");
  root = join(folder, "app");
  const lookup = () =>
    readFreshLookup("impact", () =>
      queryRows("SELECT to_path FROM dependencies"),
    );
  try {
    await start();
    expect(await lookup()).toEqual([{ to_path: "src/a.ts" }]);
    pointTo("./app/src/b.ts");
    expect(await lookup()).toEqual([{ to_path: "src/b.ts" }]);
    pointTo("./app/src/a.ts");
    expect(await lookup()).toEqual([{ to_path: "src/a.ts" }]);
  } finally {
    await watching?.stop();
    watching = undefined;
    root = folder;
  }
}, 30_000);

describe("include", () => {
  it("is what a server watches, too", async () => {
    write(".codemap/config.json", '{"include":["src/**/*.ts","src/**/*.vue"]}');
    const cli = join(import.meta.dir, "../index.ts");
    const run = (...args: string[]) => [process.execPath, cli, ...args];
    expect(Bun.spawnSync(run("--full", "--root", root)).exitCode).toBe(0);
    const probe = Bun.serve({ port: 0, fetch: () => new Response() });
    const port = String(probe.port);
    await probe.stop(true);
    const server = Bun.spawn(run("serve", "--port", port, "--root", root), {
      stderr: "pipe",
    });
    try {
      let log = "";
      void (async () => {
        for await (const chunk of server.stderr) {
          log += new TextDecoder().decode(chunk);
        }
      })();
      const logged = async (text: string) => {
        const deadline = Date.now() + 10_000;
        while (!log.includes(text) && Date.now() < deadline) {
          await Bun.sleep(50);
        }
        expect(log).toContain(text);
      };
      await logged("(watch: on)");
      await fetch(`http://127.0.0.1:${port}/tool/show`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "a" }),
      });
      await logged("prime catch-up");
      write("lib/o.ts", "export const outside = 1;\n");
      write("src/page.vue", "<template />\n");
      initCodemap(resolveCodemapConfig(root, {}));
      const paths = () => Object.keys(indexed());
      const deadline = Date.now() + 10_000;
      while (!paths().includes("src/page.vue") && Date.now() < deadline) {
        await Bun.sleep(100);
      }
      expect(paths()).toEqual([...Object.keys(START), "src/page.vue"].sort());
    } finally {
      server.kill();
      await server.exited;
    }
  }, 30_000);

  it.each<[string, string[]]>([
    ["file extensions only", ["**/*.ts", "**/*.vue"]],
    ["folders", ["src/**/*.ts", "src/**/*.vue"]],
  ])(
    "with %s decides which new files are indexed",
    async (_name, include) => {
      await start({ config: { include } });
      write("src/n.ts", "export const n = 1;\n");
      write("src/page.vue", "<template />\n");
      write("src/style.css", ".a {}\n");
      write("lib/b.ts", "export const outside = 1;\n");
      await settled();
      const outside = include[0] === "**/*.ts" ? ["lib/b.ts"] : [];
      expect(Object.keys(indexed())).toEqual(
        [...outside, ...Object.keys(START), "src/n.ts", "src/page.vue"].sort(),
      );
    },
    20_000,
  );

  it("takes documents and data by default", async () => {
    await start();
    write("README.md", "# Title\n");
    write("data.json", "{}\n");
    await settled();
    expect(Object.keys(indexed())).toEqual(
      ["README.md", "data.json", ...Object.keys(START)].sort(),
    );
  }, 20_000);
});

describe("a watcher that can't see every change", () => {
  function fakeBackend() {
    let events: Parameters<WatchBackend["start"]>[0];
    return {
      start: (opts: typeof events) => void (events = opts),
      stop: async () => {},
      loseEvents: () => events.onEvent("tree", root),
      fail: (message: string) => events.onError(new Error(message)),
    };
  }

  it("checks the whole project, and says why only once", async () => {
    const backend = fakeBackend();
    await start({ backend });
    const stderr = spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const name of ["one", "two"]) {
        write(`src/${name}.ts`, `export const ${name} = 1;\n`);
        rmSync(at("src/a.ts"), { force: true });
        backend.loseEvents();
        await settled();
      }
      expect(indexed()).toEqual({
        "src/lib/b.ts": "b",
        "src/lib/deep/c.ts": "c",
        "src/one.ts": "one",
        "src/two.ts": "two",
      });
      expect(stderr.mock.calls).toEqual([
        [
          "codemap watch: the system may not have reported every change, so codemap checks the whole project.",
        ],
      ]);
    } finally {
      stderr.mockRestore();
    }
  }, 20_000);

  it("doesn't decide how old an answer is", async () => {
    await start({ backend: fakeBackend() });
    expect(isWatchActive()).toBe(true);
    write("src/a.ts", "export const unseen = 1;\n");
    expect(await readFreshLookup("show", () => indexed()["src/a.ts"])).toBe(
      "unseen",
    );
  });

  it("says once that it failed, and never claims to be active again", async () => {
    const backend = fakeBackend();
    const stderr = spyOn(console, "error").mockImplementation(() => {});
    try {
      const failing: WatchBackend = {
        ...backend,
        start(opts) {
          backend.start(opts);
          for (let i = 0; i < 3; i++) backend.fail("EMFILE");
        },
      };
      await start({ backend: failing });
      expect(isWatchActive()).toBe(false);
      expect(stderr.mock.calls).toHaveLength(1);
      expect(String(stderr.mock.calls[0]![0])).toContain(
        "the file watcher failed: EMFILE.",
      );
    } finally {
      stderr.mockRestore();
    }
  });
});

describe.skipIf(!isNative)("the native backend", () => {
  function events(lossyBurstEvents?: number, folder = root) {
    const seen: string[] = [];
    const errors: string[] = [];
    const backend = createNativeBackend(() => false, lossyBurstEvents);
    backend.start({
      root: folder,
      onSeen: () => {},
      onEvent: (kind, path) => seen.push(`${kind} ${path}`),
      onError: (error) => errors.push(error.message),
    });
    return { backend, seen, errors };
  }

  it("asks for a whole check after a burst in which events can get lost", async () => {
    const { backend, seen } = events(100);
    try {
      await Bun.sleep(100);
      appendFileSync(at("src/a.ts"), "//\n");
      await Bun.sleep(1500);
      expect(seen).not.toContain(`tree ${root}`);
      for (let i = 0; i < 200; i++) write(`src/m${i}.ts`, "1");
      // Queries write to the state folder all the time.
      for (let i = 0; i < 25; i++) {
        write("src/a.ts", String(i));
        await Bun.sleep(100);
      }
      expect(seen.filter((event) => event === `tree ${root}`)).toHaveLength(1);
    } finally {
      await backend.stop();
    }
  }, 10_000);

  it("reports a folder it can't watch as a failure", () => {
    const { errors } = events(undefined, at("missing"));
    expect(errors).toHaveLength(1);
  });

  it.skipIf(process.platform !== "darwin")(
    "opens no file per watched file",
    async () => {
      for (let i = 0; i < 400; i++) write(`src/many/m${i}.ts`, "1");
      const openFiles = () => readdirSync("/dev/fd").length;
      const before = openFiles();
      const { backend } = events();
      await Bun.sleep(500);
      const during = openFiles();
      await backend.stop();
      expect(during - before).toBeLessThan(20);
    },
  );
});

describe("an update that fails", () => {
  it("makes lookups look for themselves until the index is complete again", async () => {
    await start();
    const lookup = () => readFreshLookup("show", () => indexed()["src/a.ts"]);
    const stderr = spyOn(console, "error").mockImplementation(() => {});
    const parser = spyOn(lazyPackages, "oxcParser").mockImplementation(() => {
      throw new lazyPackages.PackageLoadError("no oxc-parser");
    });
    try {
      write("src/a.ts", "export const changed = 1;\n");
      await settled();
      expect(isWatchActive()).toBe(false);
      const message = await lookup().catch((error: Error) => error.message);
      expect(message).toBe("The index was not updated. no oxc-parser");
      expect(indexed()).toEqual(START);
    } finally {
      parser.mockRestore();
      stderr.mockRestore();
    }
    expect(await lookup()).toBe("changed");
    write("src/lib/b.ts", "export const b2 = 1;\n");
    await settled();
    expect(isWatchActive()).toBe(true);
    expect(indexed()).toMatchObject({ "src/lib/b.ts": "b2" });
  }, 30_000);
});
