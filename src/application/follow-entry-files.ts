import { fileVersion, findConfigFile, loadConfigFile } from "../config";
import { getCodemapConfig, initCodemap } from "../runtime";

let followedVersion: string | undefined;

export async function followEntryFiles(): Promise<void> {
  const { stateDir, origin } = getCodemapConfig();
  const file = findConfigFile({ stateDir, configFile: origin.configFile });
  const version = file === undefined ? "" : `${file}?${fileVersion(file)}`;
  if (version === followedVersion) return;
  const { entryFiles = [] } =
    file === undefined ? {} : await loadConfigFile(file);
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
