import { getQueryRecipeActions } from "./query-recipes";

export function assertApplyAutoFixable(opts: {
  recipeId: string;
  force: boolean;
}): string | undefined {
  if (opts.force) return undefined;
  const actions = getQueryRecipeActions(opts.recipeId);
  if (actions === undefined || actions.length === 0) {
    return `codemap apply: recipe "${opts.recipeId}" has no actions with auto_fixable: true. Pass --force to apply anyway.`;
  }
  const fixable = actions.some((a) => a.auto_fixable === true);
  if (!fixable) {
    return `codemap apply: recipe "${opts.recipeId}" is not auto_fixable. Pass --force to apply anyway.`;
  }
  return undefined;
}

export function assertApplyAllowlist(opts: {
  recipeId: string;
  yes: boolean;
  force: boolean;
  allowlist: readonly string[] | undefined;
  ttyConfirmed?: boolean;
}): string | undefined {
  const list = opts.allowlist;
  if (list === undefined || list.length === 0) return undefined;
  if (opts.force || !opts.yes || opts.ttyConfirmed === true) return undefined;
  if (list.includes(opts.recipeId)) return undefined;
  return `codemap apply: recipe "${opts.recipeId}" is not in apply.autoApplyRecipes. Add it to config or pass --force.`;
}
