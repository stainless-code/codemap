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

import type { ImpactResult } from "../application/impact-engine";
import { askHttp, askMcp } from "../test-helpers/ask-server";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

installCodemapTestTeardown();

const indexTs = join(import.meta.dir, "..", "index.ts");

const numbered = (count: number, line: (n: number) => string): string =>
  Array.from({ length: count }, (_, n) => line(n)).join("\n");

const FILES: Record<string, string> = {
  "orders.ts": `
export class OrderService {
  remove() {}
  clear(): void;
  clear(all: boolean): void;
  clear() { this.remove(); }
}
export function openOrders() {}`,
  "shop.ts": `
export * from "./orders";`,
  "audit.ts": `
import { openOrders } from "./orders";
export function audit() { openOrders().clear(); }`,
  "controller.ts": `
import { OrderService } from "./orders";
export class OrdersController {
  constructor(private readonly orders: OrderService) {}
  clearAll(cache) { this.orders.clear(); cache.clear(); }
}`,
  "account.ts": `
import { OrderService } from "./shop";
export function closeAccount(cache) {
  const { orderService } = services(OrderService);
  cache.clear();
  orderService.clear();
}`,
  "lazy.ts": `
export async function nightly() {
  const orders = create(await import("./orders"));
  orders.clear();
  orders.clear();
}`,
  "cache.ts": `
export function wipe(cache) { cache.clear(); }`,
  "account.test.ts": `
import { OrderService } from "./orders";
describe("orders", () => { it("clears", () => { mock(OrderService).clear(); }); });`,

  "alone.ts": `
export function onlyHere() {}
export function callsIt() { onlyHere(); }`,
  "far.ts": `
export class Radio { tune() {} }`,
  "near.ts": `
export function hum(piano) { piano.tune(); }`,

  "lamp.ts": `
export class Lamp { glow() {} }`,
  "room.ts": `
import { Lamp } from "./lamp";
export function light(any) { new Lamp().glow(); any.glow(); }`,

  "stores.ts": `
function write() {}
export function makeStore() { return { save() { write(); } }; }
export function makeDraft() { return { save() {} }; }`,
  "form.ts": `
import { makeStore } from "./stores";
export function submit() { const { save } = makeStore(); save(); }`,

  "many.ts": `
export class Busy { ping() {} }`,
  "pings.ts": `
import { Busy } from "./many";
${numbered(32, (n) => `export function ping${n}(b) { b.ping(); b.ping(); b.ping(); b.ping(); }`)}`,
  "wide.ts": `
export class Wide { reach() {} }`,
  ...Object.fromEntries(
    Array.from({ length: 100 }, (_, n) => [
      `${"long".repeat(15)}${String(n).padStart(3, "0")}.ts`,
      `
import { Wide } from "./wide";
export function go(w) { w.reach(); }`,
    ]),
  ),

  "a/twin.ts": "export function twin() {}",
  "b/twin.ts": "export function twin() {}",
  "b/other.ts": "export function twin() {}",
};

let root: string;

