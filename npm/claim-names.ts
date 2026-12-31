#!/usr/bin/env bun
/**
 * Once, by a person who is logged in to npm: makes the packages of the platforms,
 * so that npm can know who may publish them, and lets the workflow do it from then
 * on. npm asks for the second factor. Without `--for-real` it only shows the
 * commands. The first release has to follow within two days, or the trust is gone:
 * <https://docs.npmjs.com/trusted-publishers>
 *
 *   bun npm/claim-names.ts [--others] [--for-real]
 *
 * First the platforms that every release has, and the main package. With `--others`,
 * the optional ones.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

import root from "../package.json" with { type: "json" };
import { PACKAGE, PLATFORMS, packageName } from "./platforms";

const TRUST =
  "--file rust-release.yml --repo stainless-code/codemap --env npm --allow-publish --yes".split(
    " ",
  );

export interface Step {
  name: string;
  /** Only for a package that npm doesn't know yet. */
  publish?: string[];
  trust: string[];
}

export function stepsFor(names: readonly string[], known: Set<string>): Step[] {
  return names.map((name) => ({
    name,
    ...(!known.has(name) && {
      // Proof of origin is for what GitHub builds, and this has no program.
      publish: ["npm", "publish", "--access", "public", "--provenance=false"],
    }),
    trust: ["npm", "trust", "github", name, ...TRUST],
  }));
}

function writePlaceholder(folder: string, name: string) {
  const { license, homepage, bugs, repository } = root;
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "package.json"),
    JSON.stringify({
      name,
      version: "0.0.0",
      description: `Reserved for ${PACKAGE}, which installs the right version`,
      license,
      homepage,
      bugs,
      repository,
    }),
  );
  writeFileSync(
    join(folder, "README.md"),
    `# ${name}\n\nNothing is in this version. Install [${PACKAGE}](https://www.npmjs.com/package/${PACKAGE}): it brings the program for your system.\n`,
  );
}

async function isKnown(name: string) {
  const url = `https://registry.npmjs.org/${name.replace("/", "%2f")}`;
  return (await fetch(url, { method: "HEAD" })).ok;
}

/** npm asks for a pause between such commands, or it refuses too many of them. */
const PAUSE = 2000;

async function run(command: string[], cwd?: string) {
  const inherit = { stdin: "inherit", stdout: "inherit" } as const;
  const child = Bun.spawn(command, { cwd, ...inherit, stderr: "inherit" });
  return (await child.exited) === 0;
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      "for-real": { type: "boolean", default: false },
      others: { type: "boolean", default: false },
    },
  });
  const isReal = values["for-real"];
  const names = PLATFORMS.filter(
    ({ required = false }) => required !== values.others,
  ).map(packageName);
  if (!values.others) names.push(PACKAGE);
  const looks = await Promise.all(names.map(isKnown));
  const known = new Set(names.filter((_, at) => looks[at]));
  if (!(await isKnown(PACKAGE))) {
    throw new Error(`npm doesn't answer, or doesn't know ${PACKAGE}`);
  }
  if (isReal && !(await run(["npm", "whoami"]))) {
    console.error("Log in first: npm login");
    process.exit(1);
  }
  const work = mkdtempSync(join(tmpdir(), "codemap-names-"));
  const failed: string[] = [];
  try {
    for (const { name, publish, trust } of stepsFor(names, known)) {
      const folder = join(work, name);
      if (publish) writePlaceholder(folder, name);
      for (const command of [publish, trust]) {
        if (!command) continue;
        const isFirst = command === publish;
        console.log(`${isFirst ? `${name}@0.0.0: ` : ""}${command.join(" ")}`);
        if (isReal && !(await run(command, isFirst ? folder : undefined))) {
          failed.push(name);
          break;
        }
        if (isReal) await Bun.sleep(PAUSE);
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  if (failed.length > 0) {
    console.error(
      `These failed: ${failed.join(", ")}. A second start makes only packages that are missing, and asks again for the trust of all. npm may refuse one that is there: "npm trust list <package>" shows it. What to do then is in docs/plans/preview.md, step 3.`,
    );
    process.exit(1);
  }
  console.log(
    isReal
      ? "Done. Start the workflow within two days."
      : "Nothing was changed. With --for-real, these commands run.",
  );
}
