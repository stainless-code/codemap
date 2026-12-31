import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { CodemapUserConfig as SettingsToday } from "../src/config-schema";
import type { CodemapUserConfig } from "./codemap/index.mjs";
import { pack } from "./pack";
import { PACKAGE, PLATFORMS, programFile } from "./platforms";

const TSC = join(import.meta.dirname, "../node_modules/typescript/bin/tsc");

/** Fails to compile when a setting is missing here or there, or is another type. */
type Same<A, B> = [Required<A>, B] extends [Required<B>, A] ? true : never;
const areSettingsTheSame: Same<CodemapUserConfig, SettingsToday> = true;

const RIGHT = `
import { readFileSync } from "node:fs";
import { defineConfig, type AnswerFormat, type Answers, type ErrorAnswer } from "${PACKAGE}";
import settings from "${PACKAGE}/config.schema.json" with { type: "json" };

export default defineConfig({ gates: [{ name: "a", sql: "SELECT 1", level: "note" }] });

const read = <T extends keyof Answers>(command: T): Answers[T] | ErrorAnswer =>
  JSON.parse(readFileSync(command, "utf8"));
const impact = read("impact");
export const lines = "error" in impact ? [] : impact.matches.map((one) => one.line_start ?? 0);
export const total: number | null = (read("query --summary") as Answers["query --summary"]).count;
export const format: AnswerFormat = 1;
export const title: string = settings.title;
`;
const WRONG = `
import { defineConfig, type Answers } from "${PACKAGE}";
defineConfig({ gate: [] });
export type A = Answers["nope"];
export const rows = (row: Answers["query"][number]): string => row["name"];
`;

describe.skipIf(process.platform === "win32")(
  "the types in the package",
  () => {
    const work = mkdtempSync(join(tmpdir(), "codemap-types-"));
    afterAll(() => rmSync(work, { recursive: true, force: true }));

    beforeAll(() => {
      const target = PLATFORMS[0]!;
      const program = join(
        work,
        "programs",
        target.target,
        programFile(target),
      );
      mkdirSync(join(program, ".."), { recursive: true });
      writeFileSync(program, "");
      chmodSync(program, 0o755);
      const [programs, out] = [join(work, "programs"), join(work, "out")];
      pack({ programs, out, version: "1.2.3", isPartial: true });
      const scope = join(work, "node_modules/@stainless-code");
      mkdirSync(scope, { recursive: true });
      symlinkSync(join(out, "npm/codemap"), join(scope, "codemap"));
      const types = join(import.meta.dirname, "../node_modules/@types");
      symlinkSync(types, join(work, "node_modules/@types"));
      writeFileSync(join(work, "package.json"), '{ "type": "module" }');
      writeFileSync(join(work, "right.ts"), RIGHT);
      writeFileSync(join(work, "wrong.ts"), WRONG);
    }, 60_000);

    test("scripts and configs use them, and mistakes are found", async () => {
      // It checks the types of the package themselves too.
      const child = Bun.spawn(
        ["node", TSC, "right.ts", "wrong.ts", "--strict", "--noEmit"].concat([
          "--types",
          "node",
          "--module",
          "nodenext",
        ]),
        { cwd: work, stdout: "pipe" },
      );
      const found = await child.stdout.text();
      const places = [...found.matchAll(/^(\S+)\((\d+),/gm)];
      expect(places.map(([, file, line]) => `${file}:${line}`)).toEqual([
        "wrong.ts:3",
        "wrong.ts:4",
        "wrong.ts:5",
      ]);
    }, 60_000);

    test("defineConfig works in modules and in CommonJS", async () => {
      const load = async (...code: string[]) => {
        const child = Bun.spawn(["node", ...code], {
          cwd: work,
          stdout: "pipe",
        });
        return (await child.stdout.text()).trim();
      };
      const print = `console.log(typeof defineConfig, defineConfig(7))`;
      const text = `import { defineConfig } from "${PACKAGE}"; ${print}`;
      expect(await load("--input-type=module", "-e", text)).toBe("function 7");
      const old = `const { defineConfig } = require("${PACKAGE}"); ${print}`;
      expect(await load("--input-type=commonjs", "-e", old)).toBe("function 7");
      const manifest = `console.log(require("${PACKAGE}/package.json").version)`;
      expect(await load("--input-type=commonjs", "-e", manifest)).toBe("1.2.3");
    });
  },
);

test("the settings are those of today", () => {
  expect(areSettingsTheSame).toBe(true);
});
