import { resolve } from "node:path";

import type { AgentsInitLinkMode } from "../agents-init";
import { runAgentsInit } from "../agents-init";
import type { AgentsInitTarget } from "../agents-init-targets";
import {
  parseAgentsInitAgents,
  parseAgentsInitTargets,
  targetsNeedLinkMode,
} from "../agents-init-targets";
import type { CodemapInvocationMode } from "../codemap-invocation";

function reportAgentsInitError(err: unknown): boolean {
  const message =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : String(err);
  console.error(
    message.startsWith("codemap:") ? message : `Codemap: ${message}`,
  );
  return false;
}

export type ParseAgentsInitRestResult =
  | {
      kind: "run";
      force: boolean;
      interactive: boolean;
      gitHooks?: "install" | "uninstall";
      mcp?: boolean;
      write: boolean;
      targets?: AgentsInitTarget[];
      agents?: AgentsInitTarget[];
      dir?: string;
      all: boolean;
      uninstall: boolean;
      detect: boolean;
      linkMode?: AgentsInitLinkMode;
      mcpInvocation?: CodemapInvocationMode;
    }
  | { kind: "error"; message: string };

const INIT_FLAGS_NO_VALUE = new Set([
  "--force",
  "--interactive",
  "-i",
  "--mcp",
  "--write",
  "--all",
  "--uninstall",
  "--detect",
  "--git-hooks",
  "--no-git-hooks",
  "--help",
  "-h",
]);

function consumeInitFlagValue(
  rest: string[],
  i: number,
  flagName: string,
): string | { error: string } {
  const next = rest[i + 1];
  if (next === undefined || next.startsWith("-")) {
    return { error: `codemap: ${flagName} requires a value` };
  }
  return next;
}

/**
 * Parse `codemap agents init` argv after `agents` and `init`.
 * Does not handle `--help` (caller should short-circuit first).
 */