function run(...args: string[]) {
  const { exitCode, stdout, stderr } = Bun.spawnSync(
    [process.execPath, indexTs, ...args],
    {
      env: { ...process.env, CODEMAP_ROOT: root },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  return { exitCode, stdout: stdout.toString(), stderr: stderr.toString() };
}

const up = (target: string, ...args: string[]): ImpactResult =>
  JSON.parse(
    run("impact", target, "--direction", "up", "--json", ...args).stdout,
  );

const places = ({ possible_calls }: ImpactResult) =>
  possible_calls?.places.map(
    (p) =>
      `${p.file_path}:${p.line_start} ${p.caller_name} ${p.callee_name} x${p.calls} > ${p.may_call.join(", ")}`,
  );

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "impact-possible-")));
  writeFileSync(join(root, "package.json"), "{}");
  for (const [path, text] of Object.entries(FILES)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), `${text.trimStart()}\n`);
  }
  expect(run("--full").exitCode).toBe(0);
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("impact: calls that may lead to a function of the walk", () => {
  it("names the places in files that import the class or its file, for each step", () => {
    const result = up("remove");
    expect(result.matches.map((m) => m.name)).toEqual(["clear", "clearAll"]);
    expect(places(result)).toEqual([
      "account.ts:5 closeAccount orderService.clear x2 > OrderService.clear",
      "audit.ts:2 audit openOrders().clear x1 > OrderService.clear",
      "lazy.ts:3 nightly orders.clear x2 > OrderService.clear",
      "account.test.ts:2 <module> mock().clear x1 > OrderService.clear",
    ]);
    expect(result.not_checked).toEqual({
      same_name: [{ name: "clear", uses: 1 }],
    });
    expect(result.summary.terminated_by).toBe("callers_may_be_missing");
  });

  it("names a method with overloads once", () => {
    const { possible_calls } = up("clear");
    expect(possible_calls?.places[0]?.may_call).toEqual(["OrderService.clear"]);
  });

  it("says exhausted when no call is left open", () => {
    const result = up("onlyHere");
    expect(result.summary.terminated_by).toBe("exhausted");
    expect(result.warning).toBeUndefined();
    expect(result.possible_calls).toBeUndefined();
  });

  it("names a call in a file that doesn't know the class, when few have the name", () => {
    expect(places(up("tune"))).toEqual([
      "near.ts:1 hum piano.tune x1 > Radio.tune",
    ]);
  });

  it("names no place whose caller is in the list already", () => {
    const result = up("glow");
    expect(result.matches.map((m) => m.name)).toEqual(["light"]);
    expect(result.possible_calls).toBeUndefined();
    expect(result.summary.terminated_by).toBe("exhausted");
  });

  it("names a function taken out of an object, and its creator", () => {
    const result = up("write");
    expect(places(result)).toEqual([
      "form.ts:2 submit save x1 > makeStore.save",
    ]);
    expect(result.not_checked?.creators).toEqual([
      { name: "makeStore", file_path: "stores.ts", line_start: 2 },
    ]);
  });

  it("looks only at functions whose callers were looked for", () => {
    const result = up("remove", "--depth", "1");
    expect(result.summary.terminated_by).toBe("depth");
    expect(result.possible_calls).toBeUndefined();
  });

  it("names the first places in full, the next ones by file and line, and counts the rest", () => {
    const ping = up("ping");
    expect(ping.possible_calls?.places).toHaveLength(10);
    expect(ping.possible_calls?.more_places).toEqual([
      "pings.ts:12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31,32,33",
    ]);
    expect(ping.possible_calls?.places_left_out).toBeUndefined();
    expect(ping.not_checked).toEqual({
      same_name: [{ name: "ping", uses: 100, more_uses: true }],
    });
    const wide = up("reach").possible_calls;
    expect(wide?.places).toHaveLength(10);
    expect(wide?.more_places).toHaveLength(67);
    expect(wide?.places_left_out).toBe(23);
  });

  it("comes first in the terminal and over MCP", async () => {
    const lines = run("impact", "remove", "--direction", "up").stdout;
    const warning =
      "Callers may be missing from this list. codemap can't tell what `orderService.clear` calls in account.ts:5, and 3 more like it. Read these places in `possible_calls`. Where one calls a function of the list, run impact for the function around it too.";
    expect(lines.split("\n")[1]).toBe(`# ${warning}`);
    expect(lines).toContain(
      "account.ts:5 closeAccount: orderService.clear() may call OrderService.clear",
    );
    expect(lines).toContain("terminated_by=callers_may_be_missing");
    const [answer] = await askMcp(root, "impact", {
      target: "remove",
      direction: "up",
    });
    expect(answer).toStartWith(`{"warning":${JSON.stringify(warning)}`);
  });
});

describe("impact --in", () => {
  const inFile = (path: string) =>
    run("impact", "twin", "--in", path, "--json");

  it("takes a plain file name that fits one file", () => {
    const { target } = JSON.parse(inFile("other.ts").stdout) as ImpactResult;
    expect(target.matched_in).toEqual(["b/other.ts"]);
  });

  it("is an error that names the files when none fits", () => {
    const { exitCode, stdout } = inFile("a/other.ts");
    expect(exitCode).toBe(1);
    expect(JSON.parse(stdout)).toEqual({
      error:
        'No file "a/other.ts" defines "twin". Use the path of a file that does: a/twin.ts, b/other.ts, b/twin.ts.',
    });
  });

  it("is an error that names the files when several fit", () => {
    expect(JSON.parse(inFile("twin.ts").stdout)).toEqual({
      error:
        '2 files called "twin.ts" define "twin". Use the path of the one you mean: a/twin.ts, b/twin.ts.',
    });
  });

  it("is an error when nothing has the name, also over HTTP and MCP", async () => {
    const error = 'No indexed file defines "nobody".';
    for (const args of [
      { target: "nobody", in: "a/twin.ts" },
      { target: "nobody" },
    ]) {
      const [mcp] = await askMcp(root, "impact", args);
      expect(JSON.parse(mcp!)).toEqual({ error });
      const http = await askHttp(root, "impact", args);
      expect(http.status).toBe(400);
      expect(JSON.parse(http.body)).toEqual({ error });
    }
  });
});
