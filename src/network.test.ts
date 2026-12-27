import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const NETWORK =
  /\bfetch\s*\(|\bBun\.(?:connect|listen|serve|udpSocket)\b|\b(?:WebSocket|EventSource|XMLHttpRequest)\b|(?:from|import\(|require\()\s*["'](?:node:)?(?:https?|http2|net|tls|dgram|undici)["']/;

test("only the download of a pinned version and the server on this machine use the network", () => {
  const files = readdirSync(import.meta.dirname, {
    recursive: true,
    encoding: "utf8",
  })
    .map((file) => file.replaceAll("\\", "/"))
    .filter(
      (file) =>
        file.endsWith(".ts") &&
        !file.endsWith(".test.ts") &&
        !file.startsWith("test-helpers/"),
    )
    .filter((file) =>
      NETWORK.test(readFileSync(join(import.meta.dirname, file), "utf8")),
    );
  expect(files.toSorted()).toEqual([
    "application/http-server.ts",
    "cli/version-pin.ts",
  ]);
});
