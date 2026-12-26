import { initStarterGates } from "../application/starter-gates";
import type { StarterGatesAnswer } from "../application/starter-gates";
import { resolveStateDir } from "../application/state-dir";
import { canonicalFsPath } from "../path-containment";
import { assertProjectFolderExists } from "./bootstrap-codemap";
import type { BootstrapCodemapOpts } from "./bootstrap-codemap";
import { emitJsonPayload } from "./emit-tool-result";

export async function runGateInit(
  { root: folder, configFile, stateDir }: BootstrapCodemapOpts,
  { write, json }: { write: boolean; json: boolean },
): Promise<void> {
  const root = canonicalFsPath(folder);
  assertProjectFolderExists(root);
  const answer = await initStarterGates(
    {
      root,
      configFile,
      stateDir: resolveStateDir({ root, cliFlag: stateDir }),
    },
    write,
  );
  if (json) emitJsonPayload(answer);
  else console.log(describe(answer));
  if (write && !answer.written && answer.add.length > 0) process.exitCode = 1;
}

function describe({
  config_file: file,
  can_write,
  written,
  add,
  skipped,
}: StarterGatesAnswer): string {
  const reasons = skipped.map(
    ({ name, reason }) => `Skipped "${name}": ${reason}.`,
  );
  if (add.length === 0)
    return [`Nothing to add to ${file}.`, ...reasons].join("\n");
  const list = add.map(
    ({ gate, asks }) =>
      `  ${gate.name} (${gate.level}, ${gate.recipe})\n    ${asks}`,
  );
  const json = JSON.stringify({ gates: add.map(({ gate }) => gate) }, null, 2);
  const next = written
    ? "Change or delete any of them there. `codemap gate --base origin/main` tries them; they count once the file is on the base branch."
    : can_write
      ? "Nothing is written yet. `codemap gate --init --write` adds them."
      : `${file} is code, so Codemap doesn't change it. Add the gates to the \`gates\` of the object that it exports.`;
  return [
    `${written ? "Added to" : "Gates to start with, for"} ${file}:`,
    list.join("\n"),
    ...(written ? [] : [json]),
    ...(reasons.length > 0 ? [reasons.join("\n")] : []),
    next,
  ].join("\n\n");
}
