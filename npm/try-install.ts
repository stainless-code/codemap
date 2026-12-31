#!/usr/bin/env bun
/**
 * Installs the packed packages from a registry on this machine, as people will,
 * with each package manager that is there: into a project, for the whole machine,
 * and over 0.18.1 and back. Nothing is published.
 *
 *   bun npm/try-install.ts <out of npm/pack.ts>
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { startRegistry } from "./local-registry";
import { PACKAGE } from "./platforms";

const IS_WINDOWS = process.platform === "win32";
/** The last version in TypeScript. */
const BEFORE = "0.18.1";
const WORKS = "ok";

interface Manager {
  add: string[];
  start: string[];
  /** For the whole machine, below the folder `home`. */
  addGlobal: string[];
}

const MANAGERS: Record<string, Manager> = {
  npm: {
    add: ["install"],
    start: ["npx", "--no-install", "codemap"],
    addGlobal: ["install", "--global"],
  },
  pnpm: {
    add: ["add"],
    start: ["pnpm", "exec", "codemap"],
    addGlobal: ["add", "--global"],
  },
  yarn: {
    add: ["add"],
    start: ["yarn", "--silent", "codemap"],
    addGlobal: ["global", "add"],
  },
  bun: {
    add: ["add"],
    start: ["bun", "run", "codemap"],
    addGlobal: ["add", "--global"],
  },
};

type Environment = Record<string, string>;

async function run(command: string[], cwd: string, env: Environment) {
  // On Windows, npm and the others are scripts that only a shell can start.
  const shell = IS_WINDOWS ? ["cmd", "/c"] : [];
  const child = Bun.spawn([...shell, ...command], {
    cwd,
    env: { ...process.env, ...env },
    stdin: "ignore",
    stderr: "pipe",
    // Yarn 1 on Windows takes four minutes for the packages of the old version.
    timeout: 600_000,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    child.stdout.text(),
    child.stderr.text(),
    child.exited,
  ]);
  const said = `${stdout}${stderr}`.trim();
  if (exitCode !== 0) throw new Error(`${command.join(" ")}: ${said}`);
  return stdout.trim();
}

/** Everything of this trial stays below `home`. */
function environment(home: string, registry: string): Environment {
  const bins = [
    ...["npm", "yarn"].flatMap((name) => [
      join(home, name),
      join(home, name, "bin"),
    ]),
    join(home, "pnpm"),
    join(home, "pnpm", "bin"),
    join(home, "bun", "bin"),
  ];
  for (const folder of bins) mkdirSync(folder, { recursive: true });
  // Windows calls it `Path`, and would take the first of two.
  const names = Object.keys(process.env);
  const pathName = names.find((one) => one.toUpperCase() === "PATH") ?? "PATH";
  return {
    npm_config_registry: registry,
    npm_config_cache: join(home, "npm-cache"),
    npm_config_prefix: join(home, "npm"),
    pnpm_config_registry: registry,
    pnpm_config_store_dir: join(home, "pnpm-store"),
    PNPM_HOME: join(home, "pnpm"),
    YARN_REGISTRY: registry,
    YARN_CACHE_FOLDER: join(home, "yarn-cache"),
    YARN_PREFIX: join(home, "yarn"),
    YARN_GLOBAL_FOLDER: join(home, "yarn-global"),
    BUN_CONFIG_REGISTRY: registry,
    BUN_INSTALL: join(home, "bun"),
    BUN_INSTALL_CACHE_DIR: join(home, "bun-cache"),
    // Corepack would ask which version of yarn or pnpm to take.
    COREPACK_ENABLE_STRICT: "0",
    COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
    [pathName]: [...bins, process.env.PATH].join(delimiter),
  };
}

function expect(is: string, should: string) {
  if (is !== should) throw new Error(`it said ${is}, not ${should}`);
}

