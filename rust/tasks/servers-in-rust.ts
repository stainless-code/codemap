/**
 * For tests that start a server inside of the test: `createMcpServer` and
 * `handleRequest` pass everything on to the Rust program.
 */
import { afterAll, mock } from "bun:test";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";

import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

import * as httpServer from "../../src/application/http-server";
import * as mcpServer from "../../src/application/mcp-server";
import * as config from "../../src/config";
import * as runtime from "../../src/runtime";
import { giveToRust } from "./one-index";

interface Options {
  root: string;
  version: string;
  env?: NodeJS.ProcessEnv | undefined;
  host?: string;
  token?: string | undefined;
  stateDir?: string | undefined;
}

const folder = mkdtempSync(join(tmpdir(), "codemap-against-rust-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

/**
 * The settings that a test gives to the runtime, by project. Not of each config
 * that is resolved: `gate` also resolves the one of the base.
 */
const settings = new Map<string, string>();
export const settingsOf = (root: string) => settings.get(root);
const resolvedFrom = new WeakMap<object, { root?: string; given?: string }>();
const { resolveCodemapConfig } = config;
const { initCodemap } = runtime;
mock.module("../../src/config", () => ({
  ...config,
  resolveCodemapConfig(...args: Parameters<typeof resolveCodemapConfig>) {
    const resolved = resolveCodemapConfig(...args);
    const given = JSON.stringify(args[1] ?? {});
    resolvedFrom.set(resolved, { root: args[0], given });
    return resolved;
  },
}));
mock.module("../../src/runtime", () => ({
  ...runtime,
  initCodemap(resolved: Parameters<typeof initCodemap>[0]) {
    const { root, given } = resolvedFrom.get(resolved) ?? {};
    // The same folder, as the test and as the disk names it.
    for (const name of root === undefined ? [] : [root, resolved.root])
      if (given === undefined || given === "{}") settings.delete(name);
      else settings.set(name, given);
    initCodemap(resolved);
  },
}));

let files = 0;

/**
 * Whether the server finds what a test has set in the file of the project, as
 * for people. Some tests change that file later, and `--config` would hide it.
 */
function findsSettings(root: string, given: string): boolean {
  const file = join(root, ".codemap", "config.json");
  if (!existsSync(file)) return false;
  const written = JSON.parse(readFileSync(file, "utf8"));
  // It is on without being named.
  const wanted = Object.entries(JSON.parse(given)).filter(
    ([name, value]) => name !== "autoIndex" || value !== true,
  );
  return wanted.every(([name, value]) =>
    isDeepStrictEqual(written[name], value),
  );
}

function argsFor({ root, stateDir }: Options, command: string[]): string[] {
  const args = ["--root", root];
  if (stateDir !== undefined) args.push("--state-dir", stateDir);
  const given = settings.get(root);
  if (given !== undefined && !findsSettings(root, given)) {
    const file = join(folder, `${files++}.json`);
    mkdirSync(folder, { recursive: true });
    writeFileSync(file, given);
    args.push("--config", file);
  }
  return [...args, ...command, "--no-watch"];
}

function start(program: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  const child = spawn(program, args, {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  createInterface({ input: child.stderr }).on("line", (line) => {
    if (!/: listening on |, shutting down\.\.\.$/.test(line))
      console.error(line);
  });
  return child;
}

export function useServersOf(program: string, version: string): void {
  mock.module("../../src/application/mcp-server", () => ({
    ...mcpServer,
    createMcpServer(options: Options) {
      let child: ChildProcess;
      let client: Transport;
      return {
        async connect(transport: Transport) {
          client = transport;
          child = start(program, argsFor(options, ["mcp"]), options.env);
          transport.onmessage = (message) => {
            giveToRust();
            child.stdin!.write(`${JSON.stringify(message)}\n`);
          };
          createInterface({ input: child.stdout! }).on("line", (line) => {
            void transport.send(JSON.parse(line) as JSONRPCMessage);
          });
          await transport.start();
        },
        async close() {
          const ended = new Promise((done) => child.once("exit", done));
          child.stdin!.end();
          await ended;
          await client.close();
        },
      };
    },
  }));

  const servers = new Map<string, Promise<number>>();
  async function portOf(options: Options): Promise<number> {
    const { root, token, host = "127.0.0.1" } = options;
    const key = JSON.stringify([root, token, host, settings.get(root)]);
    let port = servers.get(key);
    if (port === undefined) {
      port = startHttp(program, options);
      servers.set(key, port);
    }
    return port;
  }

  mock.module("../../src/application/http-server", () => ({
    ...httpServer,
    async handleRequest(
      incoming: IncomingMessage,
      answer: ServerResponse,
      options: Options,
    ) {
      giveToRust();
      const port = await portOf(options);
      const from = `:${incoming.socket.localPort}`;
      const headers = { ...incoming.headers };
      if (headers.host?.endsWith(from) === true) {
        headers.host = `${headers.host.slice(0, -from.length)}:${port}`;
      }
      const { method, url } = incoming;
      const { host = "127.0.0.1" } = options;
      const passed = request({ host, port, method, path: url, headers });
      answer.once("close", () => passed.destroy());
      const reply = await new Promise<IncomingMessage>((done, fail) => {
        passed.once("response", done).once("error", fail);
        incoming.pipe(passed);
      });
      const chunks: Buffer[] = [];
      for await (const chunk of reply) chunks.push(chunk as Buffer);
      // A test makes up its own version.
      const own = Buffer.concat(chunks)
        .toString()
        .replace(`"version":"${version}"`, `"version":"${options.version}"`);
      for (const [name, value] of Object.entries(reply.headers)) {
        if (value !== undefined && name !== "content-length") {
          answer.setHeader(name, value);
        }
      }
      answer.setHeader("X-Codemap-Version", options.version);
      answer.statusCode = reply.statusCode!;
      answer.end(own);
    },
  }));
}

/** Its input closes with the test, however that ends. */
const UNTIL_INPUT_ENDS =
  'exec 3<&0; "$0" "$@" & server=$!; (cat <&3 > /dev/null; kill $server) & wait $server';

async function startHttp(program: string, options: Options): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address() as AddressInfo;
  await new Promise((done) => probe.close(done));
  const { host = "127.0.0.1", token } = options;
  const command = ["serve", "--host", host, "--port", String(port)];
  if (token !== undefined) command.push("--token", token);
  const args = [program, ...argsFor(options, command)];
  const child = start("sh", ["-c", UNTIL_INPUT_ENDS, ...args]);
  const url = `http://${host.includes(":") ? `[${host}]` : host}:${port}`;
  const isUp = () =>
    fetch(`${url}/health`).then(
      ({ ok }) => ok,
      () => false,
    );
  while (child.exitCode === null && !(await isUp())) await Bun.sleep(10);
  return port;
}
