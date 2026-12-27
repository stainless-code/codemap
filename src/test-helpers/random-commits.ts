import { existsSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

import { gitRun, writeProjectFiles } from "./git-repo";
import { WORKSPACE_VARIANTS } from "./workspace-variants";

type Random = (below: number) => number;

const PATHS = Object.keys(WORKSPACE_VARIANTS);

export const WORKSPACE_FILES: Record<string, string> = {
  ...Object.fromEntries(
    Object.entries(WORKSPACE_VARIANTS).map(([path, [text]]) => [path, text!]),
  ),
  "tsconfig.json": '{ "compilerOptions": {} }',
  "app/styles.css": '@import "./theme.css";\n.a { color: var(--main); }',
  "app/theme.css": ":root { --main: red; }",
  "app/notes.md": "TODO: write this",
};

export function pickWith(next: Random): <T>(from: readonly T[]) => T {
  return (from) => from[next(from.length)]!;
}

export function randomVariant(next: Random): Record<string, string> {
  const pick = pickWith(next);
  const path = pick(PATHS);
  return { [path]: pick(WORKSPACE_VARIANTS[path]!) };
}

export function randomCommits(
  root: string,
  next: Random,
  commit: (files?: Record<string, string>) => void,
): (() => void)[] {
  const pick = pickWith(next);
  const steps: (() => void)[] = [
    () => writeProjectFiles(root, randomVariant(next)),
    () => writeProjectFiles(root, randomVariant(next)),
    () => rmSync(join(root, pick(PATHS)), { force: true }),
    () => {
      const from = pick(PATHS.filter((path) => existsSync(join(root, path))));
      const to = join(root, dirname(from), `moved-${next(9)}.ts`);
      renameSync(join(root, from), to);
    },
    () =>
      writeProjectFiles(root, {
        "tsconfig.json": pick([
          '{ "compilerOptions": {} }',
          '{ "compilerOptions": { "paths": { "@w/core": ["./app/child.ts"] } } }',
        ]),
      }),
    () =>
      writeProjectFiles(root, {
        "app/theme.css": pick([
          ":root { --main: red; }",
          `.a{color:red}${".b{color:blue}".repeat(600)}`,
        ]),
      }),
    () => {
      const branch = `side-${steps.length}-${next(1e6)}`;
      commit();
      gitRun(root, "switch", "-q", "-c", branch, "HEAD");
      commit({ [`app/${branch}.ts`]: 'export * from "./use";' });
      gitRun(root, "switch", "-q", "main");
      commit({ "app/notes.md": `FIXME: ${branch}` });
      gitRun(root, "merge", "-q", "--no-ff", "-m", "merge", branch);
    },
  ];
  return steps;
}