async function tryManager(
  name: string,
  work: string,
  registry: string,
  version: string,
) {
  const { add, start, addGlobal } = MANAGERS[name]!;
  const home = join(work, name);
  const env = environment(home, registry);
  const project = (folder: string) => {
    const path = join(home, folder);
    mkdirSync(join(path, "src"), { recursive: true });
    const manifest = { name: "try", version: "1.0.0", private: true };
    writeFileSync(join(path, "package.json"), JSON.stringify(manifest));
    writeFileSync(join(path, ".npmrc"), `registry=${registry}\n`);
    writeFileSync(join(path, "src/a.ts"), "export const a = 1;\n");
    writeFileSync(join(path, "src/b.ts"), 'import { a } from "./a";\na;\n');
    return path;
  };
  const trials: Record<string, () => Promise<void>> = {
    "in a project": async () => {
      const at = project("dependency");
      await run([name, ...add, `${PACKAGE}@next`], at, env);
      expect(await run([...start, "--version"], at, env), version);
    },
    "for the whole machine": async () => {
      const at = project("elsewhere");
      await run([name, ...addGlobal, `${PACKAGE}@next`], at, env);
      expect(await run(["codemap", "--version"], at, env), version);
    },
    [`over ${BEFORE} and back`]: async () => {
      const at = project("upgrade");
      await run([name, ...add, `${PACKAGE}@${BEFORE}`], at, env);
      await run([name, ...add, `${PACKAGE}@next`], at, env);
      expect(await run([...start, "--version"], at, env), version);
      await run([name, ...add, `${PACKAGE}@${BEFORE}`], at, env);
      if (programs(at).length > 0) {
        throw new Error(`left behind: ${programs(at).join(", ")}`);
      }
    },
  };
  // The only one that lets 0.18.1 build its SQLite without being asked.
  if (name === "npm") {
    trials["one project, there and back"] = async () => {
      const at = project("index");
      const files =
        "SELECT path FROM files WHERE language = 'ts' ORDER BY path";
      const ask = async (option: string) =>
        JSON.parse(
          await run([...start, "query", "--json", option, files], at, env),
        );
      const added: string[] = [];
      for (const one of [BEFORE, "next", BEFORE]) {
        await run([name, ...add, `${PACKAGE}@${one}`], at, env);
        if (added.length === 0) {
          expect(String((await ask("--save-baseline=kept")).row_count), "2");
        }
        const file = `src/new-${added.length}.ts`;
        writeFileSync(join(at, file), "export {};\n");
        added.push(file);
        const since = await ask("--baseline=kept");
        expect(
          JSON.stringify(since.added),
          JSON.stringify(added.map((path) => ({ path }))),
        );
      }
    };
  }

  const results: string[] = [];
  for (const [trial, attempt] of Object.entries(trials)) {
    const result = await attempt().then(
      () => WORKS,
      (error: Error) => error.message,
    );
    if (result !== WORKS) process.exitCode = 1;
    results.push(`${name}, ${trial}: ${result}`);
  }
  return results;
}

/** The packages of platforms in a project. */
function programs(project: string): string[] {
  const folder = join(project, "node_modules/@stainless-code");
  const names = existsSync(folder) ? readdirSync(folder) : [];
  return names.filter((name) => name.startsWith("codemap-"));
}

const out = process.argv[2];
if (!out) {
  console.error("usage: bun npm/try-install.ts <out of npm/pack.ts>");
  process.exit(1);
}
const work = mkdtempSync(join(tmpdir(), "codemap-try-"));
const { packed, server, url } = await startRegistry(out);
try {
  const { version } = packed.get(PACKAGE)!.manifest;
  const tried = Object.keys(MANAGERS).map(async (name) => {
    const isThere = await run([name, "--version"], work, {}).then(
      () => true,
      () => false,
    );
    const results = isThere
      ? await tryManager(name, work, url, version)
      : [`${name}: not on this machine`];
    for (const line of results) console.log(line);
  });
  await Promise.all(tried);
} finally {
  await server.stop(true);
  rmSync(work, { recursive: true, force: true });
}
