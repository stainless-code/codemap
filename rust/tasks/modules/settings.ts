#!/usr/bin/env bun
import { listGitFiles } from "../../../src/application/git-tree";
import { getCurrentCommit } from "../../../src/application/index-engine";
import { loadUserConfig, resolveCodemapConfig } from "../../../src/config";
import type { ResolvedCodemapConfig } from "../../../src/config";
import { SCHEMA_VERSION } from "../../../src/db";

const USAGE = `usage: bun rust/tasks/modules/settings.ts <project>

Prints the settings of a project as JSON, with the defaults filled in. The task
"modules" takes them for the rows of \`meta\`.`;

export function settingsOf(config: ResolvedCodemapConfig) {
  return {
    schemaVersion: SCHEMA_VERSION,
    include: config.include,
    excludeDirNames: [...config.excludeDirNames],
    excludeTrackedDirNames: [...config.excludeTrackedDirNames],
    skipBundledFiles: config.skipBundledFiles,
    tsconfigPath: config.tsconfigPath,
    boundaries: config.boundaries,
    rules: config.rules,
    entryFiles: config.entryFiles,
    churn: config.churn,
    gitFiles: [...(listGitFiles(config) ?? [])],
    commit: getCurrentCommit(config.root),
  };
}

if (import.meta.main) {
  const [root] = process.argv.slice(2);
  if (root === undefined) {
    console.error(USAGE);
    process.exit(2);
  }
  const config = resolveCodemapConfig(root, await loadUserConfig(root));
  console.log(JSON.stringify(settingsOf(config)));
}
