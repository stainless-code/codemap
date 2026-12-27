import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { join } from "node:path";

import { writeProjectFiles } from "../test-helpers/git-repo";
import { tempDirs } from "../test-helpers/temp-dirs";

const CLI = join(import.meta.dir, "../index.ts");
const RECIPES = [
  "unimported-exports",
  "exported-functions-without-callers",
] as const;

const makeDir = tempDirs();

function createProject(files: Record<string, string>) {
  const root = realpathSync(makeDir("codemap-aliases-"));
  writeProjectFiles(root, files);
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [CLI, "--root", root, ...args], {
      encoding: "utf8",
    });
  const messageOf = (recipe: string) => {
    const { status, stdout, stderr } = run(
      "query",
      "--json",
      "--recipe",
      recipe,
    );
    expect(status, stderr || stdout).toBe(0);
    return stderr.split("\n").find((line) => line.includes("unsafe"));
  };
  return { root, run, messageOf };
}

const PRICE = "export function price() {}\n";
const usePrice = (source: string) =>
  `import { price } from "${source}";\nregister(price());\n`;

describe("aliases of a tsconfig that a framework generates", () => {
  const kit = {
    "tsconfig.json": '{ "extends": "./.svelte-kit/tsconfig.json" }',
    "src/lib/price.ts": PRICE,
    "src/lib/labels.json": "{}",
    "src/lib/Button.svelte": "<button />",
    "src/routes/+page.svelte": `<script>
${usePrice("$lib/price")}
import Button from "$lib/Button.svelte";
import labels from "$lib/labels.json";
import logo from "$lib/logo.svg";
import { browser } from "$app/environment";
import { z } from "zod";
</script>`,
    "src/environment.ts": "export const own = 1;\n",
    "src/zod.ts": "export const own = 2;\n",
    "src/service-worker.ts": 'import { version } from "$service-worker";\n',
    "src/cart.ts": usePrice("$lib/price.js"),
  };

  it.each(RECIPES)("%s names the imports and the missing file", (recipe) => {
    expect(createProject(kit).messageOf(recipe)).toEndWith(
      "This list is unsafe: 3 imports through aliases can't be followed to the source, so code that only they use is listed as unused. Top: $lib/Button.svelte (1), $lib/price (1), $lib/price.js (1). The tsconfig needs `.svelte-kit/tsconfig.json`, which doesn't exist. Installing the dependencies usually creates it. Then run `codemap --full`.",
    );
  });

  it("a gate says the same", () => {
    const project = createProject({
      ...kit,
      ".codemap/config.json": JSON.stringify({
        gates: [
          { name: "Unused", recipe: "unimported-exports", level: "error" },
        ],
      }),
    });
    const { stdout, stderr } = project.run("gate");
    expect(stdout, stderr).toContain(
      "3 imports through aliases can't be followed",
    );
  });

  it("is silent once the file exists", () => {
    const project = createProject(kit);
    expect(project.messageOf("unimported-exports")).toBeDefined();
    writeProjectFiles(project.root, {
      ".svelte-kit/tsconfig.json":
        '{ "compilerOptions": { "paths": { "$lib/*": ["../src/lib/*"] } } }',
    });
    project.run("--full");
    expect(project.messageOf("unimported-exports")).toBeUndefined();
  });

  it("finds the missing files of Nuxt, which the tsconfig references", () => {
    const project = createProject({
      "tsconfig.json": JSON.stringify({
        files: [],
        references: [
          { path: "./.nuxt/tsconfig.app.json" },
          { path: "./.nuxt/tsconfig.server.json" },
        ],
      }),
      "app/utils/price.ts": PRICE,
      "app/i18n.ts": "export const own = 1;\n",
      "shared/types/index.ts": "export type Price = number;\n",
      "app/pages/index.vue": `<script setup lang="ts">
${usePrice("~/utils/price")}
import type { Price } from "#shared/types";
import { ref } from "#imports";
import { NuxtLink } from "#components";
import { useI18n } from "#i18n";
import icons from "~icons/utils/price";
import pwa from "virtual:utils/price";
</script>`,
    });
    const [all, functions] = RECIPES.map(project.messageOf);
    expect(all).toContain(
      "2 imports through aliases can't be followed to the source, so code that only they use is listed as unused. Top: #shared/types (1), ~/utils/price (1). The tsconfig needs `.nuxt/tsconfig.app.json` and 1 more, which don't exist. Installing the dependencies usually creates them.",
    );
    expect(functions).toContain("1 import through an alias can't be followed");
    expect(functions).not.toContain("#shared/types");
  });
});

