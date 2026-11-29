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
});
