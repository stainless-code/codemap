import type { CodemapUserConfig } from "./types/config.mjs";

export type { CodemapUserConfig };
export type { AnswerFormat, Answers, ErrorAnswer } from "./types/answers.mjs";

/**
 * Gives `export default defineConfig({ ... })` in `.codemap/config.ts` its types.
 * Codemap checks the config when it loads the file.
 */
export declare const defineConfig: (
  config: CodemapUserConfig,
) => CodemapUserConfig;
