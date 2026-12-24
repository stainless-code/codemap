import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export function resolveAgentsTemplateDir(): string {
  return join(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "templates",
    "agents",
  );
}
