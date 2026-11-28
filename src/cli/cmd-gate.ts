import { runGates } from "../application/gate-engine";
import { getCodemapConfig } from "../runtime";
import type { BootstrapCodemapOpts } from "./bootstrap-codemap";
import { bootstrapCodemap } from "./bootstrap-codemap";
import { emitJsonError, emitJsonPayload } from "./emit-tool-result";

export async function runGateCmd(
  opts: BootstrapCodemapOpts,
  args: string[],
): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`Usage: codemap gate [--json] [--list]

Evaluate recipe or SQL gates declared in config.
  --json   Print the result as JSON.
  --list   List configured gates and their recipe ID or SQL without running them.

An error-level gate exits 1 when its row count exceeds its max.`);
    return;
  }

  const json = args.includes("--json");
  const list = args.includes("--list");
  try {
    const unknown = args.find((arg) => arg !== "--json" && arg !== "--list");
    if (unknown !== undefined)
      throw new Error(`codemap gate: unknown argument "${unknown}".`);

    await bootstrapCodemap(opts);
    const { gates, root } = getCodemapConfig();

    if (list) {
      const entries = gates.map(({ name, recipe, sql }) =>
        recipe !== undefined ? { name, recipe } : { name, sql },
      );
      if (json) emitJsonPayload(entries);
      else if (entries.length === 0) console.log("No gates configured.");
      else
        for (const { name, recipe, sql } of entries) {
          console.log(
            recipe === undefined
              ? `${name}: SQL ${sql}`
              : `${name}: recipe ${recipe}`,
          );
        }
      return;
    }

    const result = runGates(gates, root);
    if (json) {
      emitJsonPayload(result);
    } else {
      console.log(`Gates: ${result.status}`);
      for (const [index, gate] of result.gates.entries()) {
        console.log(
          `${gate.status}  ${gate.name} (${gate.level})  ${gate.count}/${gate.max}`,
        );
        const message = gates[index]?.message;
        if (gate.status === "fail" && message !== undefined)
          console.log(`  ${message}`);
      }
    }
    if (result.status === "fail") process.exitCode = 1;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (json) emitJsonError(message);
    else {
      console.error(message);
      process.exitCode = 1;
    }
  }
}
