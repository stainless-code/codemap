import { createProjectPathNormalizer } from "../repo-paths";
import type { TypedPaths } from "../typed-paths";
import type { RecipeParam } from "./recipes-loader";

const PATH_PARAMS: ReadonlySet<string> = new Set([
  "define_in",
  "entry",
  "file",
  "file_path",
  "in_file",
  "path",
  "path_prefix",
  "target",
]);

const PATH_OR_NAME_PARAMS: ReadonlySet<string> = new Set([
  "entry",
  "module",
  "target",
]);

const PATH_OR_PATTERN_PARAMS: ReadonlySet<string> = new Set(["in", "outside"]);

const LIST_LIMITS: ReadonlySet<string> = new Set(["row_limit", "group_limit"]);

const CHANGED_FILES_SEPARATOR = "\u001e";

export function isListLimit(param: string): boolean {
  return LIST_LIMITS.has(param);
}

export function recipeParamValuesFromResolved(
  declared: RecipeParam[] | undefined,
  values: ResolvedRecipeParamValue[],
): RecipeParamValues {
  const out: RecipeParamValues = {};
  for (let i = 0; i < (declared ?? []).length; i++) {
    const param = declared![i]!;
    const value = values[i];
    if (value !== null && value !== undefined) out[param.name] = value;
  }
  return out;
}

export type RecipeParamValue = string | number | boolean;

export type ResolvedRecipeParamValue = string | number | null;

export type RecipeParamValues = Record<string, RecipeParamValue>;

export interface ResolveRecipeParamsOk {
  ok: true;
  values: ResolvedRecipeParamValue[];
}

export interface ResolveRecipeParamsError {
  ok: false;
  error: string;
}

export function parseParamsCli(value: string): RecipeParamValues {
  const out: RecipeParamValues = {};
  for (const part of value.split(",")) {
    const eq = part.indexOf("=");
    const key = eq === -1 ? part : part.slice(0, eq);
    const rawValue = eq === -1 ? "" : part.slice(eq + 1);
    if (key.length === 0) continue;
    out[key] = rawValue;
  }
  return out;
}

export function mergeParams(
  base: RecipeParamValues | undefined,
  next: RecipeParamValues,
): RecipeParamValues {
  return { ...base, ...next };
}

export function readTypedParams(
  params: RecipeParamValues | undefined,
  { inProject, inProjectIfFile }: TypedPaths,
): RecipeParamValues | undefined {
  if (params === undefined) return undefined;
  const read = (name: string, value: RecipeParamValue): RecipeParamValue => {
    if (typeof value !== "string") return value;
    const isSpecifier = name === "module" && value.startsWith(".");
    if (isSpecifier) return value;
    if (PATH_OR_NAME_PARAMS.has(name)) return inProjectIfFile(value);
    return PATH_PARAMS.has(name) || PATH_OR_PATTERN_PARAMS.has(name)
      ? inProject(value)
      : value;
  };
  return Object.fromEntries(
    Object.entries(params).map(([name, value]) => [name, read(name, value)]),
  );
}

export function noLimits(
  declared: readonly RecipeParam[] = [],
): RecipeParamValues {
  return Object.fromEntries(
    declared.flatMap(({ name, no_limit }) =>
      no_limit === undefined ? [] : [[name, no_limit]],
    ),
  );
}

export function resolveRecipeParams(opts: {
  recipeId: string;
  declared: RecipeParam[] | undefined;
  provided: RecipeParamValues | undefined;
  projectRoot?: string;
}): ResolveRecipeParamsOk | ResolveRecipeParamsError {
  const normalizePath = opts.projectRoot
    ? createProjectPathNormalizer(opts.projectRoot, {
        preserveUnchanged: true,
      })
    : undefined;
  const pathValue = (
    name: string,
    value: Exclude<ResolvedRecipeParamValue, null>,
  ): Exclude<ResolvedRecipeParamValue, null> => {
    if (normalizePath === undefined || typeof value !== "string") return value;
    if (name === "changed_files") {
      return value
        .split(CHANGED_FILES_SEPARATOR)
        .map((part) => normalizePath(part))
        .join(CHANGED_FILES_SEPARATOR);
    }
    return PATH_PARAMS.has(name)
      ? normalizePath(value.replace(/^(?:\.\/+)+/, ""))
      : value;
  };
  const declared = opts.declared ?? [];
  const provided = opts.provided ?? {};
  if (declared.length === 0) {
    const keys = Object.keys(provided);
    if (keys.length === 0) return { ok: true, values: [] };
    return {
      ok: false,
      error: `${prefix(opts.recipeId)} unknown param "${keys[0]}". This recipe declares no params.`,
    };
  }

  const declaredByName = new Map(declared.map((p) => [p.name, p]));
  for (const key of Object.keys(provided)) {
    if (!declaredByName.has(key)) {
      return {
        ok: false,
        error: `${prefix(opts.recipeId)} unknown param "${key}". ${declaredParamsSummary(declared)}`,
      };
    }
  }

  const values: ResolvedRecipeParamValue[] = [];
  for (const param of declared) {
    const raw = provided[param.name];
    if (raw === undefined) {
      if (param.default !== undefined) {
        const coercedDefault = coerceParamValue(
          param,
          param.default,
          opts.recipeId,
        );
        if (!coercedDefault.ok) return coercedDefault;
        values.push(pathValue(param.name, coercedDefault.value));
        continue;
      }
      if (param.required === true) {
        return {
          ok: false,
          error: `${prefix(opts.recipeId)} missing required param "${param.name}" (${param.type}). ${declaredParamsSummary(declared)}`,
        };
      }
      values.push(null);
      continue;
    }
    const coerced = coerceParamValue(param, raw, opts.recipeId);
    if (!coerced.ok) return coerced;
    values.push(pathValue(param.name, coerced.value));
  }
  return { ok: true, values };
}

function coerceParamValue(
  param: RecipeParam,
  raw: RecipeParamValue | null,
  recipeId: string,
):
  | { ok: true; value: Exclude<ResolvedRecipeParamValue, null> }
  | ResolveRecipeParamsError {
  if (raw === null) {
    return {
      ok: false,
      error: `${prefix(recipeId)} --params ${param.name} must not be null (omit the key for optional params).`,
    };
  }
  if (param.type === "string") {
    return { ok: true, value: String(raw) };
  }
  if (param.type === "number") {
    const n = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isFinite(n)) {
      return {
        ok: false,
        error: `${prefix(recipeId)} --params ${param.name}="${String(raw)}" is not a number.`,
      };
    }
    if (!Number.isInteger(n)) {
      return {
        ok: false,
        error: `${prefix(recipeId)} --params ${param.name}="${String(raw)}" must be an integer.`,
      };
    }
    return { ok: true, value: n };
  }
  if (typeof raw === "boolean") return { ok: true, value: raw ? 1 : 0 };
  if (raw === "true" || raw === "1" || raw === 1) {
    return { ok: true, value: 1 };
  }
  if (raw === "false" || raw === "0" || raw === 0) {
    return { ok: true, value: 0 };
  }
  return {
    ok: false,
    error: `${prefix(recipeId)} --params ${param.name}="${String(raw)}" is not a boolean (use true/false or 1/0).`,
  };
}

function declaredParamsSummary(params: RecipeParam[]): string {
  const rendered = params
    .map(
      (p) =>
        `${p.name} (${p.type}, ${p.required === true ? "required" : "optional"})`,
    )
    .join(", ");
  return `Declared params: ${rendered}.`;
}

function prefix(recipeId: string): string {
  return `codemap query --recipe ${recipeId}:`;
}
