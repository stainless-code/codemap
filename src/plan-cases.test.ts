import { expect, test } from "bun:test";
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { buildQueryPlan } from "./application/query-planner";
import type { BuildQueryPlanOpts } from "./application/query-planner";
import { resolveCodemapConfig } from "./config";
import { configureResolver } from "./resolver";
import { initCodemap } from "./runtime";
import { resetRuntimeForTest } from "./test-helpers/runtime-reset";
import { tempDirs } from "./test-helpers/temp-dirs";

const FILE = join(
  import.meta.dir,
  "../rust/crates/codemap_plan/tests/cases.json",
);

interface PlanCase {
  name: string;
  write: Record<string, string>;
  link?: Record<string, string>;
  ask: Pick<BuildQueryPlanOpts, "anchor" | "params" | "plan">;
  is?: { files: string[] | string; notes: string[][] };
  here?: { files: string[]; why: string };
}

const makeFolder = tempDirs();

function choose({ write, link = {}, ask }: PlanCase): PlanCase["is"] {
  const top = realpathSync(makeFolder("codemap-plan-case-"));
  const placeFor = (path: string): string => {
    mkdirSync(dirname(join(top, path)), { recursive: true });
    return join(top, path);
  };
  for (const [path, text] of Object.entries(write)) {
    writeFileSync(placeFor(path), text);
  }
  for (const [path, target] of Object.entries(link)) {
    symlinkSync(target, placeFor(path));
  }
  resetRuntimeForTest();
  const root = join(top, "project");
  const config = resolveCodemapConfig(root, undefined);
  initCodemap(config);
  configureResolver(root, config.tsconfigPath);
  const plan = buildQueryPlan({
    ...(JSON.parse(
      JSON.stringify(ask).replaceAll("<top>", top),
    ) as PlanCase["ask"]),
    mentionsOnly: true,
    root,
    databasePath: join(root, "state", "index.db"),
  });
  return {
    files: plan.mode === "full" ? plan.fullReason! : plan.files,
    notes: plan.notes.map(({ kind, value }) => [
      kind,
      value.replaceAll(top, "<top>"),
    ]),
  };
}

const cases = JSON.parse(readFileSync(FILE, "utf8")) as PlanCase[];
if (process.env["UPDATE_CASES"]) {
  for (const one of cases) one.is = choose(one);
  writeFileSync(FILE, `${JSON.stringify(cases, null, 2)}\n`);
}

test.each(cases)(
  "the Rust version has to choose the same files: $name",
  (one) => {
    if (process.platform === "win32") return;
    expect(choose(one)).toEqual(one.is!);
  },
);
