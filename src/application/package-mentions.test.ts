import { expect, it } from "bun:test";

import { namesInConfigFile } from "./package-mentions";

const LENGTH = 20_000_000;

it.each([
  ["string", `{ "image": "${"x".repeat(LENGTH)}", "plugins": ["zod"] }`],
  ["bare word", `{ a: ${"ab12".repeat(LENGTH / 4)}, "plugins": ["zod"] }`],
])(
  "finds the names after a very long %s",
  (_, text) => {
    const found = namesInConfigFile("tool.config.json", text, new Set(["zod"]));
    expect([...found.keys()]).toEqual(["zod"]);
  },
  10_000,
);
