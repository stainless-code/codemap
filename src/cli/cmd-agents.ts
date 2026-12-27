import { resolve } from "node:path";

import type { AgentsInitLinkMode } from "../agents-init";
import { runAgentsInit } from "../agents-init";
import type { AgentsInitTarget } from "../agents-init-targets";
import {
  AGENTS_INIT_SYMLINK_TARGETS,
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
      mcp?: boolean;
      write: boolean;
      targets?: AgentsInitTarget[];
      dir?: string;
      all: boolean;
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
  "--detect",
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

export function parseAgentsInitRest(
  initRest: string[],
): ParseAgentsInitRestResult {
  const agentsRaw: string[] = [];
  let linkMode: AgentsInitLinkMode | undefined;
  let dir: string | undefined;
  let force = false;
  let interactive = false;
  let mcp: boolean | undefined;
  let write = false;
  let all = false;
  let detect = false;
  let mcpInvocation: CodemapInvocationMode | undefined;

  for (let i = 0; i < initRest.length; i++) {
    const a = initRest[i];
    if (a === "--targets" || a.startsWith("--targets=")) {
      return {
        kind: "error",
        message:
          "codemap: --targets was removed. Use --agent, with the same ids.",
      };
    }
    if (a === "--agent" || a === "--dir") {
      const value = consumeInitFlagValue(initRest, i, a);
      if (typeof value === "object" && "error" in value) {
        return { kind: "error", message: value.error };
      }
      if (a === "--agent") agentsRaw.push(value);
      else if (value.trim() === "") {
        return { kind: "error", message: "codemap: --dir requires a value" };
      } else dir = value;
      i++;
      continue;
    }
    if (a.startsWith("--agent=") || a.startsWith("--dir=")) {
      const eq = a.indexOf("=");
      const name = a.slice(0, eq);
      const value = a.slice(eq + 1).trim();
      if (value.length === 0) {
        return {
          kind: "error",
          message:
            name === "--dir"
              ? "codemap: --dir requires a value"
              : "codemap: --agent requires at least one agent id",
        };
      }
      if (name === "--agent") agentsRaw.push(value);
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
      else if (a === "--detect") detect = true;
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

  if (all && agentsRaw.length > 0) {
    return combo("codemap: --all cannot be combined with --agent.");
  }
  if (interactive && all) {
    return combo("codemap: --all cannot be combined with --interactive.");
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

  if (interactive && agentsRaw.length > 0) {
    return combo(
      "codemap: --agent cannot be combined with --interactive. Use one selection mechanism per run.",
    );
  }

  let targets: AgentsInitTarget[] | undefined;
  if (agentsRaw.length > 0) {
    try {
      targets = parseAgentsInitTargets(agentsRaw);
    } catch (err) {
      return combo(err instanceof Error ? err.message : String(err));
    }
  }

  if (
    linkMode !== undefined &&
    !all &&
    !detect &&
    !targetsNeedLinkMode(targets ?? [])
  ) {
    const mirrorIds = AGENTS_INIT_SYMLINK_TARGETS.join(", ");
    return combo(
      targets === undefined
        ? `codemap: --link-mode is only valid with --agent and one of ${mirrorIds}, or with --all or --detect`
        : `codemap: --link-mode has no effect on ${targets.join(", ")}: only ${mirrorIds} get copies or links of the rules`,
    );
  }

  return {
    kind: "run",
    force,
    interactive,
    mcp,
    write,
    targets,
    dir,
    all,
    detect,
    linkMode,
    mcpInvocation,
  };
}

export interface RunAgentsInitCmdOptions {
  projectRoot: string;
  force: boolean;
  interactive: boolean;
  mcp?: boolean;
  write?: boolean;
  targets?: AgentsInitTarget[];
  dir?: string;
  all?: boolean;
  detect?: boolean;
  linkMode?: AgentsInitLinkMode;
  mcpInvocation?: CodemapInvocationMode;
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
      const { runAgentsInitInteractive } =
        await import("../agents-init-interactive.js");
      return await runAgentsInitInteractive({
        projectRoot:
          opts.dir !== undefined && opts.dir !== ""
            ? resolve(process.cwd(), opts.dir)
            : opts.projectRoot,
        force: opts.force,
        mcp: opts.mcp,
        mcpInvocation: opts.mcpInvocation,
      });
    }
    const mcpRequested = opts.mcp === true || opts.write === true;
    return await runAgentsInit({
      projectRoot: opts.projectRoot,
      force: opts.force,
      mcp: mcpRequested ? true : undefined,
      mcpWrite: mcpRequested ? opts.write === true : undefined,
      targets: opts.targets,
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
