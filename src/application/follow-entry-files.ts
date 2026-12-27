import { AsyncLocalStorage } from "node:async_hooks";

import { fileVersion, findConfigFile, loadConfigFile } from "../config";
import { getCodemapConfig, initCodemap } from "../runtime";
import { readConfigWithoutRunning } from "./config-text";

let followedVersion: string | undefined;
const mayNotRunConfig = new AsyncLocalStorage<boolean>();

export function withoutRunningConfig<T>(call: () => T): T {
  return mayNotRunConfig.run(true, call);
}

export async function followEntryFiles(): Promise<void> {
  const { stateDir, origin } = getCodemapConfig();
  const location = { stateDir, configFile: origin.configFile };
  const file = findConfigFile(location);
  const version = file === undefined ? "" : `${file}?${fileVersion(file)}`;
  if (version === followedVersion) return;
  const user =
    file === undefined || mayNotRunConfig.getStore() === true
      ? await readConfigWithoutRunning(location)
      : await loadConfigFile(file);
  if (user === undefined) return;
  const { entryFiles = [] } = user;
  const config = getCodemapConfig();
  initCodemap({
    ...config,
    entryFiles,
    origin: {
      ...config.origin,
      user: { ...config.origin.user, entryFiles },
    },
  });
  followedVersion = version;
}
