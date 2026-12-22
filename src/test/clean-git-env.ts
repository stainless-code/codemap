import { afterAll, beforeAll } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function installCleanGitEnv(): void {
  let root = "";
  const saved = new Map<string, string | undefined>();
  const remember = (key: string): void => {
    if (!saved.has(key)) saved.set(key, process.env[key]);
  };

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "codemap-clean-git-"));
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    const globalConfig = join(root, "global.gitconfig");
    writeFileSync(globalConfig, "");
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("GIT_")) {
        remember(key);
        delete process.env[key];
      }
    }
    for (const key of [
      "HOME",
      "XDG_CONFIG_HOME",
      "GIT_CONFIG_GLOBAL",
      "GIT_CONFIG_NOSYSTEM",
    ])
      remember(key);
    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = join(home, ".config");
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    process.env.GIT_CONFIG_NOSYSTEM = "1";
  });

  afterAll(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (root.length > 0) rmSync(root, { recursive: true, force: true });
  });
}
