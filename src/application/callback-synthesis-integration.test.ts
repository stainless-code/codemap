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

/**
 * Incremental parity corpus: one emitting file, two registering files. It gets
 * its own isolated root so a focused re-index can be compared with a full one.
 */
const PARITY_FILES: Record<string, string> = {
  "events.ts": `export type Listener = () => void;

export const bus = {
  on(_event: string, _handler: Listener): void {},
  emit(_event: string): void {},
};
`,
  "producer-b.ts": `import { bus } from "./events";

export function onB(): void {}

export function registerB(): void {
  bus.on("tick", onB);
}
`,
  "producer-c.ts": `import { bus } from "./events";

export function onC(): void {}

export function registerC(): void {
  bus.on("tick", onC);
}
`,
  "consumer.ts": `import { bus } from "./events";

export function publishTick(): void {
  bus.emit("tick");
}
`,
};

const PARITY_DIR = "src/bench/eventemitter-parity";

function writeParityCorpus(
  root: string,
  overrides: Record<string, string> = {},
) {
  const dir = join(root, PARITY_DIR);
  mkdirSync(dir, { recursive: true });
  const files = { ...PARITY_FILES, ...overrides };
  for (const [name, source] of Object.entries(files)) {
    writeFileSync(join(dir, name), source);
  }
}

const PARITY_EDGE_SQL = `SELECT file_path, caller_name, callee_name
   FROM calls
   WHERE provenance = 'heuristic' AND file_path LIKE '${PARITY_DIR}/%'
   ORDER BY file_path, caller_name, callee_name`;

const PARITY_ROOT = isolatedMinimalFixture();

/** The handler in `producer-b.ts` is renamed after the first pass. */
const PARITY_AFTER_EDIT: Record<string, string> = {
  "producer-b.ts": `import { bus } from "./events";

export function onB2(): void {}

export function registerB(): void {
  bus.on("tick", onB2);
}
`,
};

describe("callback synthesis integration — incremental parity", () => {
  it("matches a fresh full index after re-indexing one registration file", async () => {
    writeParityCorpus(PARITY_ROOT);

    const cm = await createCodemap({
      root: PARITY_ROOT,
      config: { synthesis: { heuristicCalls: true } },
    });
    await cm.index({ mode: "full", quiet: true });
    const before = (await cm.query(PARITY_EDGE_SQL)) as {
      callee_name: string;
    }[];
    expect(before.map((row) => row.callee_name)).toEqual(["onB", "onC"]);

    // Touch only the registering file; its handler is renamed.
    writeParityCorpus(PARITY_ROOT, PARITY_AFTER_EDIT);
    await cm.index({
      mode: "files",
      files: [`${PARITY_DIR}/producer-b.ts`],
      quiet: true,
    });
    const incrementalRows = await cm.query(PARITY_EDGE_SQL);
    expect(
      (incrementalRows as { callee_name: string }[]).map(
        (row) => row.callee_name,
      ),
    ).toEqual(["onB2", "onC"]);

    // The incremental result must equal a fresh full build of the same tree.
    await cm.index({ mode: "full", quiet: true });
    const fullRows = await cm.query(PARITY_EDGE_SQL);
    expect(incrementalRows).toEqual(fullRows);
  });
});

const BINDING_FILES: Record<string, string> = {
  "anonymous.ts": `import { bus } from "./local-emitter";

export function onLate(): void {}

export function wireLate(): void {
  setTimeout(() => {
    bus.on("late", () => onLate());
  }, 0);
}

export function publishLate(): void {
  bus.emit("late");
}
`,
  "shadowed.ts": `import { bus } from "./local-emitter";

export function handler(): void {}

export function registerParam(handler: () => void): void {
  bus.on("param", handler);
}

export function publishParam(): void {
  bus.emit("param");
}

export function publishShadow(bus: { emit(event: string): void }): void {
  bus.emit("shadow");
}

export function registerShadow(): void {
  bus.on("shadow", handler);
}
`,
};

describe("callback synthesis integration — binding scope", () => {
  it("attributes anonymous-callback handlers to the enclosing function and skips shadowed handlers and receivers", async () => {
    const dir = join(MINIMAL_ROOT, EMITTER_DIR);
    mkdirSync(dir, { recursive: true });
    for (const [name, source] of Object.entries(BINDING_FILES)) {
      writeFileSync(join(dir, name), source);
    }
    const bindingPaths = Object.keys(BINDING_FILES).map(
      (name) => `${EMITTER_DIR}/${name}`,
    );

    const cm = await createCodemap({
      root: MINIMAL_ROOT,
      config: { synthesis: { heuristicCalls: true } },
    });
    await cm.index({
      mode: "files",
      files: [...EMITTER_PATHS, ...bindingPaths],
      quiet: true,
    });
    const rows = (await cm.query(
      `SELECT file_path, caller_name, callee_name
       FROM calls WHERE provenance = 'heuristic'
         AND file_path IN ('${bindingPaths.join("','")}')
       ORDER BY file_path, callee_name`,
    )) as { file_path: string; caller_name: string; callee_name: string }[];

    expect(rows).toEqual([
      {
        file_path: `${EMITTER_DIR}/anonymous.ts`,
        caller_name: "publishLate",
        callee_name: "wireLate",
      },
    ]);
  });
});

