import { applyWatchPolicy } from "../application/watch-policy";
import {
  createPrimeIndex,
  createReindexOnChange,
  DEFAULT_DEBOUNCE_MS,
  resolveRecipesWatchPrefix,
  runWatchLoop,
} from "../application/watcher";
import {
  getCodemapConfig,
  getExcludeDirNames,
  getProjectRoot,
} from "../runtime";
import { bootstrapCodemap } from "./bootstrap-codemap";

interface WatchOpts {
  root: string;
  configFile: string | undefined;
  stateDir?: string | undefined;
  debounceMs: number;
  quiet: boolean;
}

export function warnWatchFlagRemoved(command: string): void {
  console.warn(
    `${command}: "--watch" has no effect any more. The watcher is on by default, and CODEMAP_WATCH=0 or --no-watch turns it off. Delete the flag.`,
  );
}

export function consumeDebounceFlag(
  rest: string[],
  i: number,
  command: string,
):
  | { kind: "value"; debounceMs: number; nextIndex: number }
  | { kind: "error"; message: string }
  | null {
  const a = rest[i]!;
  if (a !== "--debounce" && !a.startsWith("--debounce=")) return null;
  const eq = a.indexOf("=");
  const v = eq !== -1 ? a.slice(eq + 1) : rest[i + 1];
  if (v === undefined || v === "" || v.startsWith("-")) {
    return {
      kind: "error",
      message: `${command}: "--debounce" requires a non-negative integer (milliseconds).`,
    };
  }
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) {
    return {
      kind: "error",
      message: `${command}: "--debounce ${v}" is not a non-negative integer.`,
    };
  }
  return { kind: "value", debounceMs: n, nextIndex: eq === -1 ? i + 2 : i + 1 };
}

export function parseWatchRest(rest: string[]):
  | { kind: "help" }
  | { kind: "error"; message: string }
  | {
      kind: "run";
      debounceMs: number;
      quiet: boolean;
    } {
  if (rest[0] !== "watch") {
    throw new Error("parseWatchRest: expected watch");
  }

  let debounceMs = DEFAULT_DEBOUNCE_MS;
  let quiet = false;

  for (let i = 1; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--help" || a === "-h") return { kind: "help" };
    if (a === "--quiet") {
      quiet = true;
      continue;
    }
    const debounce = consumeDebounceFlag(rest, i, "codemap watch");
    if (debounce?.kind === "error") return debounce;
    if (debounce?.kind === "value") {
      debounceMs = debounce.debounceMs;
      i = debounce.nextIndex - 1;
      continue;
    }
    return {
      kind: "error",
      message: `codemap watch: unknown option "${a}". Run \`codemap watch --help\` for usage.`,
    };
  }

  return { kind: "run", debounceMs, quiet };
}

export function printWatchCmdHelp(): void {
  console.log(
    `Usage: codemap watch [--debounce <ms>] [--quiet]

Long-running process that re-indexes changed files in real time so every
\`codemap query\` (CLI / MCP / HTTP) reads live data without per-query
prelude. Eliminates the "is the index stale?" friction for AI agents
working in long sessions or multi-step refactors.

For transport + watcher in one process, use \`codemap mcp\` or \`codemap serve\` (watcher
default-ON since 2026-05). Pass \`--no-watch\` or set \`CODEMAP_WATCH=0\` to opt out.

Flags:
  --debounce <ms>   Coalesce burst events into one reindex after <ms> of
                    quiet (default: ${DEFAULT_DEBOUNCE_MS}). Lower → snappier; higher →
                    fewer reindex cycles during git checkout / npm install.
  --quiet           Silence per-batch stderr logs (just startup + errors).
  --help, -h        Show this help.

Examples:
  codemap watch
  codemap watch --debounce 500
  codemap watch --quiet                  # for IDE-launched background use

What gets watched: the files \`include\` in your config matches, those that
decide where imports lead (package.json, tsconfig.json and what it extends),
and project-local recipes under \`<state-dir>/recipes/\` (default
\`.codemap/recipes/\`). Files Git ignores are skipped, and so are
node_modules, the configured excludeDirNames, and untracked files in folders
such as dist and build.

The process runs until SIGINT/SIGTERM (drains pending edits + closes the
file watcher). When a watcher is active on \`codemap mcp\` / \`codemap serve\`,
\`audit\`'s incremental-index prelude is a no-op (the index is already live).
`,
  );
}

export async function runWatchCmd(opts: WatchOpts): Promise<void> {
  try {
    await bootstrapCodemap(opts);

    const root = getProjectRoot();
    const { watch } = applyWatchPolicy({
      root,
      requestedWatch: true,
      label: "codemap watch",
    });
    if (!watch) {
      process.exitCode = 1;
      return;
    }

    if (!opts.quiet) {
      // eslint-disable-next-line no-console -- intentional bootstrap log on stderr
      console.error(
        `codemap watch: watching ${root} (debounce ${opts.debounceMs}ms)`,
      );
    }

    const handle = runWatchLoop({
      root,
      excludeDirNames: getExcludeDirNames(),
      excludeTrackedDirNames: getCodemapConfig().excludeTrackedDirNames,
      include: getCodemapConfig().include,
      recipesWatchPrefix: resolveRecipesWatchPrefix(root),
      debounceMs: opts.debounceMs,
      onPrime: createPrimeIndex({ quiet: opts.quiet }),
      onChange: createReindexOnChange({ quiet: opts.quiet }),
    });

    await new Promise<void>((resolve) => {
      const shutdown = (signal: string): void => {
        if (!opts.quiet) {
          // eslint-disable-next-line no-console -- intentional shutdown log on stderr
          console.error(
            `codemap watch: ${signal} received, draining + shutting down...`,
          );
        }
        // .finally(resolve) so a stop() rejection still unblocks the
        // outer Promise.
        handle
          .stop()
          .catch((err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            console.error(`codemap watch: stop failed — ${msg}`);
          })
          .finally(() => resolve());
      };
      process.once("SIGINT", () => shutdown("SIGINT"));
      process.once("SIGTERM", () => shutdown("SIGTERM"));
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`codemap watch: ${msg}`);
    process.exitCode = 1;
  }
}
