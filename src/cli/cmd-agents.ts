import { resolve } from "node:path";

import type { AgentsInitLinkMode } from "../agents-init";
import { runAgentsInit } from "../agents-init";
import type { AgentsInitTarget } from "../agents-init-targets";
import {
  parseAgentsInitAgents,
  parseAgentsInitTargets,
  targetsNeedLinkMode,
} from "../agents-init-targets";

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
      detect: boolean;
      list: boolean;
      check: boolean;
      uninstall: boolean;
      json: boolean;
      linkMode?: AgentsInitLinkMode;
    }
  | { kind: "error"; message: string };

const INIT_FLAGS_NO_VALUE = new Set([
  "--force",
  "--interactive",
  "-i",
  "--mcp",
  "--write",
  "--git-hooks",
  "--no-git-hooks",
  "--all",
  "--detect",
  "--list",
  "--check",
  "--uninstall",
  "--json",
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
  let detect = false;
  let list = false;
  let check = false;
  let uninstall = false;
  let json = false;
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
      else dir = value;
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
      else dir = value;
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
      else if (a === "--git-hooks") gitHooks = "install";
      else if (a === "--no-git-hooks") gitHooks = "uninstall";
      else if (a === "--all") all = true;
      else if (a === "--detect") detect = true;
      else if (a === "--list") list = true;
      else if (a === "--check") check = true;
      else if (a === "--uninstall") uninstall = true;
      else if (a === "--json") json = true;
      continue;
    }
    if (a.startsWith("-")) {
      return { kind: "error", message: `codemap: unknown option "${a}"` };
    }
    return { kind: "error", message: `codemap: unexpected argument "${a}"` };
  }

  if (write) mcp = true;

  const combo = (message: string): ParseAgentsInitRestResult => ({
    kind: "error",
    message,
  });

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
  if (all && detect) {
    return combo("codemap: --all cannot be combined with --detect.");
  }
  if (detect && targetsRaw.length > 0) {
    return combo("codemap: --detect cannot be combined with --targets.");
  }
  if (detect && agentsRaw.length > 0) {
    return combo("codemap: --detect cannot be combined with --agent.");
  }
  if (list && check) {
    return combo("codemap: --list cannot be combined with --check.");
  }
  if (list && uninstall) {
    return combo("codemap: --list cannot be combined with --uninstall.");
  }
  if (check && uninstall) {
    return combo("codemap: --check cannot be combined with --uninstall.");
  }
  if (json && !list && !check) {
    return combo("codemap: --json is only valid with --list or --check.");
  }
  if (uninstall && mcp === true) {
    return combo(
      "codemap: --mcp / --write cannot be combined with --uninstall. Scope MCP removal with --agent, --all, or --detect.",
    );
  }
  if (uninstall && gitHooks !== undefined) {
    return combo(
      "codemap: --git-hooks / --no-git-hooks cannot be combined with --uninstall (a bare --uninstall already removes codemap hook blocks).",
    );
  }
  if (uninstall && linkMode !== undefined) {
    return combo("codemap: --link-mode cannot be combined with --uninstall.");
  }
  if ((list || check) && write) {
    return combo(
      "codemap: --write cannot be combined with --list or --check (read-only).",
    );
  }
  if ((list || check) && gitHooks !== undefined) {
    return combo(
      "codemap: --git-hooks / --no-git-hooks cannot be combined with --list or --check.",
    );
  }
  if (interactive && list) {
    return combo("codemap: --list cannot be combined with --interactive.");
  }
  if (interactive && check) {
    return combo("codemap: --check cannot be combined with --interactive.");
  }
  if (interactive && uninstall) {
    return combo("codemap: --uninstall cannot be combined with --interactive.");
  }
  if (interactive && write) {
    return combo(
      "codemap: --write cannot be combined with --interactive (the prompt asks about MCP config).",
    );
  }
  if (interactive && mcp === true && !write) {
    return combo(
      "codemap: --mcp cannot be combined with --interactive (the prompt asks about MCP config).",
    );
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
  if (interactive && detect) {
    return combo("codemap: --detect cannot be combined with --interactive.");
  }
  if (interactive && all) {
    return combo("codemap: --all cannot be combined with --interactive.");
  }

  if (linkMode !== undefined) {
    const explicitAll = [...(targets ?? []), ...(agents ?? [])];
    const needLink = targetsNeedLinkMode(explicitAll) || all || detect;
    if (!needLink) {
      const mirrorIds = "cursor, windsurf, continue, cline, amazon-q";
      const hint =
        explicitAll.length === 0
          ? `pass --targets/--agent with a rule-mirror integration (${mirrorIds}), --all, or --detect`
          : `--targets (${explicitAll.join(", ")}) has no rule-mirror integrations; use ${mirrorIds} with --link-mode`;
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
    detect,
    list,
    check,
    uninstall,
    json,
    linkMode,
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
  detect?: boolean;
  list?: boolean;
  check?: boolean;
  uninstall?: boolean;
  json?: boolean;
  linkMode?: AgentsInitLinkMode;
  stateDir?: string;
}

export async function runAgentsInitCmd(
  opts: RunAgentsInitCmdOptions,
): Promise<boolean> {
  try {
    if (opts.interactive) {
      if (!process.stdin.isTTY || !process.stdout.isTTY) {
        console.error(
          "codemap: --interactive requires an interactive terminal (TTY).",
        );
        process.exit(1);
      }
      const effectiveRoot =
        opts.dir !== undefined && opts.dir !== ""
          ? resolve(process.cwd(), opts.dir)
          : opts.projectRoot;
      const { runAgentsInitInteractive } =
        await import("../agents-init-interactive.js");
      return await runAgentsInitInteractive({
        projectRoot: effectiveRoot,
        force: opts.force,
        gitHooks: opts.gitHooks,
        mcp: opts.mcp,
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
      list: opts.list,
      check: opts.check,
      uninstall: opts.uninstall,
      json: opts.json,
      linkMode: opts.linkMode,
      stateDir: opts.stateDir,
    });
  } catch (err) {
    return reportAgentsInitError(err);
  }
}
