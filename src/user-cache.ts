import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export function userCacheFolder(): string {
  const windows = process.platform === "win32";
  const fromEnv = process.env[windows ? "LOCALAPPDATA" : "XDG_CACHE_HOME"];
  const base =
    fromEnv && isAbsolute(fromEnv)
      ? fromEnv
      : join(homeFolder(), windows ? "AppData/Local" : ".cache");
  if (!isAbsolute(base)) {
    throw new Error(
      `no folder for codemap's cache: set ${windows ? "LOCALAPPDATA" : "HOME or XDG_CACHE_HOME"}`,
    );
  }
  return join(resolve(base), "codemap");
}

function homeFolder(): string {
  try {
    return homedir();
  } catch {
    // External: Windows without USERPROFILE makes `os.homedir()` throw, and so does a user without an entry.
    return "";
  }
}
