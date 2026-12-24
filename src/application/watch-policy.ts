import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export interface WatchPolicyProbe {
  isWsl?: () => boolean;
  readProcVersion?: () => string | undefined;
}

export function envWatchDefaultOn(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const watch = env["CODEMAP_WATCH"];
  if (watch === "0" || watch === "false") return false;
  return true;
}

export function detectWsl(probe?: WatchPolicyProbe): boolean {
  if (probe?.isWsl !== undefined) return probe.isWsl();
  if (process.env["WSL_DISTRO_NAME"] !== undefined) return true;
  try {
    const version =
      probe?.readProcVersion?.() ??
      readFileSync("/proc/version", "utf8").toString();
    return /microsoft|WSL/i.test(version);
  } catch {
    return false;
  }
}

export function isWindowsDriveMount(root: string): boolean {
  const normalized = resolve(root).replace(/\\/g, "/");
  return /^\/mnt\/[a-zA-Z](?:\/|$)/.test(normalized);
}

export function watchDisabledReason(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
  probe?: WatchPolicyProbe,
): string | null {
  if (env["CODEMAP_WATCH"] === "1" || env["CODEMAP_WATCH"] === "true") {
    return null;
  }
  if (env["CODEMAP_WATCH"] === "0" || env["CODEMAP_WATCH"] === "false") {
    return "CODEMAP_WATCH=0";
  }
  if (detectWsl(probe) && isWindowsDriveMount(root)) {
    return "WSL2 Windows drive mount (/mnt/*): file watcher unreliable on this path";
  }
  return null;
}

export function logWatchDisabled(label: string, reason: string): void {
  // eslint-disable-next-line no-console -- intentional bootstrap log on stderr
  console.error(`${label}: watcher disabled — ${reason}.`);
  // eslint-disable-next-line no-console -- intentional bootstrap log on stderr
  console.error(
    `${label}: queries still check for changed files first, unless \`autoIndex\` is false. Set CODEMAP_WATCH=1 to turn it on anyway.`,
  );
}

export function applyWatchPolicy(opts: {
  root: string;
  requestedWatch: boolean;
  label: string;
  env?: NodeJS.ProcessEnv;
  probe?: WatchPolicyProbe;
}): { watch: boolean } {
  if (!opts.requestedWatch) return { watch: false };
  const reason = watchDisabledReason(
    opts.root,
    opts.env ?? process.env,
    opts.probe,
  );
  if (reason === null) return { watch: true };
  logWatchDisabled(opts.label, reason);
  return { watch: false };
}