export function parseAgentsInitRest(
  initRest: string[],
): ParseAgentsInitRestResult {
  const targetsRaw: string[] = [];
  const agentsRaw: string[] = [];
  let linkMode: AgentsInitLinkMode | undefined;
  let dir: string | undefined;
  let force = false;
  let interactive = false;
  let mcp: boolean | undefined;
  let write = false;
  let all = false;
  let uninstall = false;
  let detect = false;
  let mcpInvocation: CodemapInvocationMode | undefined;
  let gitHooks: "install" | "uninstall" | undefined;

  for (let i = 0; i < initRest.length; i++) {
    const a = initRest[i];
    if (a === "--targets" || a === "--agent" || a === "--dir") {
      const value = consumeInitFlagValue(initRest, i, a);
      if (typeof value === "object" && "error" in value) {
        return { kind: "error", message: value.error };
      }
      if (a === "--targets") targetsRaw.push(value);
      else if (a === "--agent") agentsRaw.push(value);
      else if (value.trim() === "") {
        return { kind: "error", message: "codemap: --dir requires a value" };
      } else dir = value;
      i++;
      continue;
    }
    if (
      a.startsWith("--targets=") ||
      a.startsWith("--agent=") ||
      a.startsWith("--dir=")
    ) {
      const eq = a.indexOf("=");
      const name = a.slice(0, eq);
      const value = a.slice(eq + 1).trim();
      if (value.length === 0) {
        return {
          kind: "error",
          message:
            name === "--dir"
              ? "codemap: --dir requires a value"
              : `codemap: ${name} requires at least one ${name === "--agent" ? "agent" : "integration"} id`,
        };
      }
      if (name === "--targets") targetsRaw.push(value);
      else if (name === "--agent") agentsRaw.push(value);
      else dir = a.slice(eq + 1);
      continue;
    }
    if (a === "--mcp-invocation" || a.startsWith("--mcp-invocation=")) {
      const value =
        a === "--mcp-invocation"
          ? consumeInitFlagValue(initRest, i, "--mcp-invocation")
          : a.slice("--mcp-invocation=".length);
      if (typeof value === "object" && "error" in value) {
        return { kind: "error", message: value.error };
      }
      if (value !== "global" && value !== "auto") {
        return {
          kind: "error",
          message: `codemap: --mcp-invocation must be global or auto (got ${JSON.stringify(value)})`,
        };
      }
      mcpInvocation = value;
      if (a === "--mcp-invocation") i++;
      continue;
    }
    if (a === "--link-mode") {
      const value = consumeInitFlagValue(initRest, i, "--link-mode");
      if (typeof value === "object" && "error" in value) {
        return { kind: "error", message: value.error };
      }
      if (value !== "symlink" && value !== "copy") {
        return {
          kind: "error",
          message: `codemap: --link-mode must be symlink or copy (got ${JSON.stringify(value)})`,
        };
      }
      linkMode = value;
      i++;
      continue;
    }
    if (INIT_FLAGS_NO_VALUE.has(a)) {
      if (a === "--force") force = true;
      else if (a === "--interactive" || a === "-i") interactive = true;
      else if (a === "--mcp") mcp = true;
      else if (a === "--write") write = true;
      else if (a === "--all") all = true;
      else if (a === "--uninstall") uninstall = true;
      else if (a === "--detect") detect = true;
      else if (a === "--git-hooks") gitHooks = "install";
      else if (a === "--no-git-hooks") gitHooks = "uninstall";
      continue;
    }
    if (a.startsWith("-")) {
      return { kind: "error", message: `codemap: unknown option "${a}"` };
    }
    return { kind: "error", message: `codemap: unexpected argument "${a}"` };
  }

  const combo = (message: string): ParseAgentsInitRestResult => ({
    kind: "error",
    message,
  });

  if (interactive && write) {
    return combo(
      "codemap: --write cannot be combined with --interactive (the prompt asks about MCP config).",
    );
  }
  if (write) mcp = true;
  if (mcpInvocation !== undefined && !interactive) mcp = true;

  if (gitHooks !== undefined && interactive) {
    return combo(
      "codemap: --git-hooks / --no-git-hooks cannot be combined with --interactive.",
    );
  }
  if (all && targetsRaw.length > 0) {
    return combo("codemap: --all cannot be combined with --targets.");
  }
  if (all && agentsRaw.length > 0) {
    return combo("codemap: --all cannot be combined with --agent.");
  }
  if (interactive && all) {
    return combo("codemap: --all cannot be combined with --interactive.");
  }
  if (detect && targetsRaw.length > 0) {
    return combo("codemap: --detect cannot be combined with --targets.");
  }
  if (detect && agentsRaw.length > 0) {
    return combo("codemap: --detect cannot be combined with --agent.");
  }
  if (detect && all) {
    return combo("codemap: --detect cannot be combined with --all.");
  }
  if (detect && interactive) {
    return combo("codemap: --detect cannot be combined with --interactive.");
  }
  if (interactive && mcp === true) {
    return combo(
      "codemap: --mcp cannot be combined with --interactive (the prompt asks about MCP config).",
    );
  }
  if (uninstall && force) {
    return combo("codemap: --uninstall cannot be combined with --force.");
  }
  if (uninstall && write) {
    return combo("codemap: --uninstall cannot be combined with --write.");
  }
  if (uninstall && mcp === true) {
    return combo("codemap: --uninstall cannot be combined with --mcp.");
  }
  if (uninstall && interactive) {
    return combo("codemap: --uninstall cannot be combined with --interactive.");
  }
  if (uninstall && gitHooks !== undefined) {
    return combo(
      "codemap: --uninstall cannot be combined with --git-hooks / --no-git-hooks.",
    );
  }
  if (uninstall && linkMode !== undefined) {
    return combo("codemap: --uninstall cannot be combined with --link-mode.");
  }
  if (uninstall && detect) {
    return combo("codemap: --uninstall cannot be combined with --detect.");
  }

  let targets: AgentsInitTarget[] | undefined;
  if (targetsRaw.length > 0) {
    try {
      targets = parseAgentsInitTargets(targetsRaw);
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : typeof err === "string"
            ? err
            : String(err);
      return { kind: "error", message };
    }
  }
  let agents: AgentsInitTarget[] | undefined;
  if (agentsRaw.length > 0) {
    try {
      agents = parseAgentsInitAgents(agentsRaw);
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : typeof err === "string"
            ? err
            : String(err);
      return { kind: "error", message };
    }
  }

  if (interactive && targets !== undefined && targets.length > 0) {
    return combo(
      "codemap: --targets cannot be combined with --interactive. Use one selection mechanism per run.",
    );
  }
  if (interactive && agents !== undefined && agents.length > 0) {
    return combo(
      "codemap: --agent cannot be combined with --interactive. Use one selection mechanism per run.",
    );
  }

  if (linkMode !== undefined) {
    const explicitAll = [...(targets ?? []), ...(agents ?? [])];
    const needLink = targetsNeedLinkMode(explicitAll) || all || detect;
    if (!needLink) {
      const mirrorIds = "cursor, windsurf, continue, cline, amazon-q";
      const flagNames = [
        ...(targets !== undefined ? ["--targets"] : []),
        ...(agents !== undefined ? ["--agent"] : []),
      ].join("/");
      const hint =
        explicitAll.length === 0
          ? `pass ${flagNames || "--targets/--agent"} with a rule-mirror integration (${mirrorIds}) or --all`
          : `${flagNames} (${explicitAll.join(", ")}) has no rule-mirror integrations; use ${mirrorIds} with --link-mode`;
      return combo(`codemap: --link-mode is only valid when ${hint}`);
    }
  }

  return {
    kind: "run",
    force,
    interactive,
    gitHooks,
    mcp,
    write,
    targets,
    agents,
    dir,
    all,
    uninstall,
    detect,
    linkMode,
    mcpInvocation,
  };
}

