import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import type { ImpactResult } from "../application/impact-engine";
import type { ExploreComposeResult } from "../application/trace-engine";
import { askHttp, askMcp } from "../test-helpers/ask-server";
import { createRenameProject } from "../test-helpers/rename-project";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

installCodemapTestTeardown();

const FILES: Record<string, string> = {
  "package.json": "{}",

  "store.ts": `export function setDays() {}
export function sure() { setDays(); }
export function behindSure() { sure(); }`,
  "form.ts": `import { useStore } from "some-package";
const { setDays } = useStore();
export function onChange() { setDays(); }
export function page() { onChange(); }
export function both() { onChange(); behindBoth(); }
export function behindBoth() { onChange(); }`,
  "sure-too.ts": `import { sure } from "./store";
import { onChange } from "./form";
export function mixed() { onChange(); sure(); }`,

  "nightly.ts": `import type { Job } from "./job";
export class Nightly implements Job { start() {} }`,
  "job.ts": `export interface Job { start(): void; }
export function begin(job: Job) { job.start(); }`,
  "scheduler.ts": `import { useJobs } from "some-package";
const { begin } = useJobs();
export function schedule() { begin(); }`,

  "alone.ts": `export function alone() {}
export function callsAlone() { alone(); }`,
};

let project: ReturnType<typeof createRenameProject>;

const ask = async <T>(...args: string[]): Promise<T> =>
  JSON.parse((await project.run(args)).out) as T;

const impact = (target: string, ...args: string[]) =>
  ask<ImpactResult>("impact", target, "--direction", "up", "--json", ...args);

const rows = ({ matches }: Pick<ImpactResult, "matches">) =>
  matches.map(({ depth, edge, name, via_base, by_name }) =>
    [depth, edge, name, via_base && "via base", by_name && "by name"]
      .filter(Boolean)
      .join(" "),
  );

const CALLERS_OF_SET_DAYS = [
  "1 called_by sure",
  "2 called_by behindSure",
  "2 called_by mixed",
  "1 called_by_name onChange by name",
  "2 called_by behindBoth by name",
  "2 called_by both by name",
  "2 called_by page by name",
];

beforeAll(async () => {
  project = createRenameProject();
  await project.index(FILES);
});

afterAll(() => project.remove());

describe("callers that only have the name in common with the target", () => {
  it("are marked with the callers behind them, after the certain ones", async () => {
    expect(rows(await impact("setDays"))).toEqual(CALLERS_OF_SET_DAYS);
    expect(rows(await impact("setDays", "--in", "store.ts"))).toEqual(
      CALLERS_OF_SET_DAYS,
    );
  });

  it("are certain when the target is the local name itself", async () => {
    const result = await impact("setDays", "--in", "form.ts", "--depth", "1");
    expect(rows(result)).toEqual(["1 called_by onChange"]);
    expect(result).not.toHaveProperty("note");
  });

  it("are certain when the project doesn't define the name", async () => {
    const result = await impact("useJobs");
    expect(rows(result)).toEqual(["1 called_by <module>"]);
    expect(result).not.toHaveProperty("note");
  });

  it("come after the callers through an interface", async () => {
    expect(rows(await impact("start", "--in", "nightly.ts"))).toEqual([
      "1 called_via_base begin via base",
      "2 called_by_name schedule by name",
    ]);
  });

  it("aren't listed behind an interface that is left out", async () => {
    const { matches } = await impact(
      "start",
      "--in",
      "nightly.ts",
      "--skip-via-base",
    );
    expect(matches).toEqual([]);
  });

  it("are named at the start of the answer, which can still be complete", async () => {
    const { out } = await project.run([
      "impact",
      "setDays",
      "--direction",
      "up",
    ]);
    expect(out.split("\n").slice(1, 6)).toEqual([
      "# `onChange` in form.ts and 3 more are found by a name only (`by_name`). They may call something else.",
      "  [1] up called_by sure (store.ts)",
      "  [2] up called_by behindSure (store.ts)",
      "  [2] up called_by mixed (sure-too.ts)",
      "  [1] up called_by_name onChange (form.ts) (by name)",
    ]);
    const { note, summary } = await impact("begin");
    expect(note).toBe(
      "`schedule` in scheduler.ts is found by a name only (`by_name`). It may call something else.",
    );
    expect(summary.terminated_by).toBe("exhausted");
  });

  it("don't bring a note when there are none", async () => {
    const result = await impact("alone");
    expect(rows(result)).toEqual(["1 called_by callsAlone"]);
    expect(result).not.toHaveProperty("note");
  });

  it("have the mark in explore, over MCP and over HTTP", async () => {
    const { rows: neighbours } = await ask<ExploreComposeResult>(
      "explore",
      "setDays",
      "--in",
      "store.ts",
    );
    expect(
      neighbours.flatMap(({ name, by_name }) => (by_name ? [name] : [])),
    ).toEqual(["onChange"]);

    const args = { target: "setDays", direction: "up" };
    const [mcp] = await askMcp(project.root, "impact", args);
    expect(rows(JSON.parse(mcp!) as ImpactResult)).toEqual(CALLERS_OF_SET_DAYS);
    const http = await askHttp(project.root, "impact", args);
    expect(rows(JSON.parse(http.body) as ImpactResult)).toEqual(
      CALLERS_OF_SET_DAYS,
    );
  });
});
