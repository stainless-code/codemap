import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { createCodemap } from "../api";
import { isolatedMinimalFixture } from "../test-helpers/minimal-fixture";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

installCodemapTestTeardown();

const MINIMAL_ROOT = isolatedMinimalFixture();
const JSX_PATHS = [
  "src/bench/jsx-synthesis/PageShell.tsx",
  "src/bench/jsx-synthesis/ChildCard.tsx",
];

/**
 * Emitter fixtures are written into the isolated corpus at run time so the
 * shared `fixtures/minimal` corpus (golden counts, churn seeds) stays stable.
 */
const EMITTER_DIR = "src/bench/eventemitter-synthesis";
const EMITTER_FILES: Record<string, string> = {
  "local-emitter.ts": `export type Listener = () => void;

export class LocalEmitter {
  private readonly listeners = new Map<string, Listener[]>();

  on(event: string, listener: Listener): void {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
  }

  addListener(event: string, listener: Listener): void {
    this.on(event, listener);
  }

  emit(event: string): void {
    for (const listener of this.listeners.get(event) ?? []) {
      listener();
    }
  }
}

export const bus = new LocalEmitter();

const emitter = new LocalEmitter();
const READY = "ready";

export function onReady(): void {}

export function onAdded(): void {}

export function registerReady(): void {
  emitter.on(READY, onReady);
}

export function registerAdded(): void {
  emitter.addListener("added", onAdded);
}

export function onInline(): void {}

export function registerInline(): void {
  emitter.on("inline", () => onInline());
}

export function publishReady(): void {
  emitter.emit("ready");
}

export function publishAdded(): void {
  emitter.emit("added");
}

export function publishInline(): void {
  emitter.emit("inline");
}

export function publishDynamic(event: string): void {
  emitter.emit(event);
}

export function publishMissing(): void {
  emitter.emit("missing");
}
`,
  "producer.ts": `import { bus } from "./local-emitter";

export function onPing(): void {}

export function registerPing(): void {
  bus.on("ping", onPing);
}
`,
  "consumer.ts": `import { bus } from "./local-emitter";

export function publishPing(): void {
  bus.emit("ping");
}
`,
};

function writeEmitterFixtures() {
  const dir = join(MINIMAL_ROOT, EMITTER_DIR);
  mkdirSync(dir, { recursive: true });
  for (const [name, source] of Object.entries(EMITTER_FILES)) {
    writeFileSync(join(dir, name), source);
  }
}

writeEmitterFixtures();

const EMITTER_PATHS = Object.keys(EMITTER_FILES).map(
  (name) => `${EMITTER_DIR}/${name}`,
);

const EMITTER_EDGE_SQL = `SELECT file_path, caller_name, callee_name, provenance
   FROM calls
   WHERE provenance = 'heuristic'
     AND file_path LIKE '${EMITTER_DIR}/%'
   ORDER BY file_path, callee_name`;

describe("callback synthesis integration (fixtures/minimal)", () => {
  it("indexes JSX parent→child heuristic edge when synthesis is on", async () => {
    const cm = await createCodemap({
      root: MINIMAL_ROOT,
      config: { synthesis: { heuristicCalls: true } },
    });
    await cm.index({ mode: "files", files: [...JSX_PATHS], quiet: true });
    const rows = (await cm.query(
      `SELECT file_path, caller_name, callee_name, provenance
       FROM calls WHERE provenance = 'heuristic'
         AND file_path = 'src/bench/jsx-synthesis/PageShell.tsx'
       ORDER BY callee_name`,
    )) as {
      file_path: string;
      caller_name: string;
      callee_name: string;
      provenance: string;
    }[];
    expect(rows.length).toBe(1);
    expect(rows[0]?.caller_name).toBe("PageShell");
    expect(rows[0]?.callee_name).toBe("ChildCard");
  });

  it("excludes heuristic rows from Moat-A call filter", async () => {
    const cm = await createCodemap({
      root: MINIMAL_ROOT,
      config: { synthesis: { heuristicCalls: true } },
    });
    await cm.index({ mode: "files", files: [...JSX_PATHS], quiet: true });
    const rows = (await cm.query(
      `SELECT COUNT(*) AS n FROM calls
       WHERE file_path = 'src/bench/jsx-synthesis/PageShell.tsx'
         AND caller_name = 'PageShell' AND callee_name = 'ChildCard'
         AND (provenance IS NULL OR provenance = 'ast')`,
    )) as { n: number }[];
    expect(rows[0]?.n).toBe(0);
  });

  it("synthesizes handler edges from matching emit sites when synthesis is on", async () => {
    const cm = await createCodemap({
      root: MINIMAL_ROOT,
      config: { synthesis: { heuristicCalls: true } },
    });
    await cm.index({ mode: "files", files: [...EMITTER_PATHS], quiet: true });
    const rows = (await cm.query(EMITTER_EDGE_SQL)) as {
      file_path: string;
      caller_name: string;
      callee_name: string;
      provenance: string;
    }[];
    expect(
      rows.map((row) => [row.file_path, row.caller_name, row.callee_name]),
    ).toEqual([
      [`${EMITTER_DIR}/consumer.ts`, "publishPing", "onPing"],
      [`${EMITTER_DIR}/local-emitter.ts`, "publishAdded", "onAdded"],
      [`${EMITTER_DIR}/local-emitter.ts`, "publishReady", "onReady"],
      [`${EMITTER_DIR}/local-emitter.ts`, "publishInline", "registerInline"],
    ]);
    expect(rows.every((row) => row.provenance === "heuristic")).toBe(true);
  });

  it("emits no heuristic edges when synthesis is off", async () => {
    const cm = await createCodemap({
      root: MINIMAL_ROOT,
      config: { synthesis: { heuristicCalls: false } },
    });
    await cm.index({ mode: "files", files: [...EMITTER_PATHS], quiet: true });
    const rows = (await cm.query(EMITTER_EDGE_SQL)) as {
      callee_name: string;
    }[];
    expect(rows).toEqual([]);
  });
});
