import {
  accessSync,
  constants,
  existsSync,
  readFileSync,
  statSync,
} from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";

import { resolveCommand } from "package-manager-detector/commands";
import { detect } from "package-manager-detector/detect";

/** Keep `scripts/codemap-invocation.mjs` in sync. */

export const CODEMAP_PUBLISHED_NAME = "@stainless-code/codemap";

export type CodemapInstallMethod =
  | "project-installed"
  | "dlx-pinned"
  | "dlx-latest"
  | "global";

export type CodemapInvocationMode = "auto" | "global";

export interface ResolvedCodemapInvocation {
  command: string;
  args: string[];
  installMethod: CodemapInstallMethod;
  agent: string;
  globalFound?: boolean;
}

const VALID_AGENTS = new Set(["npm", "pnpm", "yarn", "yarn@berry", "bun"]);

export const SAFE_CODEMAP_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+^-]*$/;

const DECLARED_VERSION_RE =
  /^[~^]?(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}(-[\dA-Za-z-]+(\.[\dA-Za-z-]+)*)?(\+[\dA-Za-z-]+(\.[\dA-Za-z-]+)*)?$/;

const PNP_FILES = [".pnp.cjs", ".pnp.js"];
const LOCKFILES = [
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
];

/** MCP JSON executables use `bunx`, not `bun` + `x`. */
export function normalizeSpawnCommand(
  command: string,
  args: string[],
): { command: string; args: string[] } {
  if (command === "bun" && args[0] === "x") {
    return { command: "bunx", args: args.slice(1) };
  }
  return { command, args };
}

