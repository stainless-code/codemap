import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, posix, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";

import { checkConfig, findConfigFile, loadConfigFile } from "../config";
import type { CodemapUserConfig, ConfigLocation, GateConfig } from "../config";
import { canonicalFsPath, isWithinProjectRoot } from "../path-containment";
import { RENAMED_RECIPES } from "../renames";
import { findGitTop } from "../repo-paths";
import { resolveTemplatesDir } from "../templates-path";
import { filesByProjectPath } from "./base-files";
import { readCommit, writeCommitFiles } from "./commit-files";
import { readConfigText, readConfigWithoutRunning } from "./config-text";
import type { GateSource } from "./gate-changes";
import { missingFilesMessage, runGit } from "./git-tree";
import { namePaths } from "./name-paths";
import { resolveBundledRecipesDir } from "./query-recipes";
import { loadAllRecipes } from "./recipes-loader";
import type { LoadedRecipes } from "./recipes-loader";
import { STATE_CONFIG_BASENAMES } from "./state-dir";

export interface GateSourceLocation extends ConfigLocation {
  root: string;
  overrides?: CodemapUserConfig | undefined;
}

export function loadGateRecipes(
  gates: readonly GateConfig[] = [],
  stateDir: string,
): LoadedRecipes {
  return loadAllRecipes({
    bundledDir: resolveBundledRecipesDir(),
    projectDir: join(stateDir, "recipes"),
    ids: new Set(gates.flatMap(({ recipe }) => recipe ?? [])),
  });
}

export async function readHeadSource(
  location: GateSourceLocation,
): Promise<GateSource | undefined> {
  const fromFile = await readConfigWithoutRunning(location);
  if (fromFile === undefined) return undefined;
  const config = { ...fromFile, ...location.overrides };
  return { config, recipes: loadGateRecipes(config.gates, location.stateDir) };
}

export function unusableBaseConfig(sha: string, error: unknown): string {
  const reason = error instanceof Error ? error.message : String(error);
  return `the config at the merge base ${sha.slice(0, 10)} can't be used. ${reason}`;
}

