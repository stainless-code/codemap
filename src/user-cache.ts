import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export function userCacheFolder(): string {
  const absolute = (path: string | undefined) =>
    path && isAbsolute(path) ? path : undefined;
  const base =
    process.platform === "win32"
      ? (absolute(process.env["LOCALAPPDATA"]) ??
        join(homedir(), "AppData", "Local"))
      : (absolute(process.env["XDG_CACHE_HOME"]) ?? join(homedir(), ".cache"));
  if (!isAbsolute(base)) {
    throw new Error(
      `no folder for codemap's cache: set ${process.platform === "win32" ? "LOCALAPPDATA" : "HOME or XDG_CACHE_HOME"}`,
    );
  }
  return join(resolve(base), "codemap");
}