function declaredCodemapSpec(dir: string): string | undefined {
  const manifestPath = join(dir, "package.json");
  if (!existsSync(manifestPath)) return undefined;
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      dependencies?: Record<string, unknown>;
      devDependencies?: Record<string, unknown>;
      optionalDependencies?: Record<string, unknown>;
    };
    for (const bucket of [
      manifest.dependencies,
      manifest.devDependencies,
      manifest.optionalDependencies,
    ]) {
      const spec = bucket?.[CODEMAP_PUBLISHED_NAME];
      if (spec !== undefined) return typeof spec === "string" ? spec : "";
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function findUp(
  startDir: string,
  matches: (dir: string) => boolean,
): string | undefined {
  let dir = startDir;
  for (;;) {
    if (matches(dir)) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function hasAny(dir: string, names: readonly string[]): boolean {
  return names.some((name) => existsSync(join(dir, name)));
}

function inspectProjectCodemap(workingDir: string): {
  installed: boolean;
  declaredVersion: string | undefined;
} {
  const declaringDir = findUp(
    workingDir,
    (dir) => declaredCodemapSpec(dir) !== undefined,
  );
  const inNodeModules = findUp(workingDir, (dir) =>
    existsSync(
      join(dir, "node_modules", CODEMAP_PUBLISHED_NAME, "package.json"),
    ),
  );
  if (declaringDir === undefined) {
    return {
      installed: inNodeModules !== undefined,
      declaredVersion: undefined,
    };
  }
  // The nearest lockfile marks the project that a package belongs to.
  const projectRoot = findUp(declaringDir, (dir) =>
    hasAny(dir, [...PNP_FILES, ...LOCKFILES]),
  );
  const usesPnp = projectRoot !== undefined && hasAny(projectRoot, PNP_FILES);
  const spec = declaredCodemapSpec(declaringDir)?.trim() ?? "";
  return {
    installed: inNodeModules !== undefined || usesPnp,
    declaredVersion: DECLARED_VERSION_RE.test(spec) ? spec : undefined,
  };
}

function validateCodemapVersionInput(version: string): void {
  if (version === "") return;
  if (version.includes("\n") || version.includes("\r")) {
    throw new Error("VERSION must not contain line breaks.");
  }
  if (!SAFE_CODEMAP_VERSION_RE.test(version)) {
    throw new Error(
      `VERSION "${version}" contains invalid characters. Use a semver pin or dist-tag (e.g. 1.2.3, latest).`,
    );
  }
}

/** `package-manager-detector` reports Berry as `{ agent: "yarn", version: "berry" }`. */
function normalizeDetectedAgent(
  detected: { agent?: string; version?: string } | null | undefined,
): string {
  const agent = detected?.agent ?? "npm";
  if (agent === "yarn" && detected?.version === "berry") {
    return "yarn@berry";
  }
  return agent;
}

function isInsideNodeModulesBin(absDir: string): boolean {
  const segments = absDir.split(sep);
  const segEq = (a: string, b: string): boolean =>
    process.platform === "win32" ? a.toLowerCase() === b : a === b;
  for (let i = 0; i + 1 < segments.length; i++) {
    if (segEq(segments[i], "node_modules") && segEq(segments[i + 1], ".bin")) {
      return true;
    }
  }
  return false;
}

export function hasGlobalCodemapOnPath(): boolean {
  const names =
    process.platform === "win32"
      ? ["codemap.exe", "codemap.cmd", "codemap.bat"]
      : ["codemap"];
  // Yarn 2+ (`yarn dlx`, scripts) puts its binary folder on PATH — a wrapper
  // there is not a global install. Relative PATH entries are local too.
  const berryRaw = (process.env.BERRY_BIN_FOLDER ?? "").replace(/^"|"$/g, "");
  const berryAbs = berryRaw === "" ? undefined : resolve(berryRaw);
  const samePath = (a: string, b: string): boolean =>
    process.platform === "win32"
      ? a.toLowerCase() === b.toLowerCase()
      : a === b;
  for (const rawDir of (process.env.PATH ?? "").split(delimiter)) {
    const dir = rawDir.replace(/^"|"$/g, "");
    if (dir === "" || !isAbsolute(dir)) continue;
    const absDir = resolve(dir);
    if (berryAbs !== undefined && samePath(absDir, berryAbs)) continue;
    if (isInsideNodeModulesBin(absDir)) continue;
    for (const name of names) {
      const candidate = join(absDir, name);
      try {
        if (!statSync(candidate).isFile()) continue;
        // "Found" means it can run: executable bit off Windows; on Windows
        // only the .exe/.cmd/.bat names above count, never a bare file.
        if (process.platform !== "win32") {
          accessSync(candidate, constants.X_OK);
        }
        return true;
      } catch {
        continue;
      }
    }
  }
  return false;
}

export async function resolveCodemapCliInvocation(opts: {
  projectRoot: string;
  packageManager?: string | undefined;
  version?: string | undefined;
  invocation?: CodemapInvocationMode | undefined;
}): Promise<ResolvedCodemapInvocation> {
  const versionInput = (opts.version ?? "").trim();
  validateCodemapVersionInput(versionInput);

  let agent = (opts.packageManager ?? "").trim();
  if (agent !== "" && !VALID_AGENTS.has(agent)) {
    throw new Error(
      `package-manager "${agent}" not recognised. Expected one of: ${[...VALID_AGENTS].join(", ")}.`,
    );
  }
  if (opts.invocation === "global") {
    return {
      command: "codemap",
      args: [],
      installMethod: "global",
      agent: "global",
      globalFound: hasGlobalCodemapOnPath(),
    };
  }
  if (agent === "") {
    const detected = await detect({ cwd: opts.projectRoot });
    agent = normalizeDetectedAgent(detected);
  }

  let intent: "execute" | "execute-local";
  let commandArgs: string[];
  let installMethod: CodemapInstallMethod;
  if (versionInput !== "") {
    intent = "execute";
    commandArgs = [`${CODEMAP_PUBLISHED_NAME}@${versionInput}`];
    installMethod = "dlx-pinned";
  } else {
    const { installed, declaredVersion } = inspectProjectCodemap(
      opts.projectRoot,
    );
    if (installed) {
      intent = "execute-local";
      commandArgs = ["codemap"];
      installMethod = "project-installed";
    } else {
      intent = "execute";
      commandArgs = [
        `${CODEMAP_PUBLISHED_NAME}@${declaredVersion ?? "latest"}`,
      ];
      installMethod = declaredVersion ? "dlx-pinned" : "dlx-latest";
    }
  }

  const resolved = resolveCommand(
    agent as "npm" | "pnpm" | "yarn" | "yarn@berry" | "bun",
    intent,
    commandArgs,
  );
  if (resolved === null) {
    throw new Error(
      `package-manager-detector returned null for agent="${agent}", intent="${intent}". ` +
        `Check that the agent supports this intent (npm/pnpm/yarn/yarn@berry/bun execute-local or dlx).`,
    );
  }
  const normalized = normalizeSpawnCommand(resolved.command, resolved.args);
  return {
    ...normalized,
    installMethod,
    agent,
  };
}

function codemapMcpTailArgs(
  includeWorkspaceRoot: boolean | undefined,
): string[] {
  const args = ["mcp", "--watch"];
  if (includeWorkspaceRoot === true) {
    args.push("--root", "${workspaceFolder}");
  }
  return args;
}

export function buildCodemapMcpSpawn(
  invocation: Pick<ResolvedCodemapInvocation, "command" | "args">,
  includeWorkspaceRoot: boolean | undefined,
): { command: string; args: string[] } {
  return {
    command: invocation.command,
    args: [...invocation.args, ...codemapMcpTailArgs(includeWorkspaceRoot)],
  };
}

export function formatCodemapExec(
  invocation: Pick<ResolvedCodemapInvocation, "command" | "args">,
): string {
  return [invocation.command, ...invocation.args].join(" ");
}