describe("aliases of a tsconfig that another one references", () => {
  it("count for the files it includes, also for .vue", () => {
    const paths = { "~/*": ["../app/*"] };
    const project = createProject({
      "tsconfig.json": JSON.stringify({
        files: [],
        references: [{ path: "./.nuxt/tsconfig.app.json" }],
      }),
      ".nuxt/tsconfig.app.json": JSON.stringify({
        compilerOptions: { paths },
        include: ["../app/**/*"],
      }),
      "app/utils/price.ts": PRICE,
      "app/pages/index.vue": `<script setup>\n${usePrice("~/utils/price")}</script>`,
    });
    expect(project.messageOf("unimported-exports")).toBeUndefined();
    writeProjectFiles(project.root, {
      "scripts/print.vue": `<script setup>\n${usePrice("~/utils/price")}</script>`,
    });
    project.run("--full");
    expect(project.messageOf("unimported-exports")).toContain(
      "1 import through",
    );
  });
});

describe("aliases without a generated tsconfig", () => {
  it("asks for the paths when no config names the alias", () => {
    const project = createProject({
      "src/lib/price.ts": PRICE,
      "src/shop.ts": usePrice("@/lib/price"),
      "src/index.ts": 'export * from "@@/src/lib/price";\n',
      "src/lazy.ts": 'import("~/lib/price").then(register);\n',
    });
    expect(project.messageOf("unimported-exports")).toEndWith(
      "3 imports through aliases can't be followed to the source, so code that only they use is listed as unused. Top: @@/src/lib/price (1), @/lib/price (1), ~/lib/price (1). Say in `paths` of the tsconfig or `imports` of the package.json where the aliases lead. Then run `codemap --full`.",
    );
  });

  it("knows a name that looks like a package only when a config declares it", () => {
    const project = createProject({
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          paths: {
            "components/*": ["./build/components/*"],
            react: ["./node_modules/preact/compat"],
          },
        },
      }),
      "src/components/price.ts": PRICE,
      "src/react.ts": "export const own = 1;\n",
      "src/shop.ts": `${usePrice("components/price")}import React from "react";\nimport helper from "helpers/price";\n`,
    });
    const message = project.messageOf("unimported-exports");
    expect(message).toContain("1 import through an alias can't be followed");
    expect(message).toContain("Top: components/price (1).");
  });

  it("is one message together with own packages", () => {
    const project = createProject({
      "packages/lib/package.json": '{"name":"@acme/lib"}',
      "packages/lib/src/index.ts": PRICE,
      "packages/web/src/lib/price.ts": PRICE,
      "packages/web/src/shop.ts":
        usePrice("@acme/lib") + usePrice("$lib/price"),
    });
    expect(project.messageOf("unimported-exports")).toEndWith(
      "This list is unsafe: 1 import of the project's own packages and 1 import through an alias can't be followed to the source, so code that only they use is listed as unused. Top: @acme/lib (1), $lib/price (1). If the dependencies aren't installed, install them. Say in `paths` of the tsconfig or `imports` of the package.json where the aliases lead. Then run `codemap --full`.",
    );
  });

  it.each([
    [
      "every alias resolves",
      { "src/shop.ts": usePrice("@/lib/price"), "src/lib/price.ts": PRICE },
    ],
    [
      "only a generated file is missing",
      {
        "src/shop.ts": usePrice("@/generated/client"),
        "src/lib/price.ts": PRICE,
      },
    ],
  ])("says nothing when %s", (_, files) => {
    const project = createProject({
      "tsconfig.json":
        '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }',
      ...files,
    });
    expect(project.messageOf("unimported-exports")).toBeUndefined();
  });
});
