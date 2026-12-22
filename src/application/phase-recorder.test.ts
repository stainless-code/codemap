import { afterEach, beforeEach, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PhaseRecorder } from "./phase-recorder";

const previous = process.env.CODEMAP_PERFORMANCE_JSON;
let folder = "";

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "codemap-phases-"));
  process.env.CODEMAP_PERFORMANCE_JSON = join(folder, "report.json");
});

afterEach(() => {
  if (previous === undefined) delete process.env.CODEMAP_PERFORMANCE_JSON;
  else process.env.CODEMAP_PERFORMANCE_JSON = previous;
  rmSync(folder, { recursive: true, force: true });
});

it("names a phase from the start of the run", () => {
  const phases = new PhaseRecorder();
  try {
    expect(
      JSON.parse(readFileSync(join(folder, "report.json"), "utf8")),
    ).toEqual({ unfinished_phase: "other" });
  } finally {
    phases.stop();
  }
});
