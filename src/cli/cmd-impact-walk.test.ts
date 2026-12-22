/**
 * `impact --depth 0` on graphs with far more paths than nodes (#438). Each run
 * is a child process, so a walk that follows every path is killed at the limit
 * and fails the test instead of hanging the suite.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createCodemap } from "../api";
import type { ImpactResult } from "../application/impact-engine";
import { handleImpact } from "../application/tool-handlers";
import { resolveCodemapConfig } from "../config";
import { initCodemap } from "../runtime";
import { openCodemapDatabase } from "../sqlite-db";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

installCodemapTestTeardown();

const indexTs = join(import.meta.dir, "..", "index.ts");

/** Following every path needs minutes for 12 layers and years for the ring. */
const WALK_LIMIT_MS = 30_000;
const LAYERS = 12;
const WIDTH = 6;
const RING = 16;

let root: string;

function codemap(args: string[]): string {
  const proc = Bun.spawnSync([process.execPath, indexTs, ...args], {
    env: { ...process.env, CODEMAP_ROOT: root },
    stdout: "pipe",
    stderr: "pipe",
    timeout: WALK_LIMIT_MS,
    killSignal: "SIGKILL",
  });
  if (proc.exitCode !== 0) {
    throw new Error(
      `codemap ${args.join(" ")} exited ${proc.exitCode ?? proc.signalCode}: ${proc.stderr.toString()}`,
    );
  }
  return proc.stdout.toString();
}

function impact(target: string, ...args: string[]): ImpactResult {
  return JSON.parse(
    codemap(["impact", target, "--depth", "0", "--json", ...args]),
  ) as ImpactResult;
}

/** A module that imports and calls the function of every module in `deps`. */
function writeModule(name: string, deps: string[]): void {
  writeFileSync(
    join(root, "src", `${name}.ts`),
    [
      ...deps.map((dep) => `import { ${dep} } from "./${dep}";`),
      `export function ${name}() { ${deps.map((dep) => `${dep}();`).join(" ")} }`,
    ].join("\n"),
  );
}

const layer = (l: number) =>
  Array.from({ length: WIDTH }, (_, w) => `layer${l}_${w}`);
const ring = Array.from({ length: RING }, (_, i) => `ring${i}`);

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "impact-walk-")));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "package.json"), "{}");
  for (let l = 0; l < LAYERS; l++) {
    for (const name of layer(l)) writeModule(name, l > 0 ? layer(l - 1) : []);
  }
  for (const name of ring) {
    writeModule(
      name,
      ring.filter((other) => other !== name),
    );
  }
  codemap(["--full"]);
}, 60_000);

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("impact --depth 0 on a layered graph", () => {
  for (const [kind, bottom, top] of [
    ["file", "src/layer0_0.ts", `src/layer${LAYERS - 1}_0.ts`],
    ["symbol", "layer0_0", `layer${LAYERS - 1}_0`],
  ] as const) {
    for (const [direction, target] of [
      ["up", bottom],
      ["down", top],
    ] as const) {
      it(
        `returns every ${kind} ${direction} from ${target}`,
        () => {
          const { matches, summary } = impact(target, "--direction", direction);
          expect(summary).toEqual({
            nodes: (LAYERS - 1) * WIDTH,
            max_depth_reached: LAYERS - 1,
            by_kind: { [kind]: (LAYERS - 1) * WIDTH },
            terminated_by: "exhausted",
          });
          // Each layer is one hop further away than the last.
          for (let depth = 1; depth < LAYERS; depth++) {
            const l = direction === "up" ? depth : LAYERS - 1 - depth;
            expect(
              matches
                .filter((m) => m.depth === depth)
                .map((m) => (kind === "file" ? m.file_path : m.name)),
            ).toEqual(
              layer(l).map((n) => (kind === "file" ? `src/${n}.ts` : n)),
            );
          }
        },
        WALK_LIMIT_MS + 5_000,
      );
    }
  }

  it(
    "returns the nearest nodes first when --limit cuts the walk",
    () => {
      const { matches, summary } = impact(
        "src/layer0_0.ts",
        "--direction",
        "up",
        "--limit",
        "4",
      );
      expect(matches.map((m) => m.file_path)).toEqual(
        layer(1)
          .slice(0, 4)
          .map((n) => `src/${n}.ts`),
      );
      expect(summary.terminated_by).toBe("limit");
    },
    WALK_LIMIT_MS + 5_000,
  );
});

describe("impact --depth 0 where every module imports and calls every other", () => {
  for (const target of ["src/ring0.ts", "ring0"]) {
    it(
      `finishes for ${target} and leaves the target out`,
      () => {
        const { matches, summary } = impact(target);
        expect(summary).toMatchObject({
          nodes: (RING - 1) * 2,
          max_depth_reached: 1,
          terminated_by: "exhausted",
        });
        expect(matches.some((m) => (m.name ?? m.file_path) === target)).toBe(
          false,
        );
      },
      WALK_LIMIT_MS + 5_000,
    );
  }
});

describe("impact while another process writes the index", () => {
  const args = { target: "layer3_0", direction: "up", depth: 1 } as const;
  const names = layer(4);

  it("answers from the last committed index", async () => {
    const writer = openCodemapDatabase(join(root, ".codemap", "index.db"));
    try {
      writer.run("BEGIN IMMEDIATE");
      writer.run("DELETE FROM calls");

      const cli = JSON.parse(
        codemap([
          "impact",
          args.target,
          "--direction",
          "up",
          "--depth",
          "1",
          "--json",
        ]),
      ) as ImpactResult;
      expect(cli.matches.map((m) => m.name)).toEqual(names);

      initCodemap(resolveCodemapConfig(root, undefined));
      const tool = await handleImpact(args);
      expect(tool).toMatchObject({
        ok: true,
        payload: { matches: names.map((name) => ({ name })) },
      });
    } finally {
      writer.run("ROLLBACK");
      writer.close();
    }
  });

  it("answers from an in-memory index", async () => {
    const cm = await createCodemap({ root, ephemeral: true });
    try {
      await cm.index({ mode: "full", quiet: true });
      expect(await handleImpact(args)).toMatchObject({
        ok: true,
        payload: { matches: names.map((name) => ({ name })) },
      });
    } finally {
      await cm.closeAsync();
    }
  });
});