/**
 * Module-scope registrations with an identifier handler: the edge targets the
 * handler symbol, so only *inline* module-scope handlers are unattributable.
 */
const MODULE_SCOPE_FILES: Record<string, string> = {
  "module-registration.ts": `import { bus } from "./local-emitter";

export function onModuleReady(): void {}

bus.on("module-ready", onModuleReady);
`,
  "module-consumer.ts": `import { bus } from "./local-emitter";

export function publishModuleReady(): void {
  bus.emit("module-ready");
}
`,
  "module-local.ts": `export type Listener = () => void;

export const localBus = {
  on(_event: string, _handler: Listener): void {},
  emit(_event: string): void {},
};

export function onLocalReady(): void {}

localBus.on("local-ready", onLocalReady);

export function publishLocalReady(): void {
  localBus.emit("local-ready");
}
`,
};

describe("callback synthesis integration — module-scope registrations", () => {
  it("keeps identifier handlers registered at module scope, same file and across files", async () => {
    const dir = join(MINIMAL_ROOT, EMITTER_DIR);
    mkdirSync(dir, { recursive: true });
    for (const [name, source] of Object.entries(MODULE_SCOPE_FILES)) {
      writeFileSync(join(dir, name), source);
    }
    const paths = Object.keys(MODULE_SCOPE_FILES).map(
      (name) => `${EMITTER_DIR}/${name}`,
    );

    const cm = await createCodemap({
      root: MINIMAL_ROOT,
      config: { synthesis: { heuristicCalls: true } },
    });
    await cm.index({
      mode: "files",
      files: [...EMITTER_PATHS, ...paths],
      quiet: true,
    });
    const rows = (await cm.query(
      `SELECT file_path, caller_name, callee_name
       FROM calls WHERE provenance = 'heuristic'
         AND file_path IN ('${paths.join("','")}')
       ORDER BY file_path, callee_name`,
    )) as { file_path: string; caller_name: string; callee_name: string }[];

    expect(rows).toEqual([
      {
        file_path: `${EMITTER_DIR}/module-consumer.ts`,
        caller_name: "publishModuleReady",
        callee_name: "onModuleReady",
      },
      {
        file_path: `${EMITTER_DIR}/module-local.ts`,
        caller_name: "publishLocalReady",
        callee_name: "onLocalReady",
      },
    ]);
  });
});

/**
 * Constructor parameters are filed on the constructor's own method scope, so a
 * scope walk from a sibling method never treats them as visible bindings.
 */
const CONSTRUCTOR_SCOPE_FILES: Record<string, string> = {
  "constructor-scope.ts": `import { bus } from "./local-emitter";

export type Listener = () => void;

export function onCtorShadow(): void {}

export function onCtorHandler(): void {}

export class ConstructorShadow {
  private readonly listener: Listener;

  constructor(
    bus: { on(event: string, listener: Listener): void },
    onCtorHandler: Listener,
  ) {
    this.listener = onCtorHandler;
    bus.on("ctor-local", onCtorHandler);
  }

  wire(): void {
    bus.on("ctor-shadow", onCtorShadow);
    bus.on("ctor-handler", onCtorHandler);
  }
}
`,
  "constructor-consumer.ts": `import { bus } from "./local-emitter";

export function publishCtorShadow(): void {
  bus.emit("ctor-shadow");
}

export function publishCtorHandler(): void {
  bus.emit("ctor-handler");
}
`,
};

describe("callback synthesis integration — constructor scope", () => {
  it("does not let constructor parameters shadow imports or handlers in sibling methods", async () => {
    const dir = join(MINIMAL_ROOT, EMITTER_DIR);
    mkdirSync(dir, { recursive: true });
    for (const [name, source] of Object.entries(CONSTRUCTOR_SCOPE_FILES)) {
      writeFileSync(join(dir, name), source);
    }
    const paths = Object.keys(CONSTRUCTOR_SCOPE_FILES).map(
      (name) => `${EMITTER_DIR}/${name}`,
    );

    const cm = await createCodemap({
      root: MINIMAL_ROOT,
      config: { synthesis: { heuristicCalls: true } },
    });
    await cm.index({
      mode: "files",
      files: [...EMITTER_PATHS, ...paths],
      quiet: true,
    });
    const rows = (await cm.query(
      `SELECT file_path, caller_name, callee_name
       FROM calls WHERE provenance = 'heuristic'
         AND file_path IN ('${paths.join("','")}')
       ORDER BY file_path, callee_name`,
    )) as { file_path: string; caller_name: string; callee_name: string }[];

    expect(rows).toEqual([
      {
        file_path: `${EMITTER_DIR}/constructor-consumer.ts`,
        caller_name: "publishCtorHandler",
        callee_name: "onCtorHandler",
      },
      {
        file_path: `${EMITTER_DIR}/constructor-consumer.ts`,
        caller_name: "publishCtorShadow",
        callee_name: "onCtorShadow",
      },
    ]);
  });
});
