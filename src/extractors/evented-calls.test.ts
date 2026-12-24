import { describe, expect, it } from "bun:test";

import { extractFileData } from "../parser";

const FILE = "src/bus.ts";

function extract(source: string) {
  return extractFileData(`/repo/${FILE}`, source, FILE).eventedCalls;
}

describe("eventedCallsExtractor", () => {
  it("records registrations and emit sites with a static receiver + event name", () => {
    const rows = extract(`
      const emitter = getEmitter();
      function onReady() {}
      emitter.on("ready", onReady);
      emitter.addListener("added", onReady);
      emitter.once("once", onReady);
      emitter.prependListener("first", onReady);
      emitter.emit("ready", 1);
    `);

    expect(
      rows.map((row) => [
        row.method,
        row.receiver,
        row.event_name,
        row.handler_name,
        row.handler_kind,
      ]),
    ).toEqual([
      ["on", "emitter", "ready", "onReady", "identifier"],
      ["addListener", "emitter", "added", "onReady", "identifier"],
      ["once", "emitter", "once", "onReady", "identifier"],
      ["prependListener", "emitter", "first", "onReady", "identifier"],
      ["emit", "emitter", "ready", null, null],
    ]);
    expect(rows[0]?.caller_name).toBe("<module>");
    expect(rows[0]?.caller_scope).toBe("<module>");
  });

  it("resolves a same-file const literal event name, even before its declaration", () => {
    const rows = extract(`
      const emitter = getEmitter();
      function onLate() {}
      function registerLate() {
        emitter.on(LATE, onLate);
      }
      const LATE = "late";
      function publishLate() {
        emitter.emit(LATE);
      }
    `);

    expect(rows.map((row) => [row.method, row.event_name])).toEqual([
      ["on", "late"],
      ["emit", "late"],
    ]);
    expect(rows[0]?.caller_name).toBe("registerLate");
    expect(rows[0]?.caller_scope).toBe("registerLate");
  });

  it("records member-path receivers and inline handlers", () => {
    const rows = extract(`
      class Service {
        private readonly bus = getBus();
        wire() {
          this.bus.on("tick", () => this.tick());
        }
        fire() {
          this.bus.emit("tick");
        }
      }
    `);

    expect(
      rows.map((row) => [row.method, row.receiver, row.event_name]),
    ).toEqual([
      ["on", "this.bus", "tick"],
      ["emit", "this.bus", "tick"],
    ]);
    expect(rows[0]?.handler_kind).toBe("inline");
    expect(rows[0]?.handler_name).toBeNull();
    expect(rows[0]?.caller_name).toBe("wire");
    expect(rows[1]?.caller_name).toBe("fire");
  });

  it("accepts substitution-free template literals", () => {
    const rows = extract(`
      const emitter = getEmitter();
      function onTpl() {}
      emitter.on(\`templated\`, onTpl);
      emitter.emit(\`templated\`);
    `);
    expect(rows.map((row) => row.event_name)).toEqual([
      "templated",
      "templated",
    ]);
  });

  it("ignores reassignable let / var event-name bindings", () => {
    const rows = extract(`
      const emitter = getEmitter();
      function handler() {}
      let LET_EVENT = "let-event";
      var VAR_EVENT = "var-event";
      function register() {
        emitter.on(LET_EVENT, handler);
        emitter.on(VAR_EVENT, handler);
      }
    `);

    expect(rows).toEqual([]);
  });

  it("drops dynamic event names, unknown handlers, and non-static receivers", () => {
    const rows = extract(`
      const emitter = getEmitter();
      function handler() {}
      function onDynamic(event: string) {
        emitter.on(event, handler);
        emitter.emit(event);
        emitter.emit(\`got-\${event}\`);
      }
      function onMemberHandler() {
        emitter.on("member", this.handler);
      }
      function onLocalCall() {
        getEmitter().on("chained", handler);
      }
      function onUnknownMethod() {
        emitter.attach("attached", handler);
      }
      const NON_LITERAL = makeEvent();
      function onNonLiteral() {
        emitter.on(NON_LITERAL, handler);
      }
      emitter["on"]("computed", handler);
    `);

    expect(rows).toEqual([]);
  });

  it("unwraps TS wrappers and private receivers", () => {
    const rows = extract(`
      import type { Emitter, Listener } from "./types";
      function onTick() {}
      class Service {
        #bus = makeBus();
        wire() { this.#bus.on("tick", onTick as Listener); }
        fire() { (this.#bus as Emitter).emit("tick"); }
      }
      function wireCast(bus: Emitter) { (bus as Emitter).on("tick", onTick); }
    `);

    expect(rows.map((row) => [row.method, row.receiver])).toEqual([
      ["on", "this.#bus"],
      ["emit", "this.#bus"],
      ["on", "bus"],
    ]);
  });

  it("binds same-file receiver identity to the declaration, not the receiver text", () => {
    const rows = extract(`
      function onTick() {}
      const bus = makeBus();
      class Alpha {
        bus = makeBus();
        wireAlpha() { this.bus.on("tick", onTick); }
        fireAlpha() { this.bus.emit("tick"); }
      }
      class Beta {
        bus = makeBus();
        fireBeta() { this.bus.emit("tick"); }
      }
      function wireLocal() {
        const emitter = makeBus();
        emitter.on("tick", onTick);
      }
      function fireLocal() {
        const emitter = makeBus();
        emitter.emit("tick");
      }
      function outer() {
        const emitter = makeBus();
        function wireNested() { emitter.on("tick", onTick); }
        function fireNested() { emitter.emit("tick"); }
      }
      function publishShared() { bus.emit("tick"); }
    `);
    const key = (caller: string) =>
      rows.find((row) => row.caller_name === caller)?.receiver_key;

    // `this.bus` in one class is the same declaration; another class is not.
    expect(key("wireAlpha")).toBe(key("fireAlpha"));
    expect(key("fireAlpha")).not.toBe(key("fireBeta"));
    // Two function-local `emitter` bindings are distinct declarations…
    expect(key("wireLocal")).not.toBe(key("fireLocal"));
    expect(key("wireLocal")).toMatch(/^local:\d+:emitter$/);
    // …while nested functions closing over one binding share it.
    expect(key("wireNested")).toBe(key("fireNested"));
    expect(key("publishShared")).toBe("local:0:bus");
  });

  it("marks import-bound receivers and refuses shadowing parameters", () => {
    const rows = extract(`
      import { bus } from "./events";
      function onPing() {}
      function registerShared() { bus.on("ping", onPing); }
      function publishShared() { bus.emit("ping"); }
      function publishShadow(bus: unknown) { (bus as Bus).emit("ping"); }
    `);
    const row = (caller: string) =>
      rows.find((entry) => entry.caller_name === caller);

    expect(row("registerShared")?.receiver_key).toBe("import:bus");
    expect(row("registerShared")?.receiver_import).toBe("bus");
    expect(row("publishShared")?.receiver_key).toBe("import:bus");
    expect(row("publishShadow")?.receiver_key).toMatch(/^local:\d+:bus$/);
    expect(row("publishShadow")?.receiver_import).toBeNull();
  });

  it("resolves event-name constants through the lexical scope", () => {
    const rows = extract(`
      const EVENT = "outer";
      function onEvent() {}
      function ownConst() {
        const EVENT = "own";
        bus.on(EVENT, onEvent);
        bus.emit(EVENT);
      }
      function outerConst() { bus.emit(EVENT); }
      function byParam(EVENT: string) { bus.emit(EVENT); }
      function reassigned() { let EVENT = "reassigned"; bus.emit(EVENT); }
    `);

    expect(rows.map((row) => [row.caller_name, row.event_name])).toEqual([
      ["ownConst", "own"],
      ["ownConst", "own"],
      ["outerConst", "outer"],
    ]);
  });

  it("drops handlers that do not resolve to a function binding in scope", () => {
    const rows = extract(`
      import { importedHandler } from "./handlers";
      function handler() {}
      function registerKnown() { bus.on("known", handler); }
      function registerImported() { bus.on("imported", importedHandler); }
      function registerLocal() {
        const cb = makeCallback();
        bus.on("local", cb);
      }
      function registerParam(handler: () => void) { bus.on("param", handler); }
      function registerGlobal() { bus.on("global", globalHandler); }
    `);

    expect(rows.map((row) => row.event_name)).toEqual([
      "known",
      "imported",
      "local",
    ]);
  });

  it("scopes constructor parameters to the constructor body", () => {
    const rows = extract(`
      import { bus } from "./events";
      function onCtor() {}
      function onWired() {}
      class Service {
        constructor(bus: LocalBus) {
          bus.on("ctor", onCtor);
        }
        wire() { bus.on("wired", onWired); }
      }
    `);
    const row = (caller: string) =>
      rows.find((entry) => entry.caller_name === caller);

    expect(row("wire")?.receiver_key).toBe("import:bus");
    expect(row("wire")?.receiver_import).toBe("bus");
    expect(row("constructor")?.receiver_key).toMatch(/^local:\d+:bus$/);
    expect(row("constructor")?.receiver_import).toBeNull();
  });

  it("resolves a handler named like a constructor parameter to the module function", () => {
    const rows = extract(`
      import { bus } from "./events";
      function handler() {}
      class Service {
        constructor(handler: () => void) { this.handler = handler; }
        wire() { bus.on("wired", handler); }
      }
    `);

    expect(rows.map((row) => [row.caller_name, row.event_name])).toEqual([
      ["wire", "wired"],
    ]);
  });

  it("attributes registrations inside unnamed callbacks to the enclosing named function", () => {
    const rows = extract(`
      function onLate() {}
      function wireLate() {
        setTimeout(() => {
          bus.on("late", () => onLate());
        }, 0);
      }
    `);

    expect(rows.map((row) => [row.method, row.caller_name])).toEqual([
      ["on", "wireLate"],
    ]);
  });

  it("lets a type or a type import of the same name shadow nothing", () => {
    const rows = extract(`
      import type { bus } from "./types";
      function onPing() {}
      const EVENT = "ping";
      function wire() {
        type EVENT = "other";
        bus.on(EVENT, onPing);
      }
    `);
    expect(rows.map((row) => [row.event_name, row.receiver_key])).toEqual([
      ["ping", "global:bus"],
    ]);
  });

  it("keeps a parameter that a var declares again", () => {
    const rows = extract(`
      function wire(handler: () => void) {
        var handler = handler ?? fallback;
        bus.on("ping", handler);
      }
    `);
    expect(rows).toEqual([]);
  });

  it("names no import for a member of an imported object", () => {
    const [row] = extract(`
      import { app } from "./app";
      app.bus.emit("ping");
    `);
    expect(row?.receiver_key).toBe("import:app.bus");
    expect(row?.receiver_import).toBeNull();
  });
});
