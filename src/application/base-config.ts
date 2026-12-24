import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

import { resolveAgentsTemplateDir } from "../agents-template-path";
import { loadConfigFile, validateExportedConfig } from "../config";
import type { CodemapUserConfig, ConfigLocation } from "../config";
import { gitSpawnEnv } from "../git-env";
import { canonicalFsPath, isWithinProjectRoot } from "../path-containment";
import { findGitTop } from "../repo-paths";
import { extractCommitFiles } from "./audit-snapshot";
import { readConfigText } from "./config-text";

type BaseCopy = ReturnType<typeof createBaseCopy>;

export function createBaseCopy(sha: string, root: string, scratch: string) {
  const top = findGitTop(root) ?? root;
  const copyDir = join(scratch, "base");
  const pathInTop = (path: string): string | undefined => {
    const withLinkKept = join(canonicalFsPath(dirname(path)), basename(path));
    return isWithinProjectRoot(top, withLinkKept)
      ? relative(top, withLinkKept).split(sep).join("/")
      : undefined;
  };
  const extract = (prefixSegments: string[]): void => {
    mkdirSync(copyDir, { recursive: true });
    const error = extractCommitFiles({
      gitTop: top,
      sha,
      prefixSegments,
      withJsonOutsidePrefix: false,
      destRoot: copyDir,
      indexPath: join(scratch, "index"),
    });
    if (error !== null) throw new Error(error.replace(/^codemap audit: /, ""));
  };

  return {
    scratch,
    pathOf(path: string): string {
      const inTop = pathInTop(path);
      return inTop === undefined ? path : join(copyDir, inTop);
    },
    withoutCopyPath: (text: string) => text.replaceAll(copyDir + sep, ""),
    extractAll: () => extract([]),
    extractConfig(location: ConfigLocation): void {
      const stateDir = pathInTop(location.stateDir);
      const configFile = location.configFile && pathInTop(location.configFile);
      const paths = [stateDir, configFile].filter((path) => path !== undefined);
      const entries = listCommitFiles(top, sha, paths);
      if (entries.length === 0) return;
      const hasLink = entries.some((entry) => entry.startsWith("120000 "));
      const isStateDirEnough = stateDir && configFile === undefined && !hasLink;
      extract(isStateDirEnough ? stateDir.split("/") : []);
    },
  };
}

function listCommitFiles(top: string, sha: string, paths: string[]): string[] {
  if (paths.length === 0) return [];
  const { status, stdout, stderr } = spawnSync(
    "git",
    ["ls-tree", "-r", "-z", sha, "--", ...paths.map((path) => path || ".")],
    { cwd: top, encoding: "utf8", env: gitSpawnEnv(top) },
  );
  if (status !== 0) throw new Error(`git ls-tree failed: ${stderr.trim()}`);
  return stdout.split("\0").filter(Boolean);
}

export function readWithoutRunning(
  file: string,
): Promise<CodemapUserConfig | undefined> {
  return file.endsWith(".json") ? loadConfigFile(file) : readConfigText(file);
}

export async function readBaseConfig(
  file: string,
  root: string,
  copy: BaseCopy,
): Promise<CodemapUserConfig> {
  const config = await readWithoutRunning(file);
  if (config !== undefined) return config;
  copy.extractAll();
  linkOwnPackage(copy.scratch);
  const cwd = copy.pathOf(root);
  mkdirSync(cwd, { recursive: true });
  return validateExportedConfig(file, runConfigFile(file, copy.scratch, cwd));
}

const OWN_PACKAGE = "@stainless-code/codemap";

function linkOwnPackage(dir: string): void {
  const link = join(dir, "node_modules", ...OWN_PACKAGE.split("/"));
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync(
    resolve(resolveAgentsTemplateDir(), "..", ".."),
    link,
    "junction",
  );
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
    `${answer.error}\nIt runs on a copy of that commit without installed packages: it can import files of the repository, Node modules and ${OWN_PACKAGE}.`,
  );
}