export interface RunAgentsInitCmdOptions {
  projectRoot: string;
  force: boolean;
  interactive: boolean;
  gitHooks?: "install" | "uninstall";
  mcp?: boolean;
  write?: boolean;
  targets?: AgentsInitTarget[];
  agents?: AgentsInitTarget[];
  dir?: string;
  all?: boolean;
  uninstall?: boolean;
  detect?: boolean;
  linkMode?: AgentsInitLinkMode;
  mcpInvocation?: CodemapInvocationMode;
}

export async function runAgentsInitCmd(
  opts: RunAgentsInitCmdOptions,
): Promise<boolean> {
  try {
    if (opts.uninstall === true) {
      const { runAgentsInitUninstall } =
        await import("../agents-init-uninstall.js");
      return runAgentsInitUninstall({
        projectRoot: opts.projectRoot,
        targets: opts.targets,
        agents: opts.agents,
        dir: opts.dir,
        all: opts.all,
      });
    }
    if (opts.interactive) {
      if (!process.stdin.isTTY || !process.stdout.isTTY) {
        console.error(
          "codemap: --interactive requires an interactive terminal (TTY).",
        );
        process.exit(1);
      }
      const { runAgentsInitInteractive } =
        await import("../agents-init-interactive.js");
      return await runAgentsInitInteractive({
        projectRoot:
          opts.dir !== undefined && opts.dir !== ""
            ? resolve(process.cwd(), opts.dir)
            : opts.projectRoot,
        force: opts.force,
        gitHooks: opts.gitHooks,
        mcp: opts.mcp,
        mcpInvocation: opts.mcpInvocation,
      });
    }
    const mcpRequested = opts.mcp === true || opts.write === true;
    return await runAgentsInit({
      projectRoot: opts.projectRoot,
      force: opts.force,
      gitHooks: opts.gitHooks,
      mcp: mcpRequested ? true : undefined,
      mcpWrite: mcpRequested ? opts.write === true : undefined,
      targets: opts.targets,
      agents: opts.agents,
      dir: opts.dir,
      all: opts.all,
      detect: opts.detect,
      linkMode: opts.linkMode,
      mcpInvocation: opts.mcpInvocation,
    });
  } catch (err) {
    return reportAgentsInitError(err);
  }
}