export async function readBaseSource(
  sha: string,
  location: GateSourceLocation,
): Promise<GateSource> {
  const top = findGitTop(location.root) ?? location.root;
  const stateDir = pathInTop(top, location.stateDir, "state directory");
  const configFile =
    location.configFile && pathInTop(top, location.configFile, "config file");
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "codemap-base-")));
  const copy = join(scratch, "base");
  const withoutCopyPath = (text: string) => text.replaceAll(copy + sep, "");
  let unwritten: string[] = [];
  const extract = (folder: string) => {
    mkdirSync(copy);
    const commit = readCommit(top, sha);
    const files = [...filesByProjectPath(commit, folder).values()];
    unwritten = writeCommitFiles(commit, files, copy).map(({ path }) => path);
  };

  try {
    let fromFile = await readCommittedConfig(top, sha, {
      stateDir,
      configFile,
    });
    const needsWholeCommit = fromFile === undefined;
    if (needsWholeCommit) {
      extract("");
      fromFile = await loadConfigFromCopy(scratch, sha, {
        root: join(copy, relative(top, location.root)),
        stateDir: join(copy, stateDir),
        configFile: configFile && join(copy, configFile),
      });
    }
    const config = { ...fromFile, ...location.overrides };
    const usesRecipes = config.gates?.some(({ recipe }) => recipe) === true;
    if (usesRecipes && !needsWholeCommit) extract(stateDir);
    const recipesDir = join(copy, stateDir, "recipes");
    if (location.overrides?.gates === undefined) {
      config.gates = config.gates?.map((gate) => withNewName(gate, recipesDir));
    }
    const loaded = loadGateRecipes(config.gates, join(copy, stateDir));
    const brokenProjectRecipes = new Map(
      [...loaded.brokenProjectRecipes].map(([id, error]) => [
        id,
        withoutCopyPath(error),
      ]),
    );
    return { config, recipes: { ...loaded, brokenProjectRecipes } };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const hint =
      unwritten.length === 0
        ? ""
        : `\nThe system doesn't allow writing ${namePaths(unwritten)} into that copy.`;
    throw new Error(withoutCopyPath(reason) + hint, { cause: error });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function withNewName(gate: GateConfig, projectRecipesDir: string): GateConfig {
  const { recipe = "" } = gate;
  const renamed = RENAMED_RECIPES.get(recipe);
  const isProjectRecipe = existsSync(join(projectRecipesDir, `${recipe}.sql`));
  return renamed && !isProjectRecipe ? { ...gate, recipe: renamed } : gate;
}

const WHERE_TO_SET = {
  "state directory": "`--state-dir` or CODEMAP_STATE_DIR",
  "config file": "`--config`",
};

function pathInTop(
  top: string,
  path: string,
  what: keyof typeof WHERE_TO_SET,
): string {
  const withLinkKept = join(canonicalFsPath(dirname(path)), basename(path));
  if (!isWithinProjectRoot(top, withLinkKept)) {
    throw new Error(
      `The ${what} must be inside the repository, because Codemap reads its version at the merge base from Git, but ${path} is outside of it. Name one inside with ${WHERE_TO_SET[what]}, or leave that setting out.`,
    );
  }
  return relative(top, withLinkKept).split(sep).join("/");
}

async function readCommittedConfig(
  top: string,
  sha: string,
  { stateDir, configFile }: ConfigLocation,
): Promise<CodemapUserConfig | undefined> {
  const git = (...args: string[]) => {
    const run = runGit(top, args);
    if (run.status !== 0) {
      throw new Error(
        missingFilesMessage(sha.slice(0, 10), run.stderr) ??
          `git ${args[0]} failed: ${run.stderr.trim()}`,
      );
    }
    return run.stdout;
  };
  const candidates =
    configFile === undefined
      ? STATE_CONFIG_BASENAMES.map((name) => posix.join(stateDir, name))
      : [configFile];
  const paths = [stateDir || ".", ...(configFile ? [configFile] : [])];
  const entries = git("ls-tree", "-r", "-z", sha, "--", ...paths)
    .split("\0")
    .map((entry) => entry.split("\t"));
  const hasLink = entries.some(([meta]) => meta!.startsWith("120000 "));
  if (hasLink) return undefined;
  const committed = new Set(entries.map(([, path]) => path));
  const file = candidates.find((path) => committed.has(path));
  if (file === undefined) return {};
  const exported = readConfigText(
    file,
    git("cat-file", "blob", `${sha}:${file}`),
  );
  return exported === undefined
    ? undefined
    : checkConfig({ file, baseCommit: sha }, exported);
}

async function loadConfigFromCopy(
  scratch: string,
  sha: string,
  copy: ConfigLocation & { root: string },
): Promise<CodemapUserConfig> {
  refuseLinksOut(join(scratch, "base"), copy);
  const file = findConfigFile(copy);
  if (file === undefined) return {};
  if (file.endsWith(".json")) return loadConfigFile(file, sha);
  linkOwnPackage(scratch);
  return checkConfig(
    { file, baseCommit: sha },
    runConfigFile(file, scratch, copy.root),
  );
}

function refuseLinksOut(
  copyDir: string,
  { stateDir, configFile }: ConfigLocation,
): void {
  const inStateDir = existsSync(stateDir)
    ? readdirSync(stateDir, { recursive: true, encoding: "utf8" })
    : [];
  const paths = [stateDir, ...inStateDir.map((path) => join(stateDir, path))];
  if (configFile !== undefined) paths.push(configFile);
  for (const path of paths) {
    if (lstatSync(path, { throwIfNoEntry: false }) === undefined) continue;
    if (existsSync(path) && isWithinProjectRoot(copyDir, realpathSync(path))) {
      continue;
    }
    throw new Error(
      `${path} is a link that leads out of the repository, or to a file that isn't in this commit.`,
    );
  }
}

const OWN_PACKAGE = "@stainless-code/codemap";

function linkOwnPackage(dir: string): void {
  const link = join(dir, "node_modules", ...OWN_PACKAGE.split("/"));
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync(dirname(resolveTemplatesDir()), link, "junction");
}

function runConfigFile(file: string, scratch: string, cwd: string): unknown {
  const script = join(scratch, "read-config.mjs");
  const answerFile = join(scratch, "config.json");
  writeFileSync(
    script,
    `import { writeFileSync } from "node:fs";
let answer;
try {
  const { default: exported } = await import(${JSON.stringify(pathToFileURL(file).href)});
  answer = { config: typeof exported === "function" ? await exported() : exported };
} catch (error) {
  answer = { error: String(error?.message ?? error) };
}
writeFileSync(${JSON.stringify(answerFile)}, JSON.stringify(answer));
`,
  );
  const run = spawnSync(process.execPath, [script], { cwd, encoding: "utf8" });
  const answer: { config?: unknown; error?: string } = existsSync(answerFile)
    ? JSON.parse(readFileSync(answerFile, "utf8"))
    : { error: run.stderr.trim() || `It ended with code ${run.status}.` };
  if (answer.error === undefined) return answer.config;
  throw new Error(
    `${answer.error}\nIt runs on a copy of that commit. There it can import files of the repository, the modules built into Node, and ${OWN_PACKAGE}, but no installed package.`,
  );
}
