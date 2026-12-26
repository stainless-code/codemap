import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import {
  appendToArray,
  readUtf8Strict,
  setObjectMember,
} from "../agents-init-jsonc";
import { assertNoOutsideSymlink } from "../agents-init-mcp";
import { findConfigFile, loadConfigFile } from "../config";
import type { CodemapUserConfig, ConfigLocation, GateConfig } from "../config";
import { isWithinProjectRoot } from "../path-containment";
import { writeToStateDir } from "./state-dir";

export interface StarterGate {
  asks: string;
  gate: GateConfig;
}

export const STARTER_GATES: readonly StarterGate[] = [
  {
    asks: "Which files are in an import cycle now and weren't before?",
    gate: {
      name: "New import cycles",
      recipe: "circular-imports",
      scope: "introduced",
      max: 0,
      level: "error",
    },
  },
  {
    asks: "Which functions have a cognitive complexity of 25 or more now and hadn't before?",
    gate: {
      name: "New complex functions",
      recipe: "functions-by-cognitive-complexity",
      params: { min_score: 25 },
      scope: "introduced",
      max: 0,
      level: "warning",
    },
  },
];

export interface StarterGatesAnswer {
  config_file: string;
  can_write: boolean;
  written: boolean;
  add: StarterGate[];
  skipped: { name: string; reason: string }[];
}

export async function initStarterGates(
  location: ConfigLocation & { root: string },
  write: boolean,
): Promise<StarterGatesAnswer> {
  const found = findConfigFile(location);
  const file =
    found ?? location.configFile ?? join(location.stateDir, "config.json");
  const config = found === undefined ? {} : await readConfig(found);
  const add: StarterGate[] = [];
  const skipped: StarterGatesAnswer["skipped"] = [];
  for (const starter of STARTER_GATES) {
    const reason = whySkipped(starter.gate, config.gates);
    if (reason === undefined) add.push(starter);
    else skipped.push({ name: starter.gate.name, reason });
  }
  const can_write = file.endsWith(".json");
  const written = write && can_write && add.length > 0;
  if (written) {
    const isInRoot = isWithinProjectRoot(location.root, file);
    const boundary = isInRoot ? location.root : dirname(file);
    assertNoOutsideSymlink(file, boundary, "the config file");
    const text = withGates(
      file,
      config,
      add.map(({ gate }) => gate),
    );
    writeToStateDir(dirname(file), () => {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
    });
  }
  return { config_file: file, can_write, written, add, skipped };
}

async function readConfig(file: string): Promise<CodemapUserConfig> {
  try {
    return await loadConfigFile(file);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const isNoJson = error instanceof SyntaxError && file.endsWith(".json");
    throw new Error(
      `codemap gate --init: ${file} can't be used, so nothing is added. ${isNoJson ? "It isn't plain JSON, where comments aren't allowed: " : ""}${reason}`,
      { cause: error },
    );
  }
}

function whySkipped(
  { name, recipe }: GateConfig,
  existing: readonly GateConfig[] = [],
): string | undefined {
  if (existing.some((gate) => gate.name === name)) {
    return "the config has a gate with this name";
  }
  const same = existing.find((gate) => gate.recipe === recipe);
  return same && `your gate "${same.name}" already asks ${recipe}`;
}

function withGates(
  file: string,
  config: CodemapUserConfig,
  gates: GateConfig[],
): string {
  if (!existsSync(file) || Object.keys(config).length === 0) {
    return `${JSON.stringify({ gates }, null, 2)}\n`;
  }
  const text = readUtf8Strict(file);
  if (!config.gates?.length) return setObjectMember(text, ["gates"], gates);
  return gates.reduce(
    (edited, gate) => appendToArray(edited, ["gates"], gate),
    text,
  );
}
