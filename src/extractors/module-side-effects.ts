import type { TierExtractor } from "./types";

export const moduleSideEffectsExtractor: TierExtractor = {
  tierId: "module-side-effects",
  register(visitor, ctx) {
    const { scopes } = ctx;

    function markModuleSideEffect() {
      if (ctx.moduleHasSideEffects) return;
      const recorded = scopes.getRecorded();
      let scopeId = scopes.lookupScopeId();
      while (scopeId !== 0) {
        const scope = recorded[scopeId]!;
        if (
          scope.kind !== "namespace" &&
          scope.owner_symbol_name &&
          !scopes.isMemberFunction(scopeId)
        ) {
          return;
        }
        scopeId = scope.parent_local_id ?? 0;
      }
      ctx.moduleHasSideEffects = true;
    }

    Object.assign(visitor, {
      CallExpression: markModuleSideEffect,
      AssignmentExpression: markModuleSideEffect,
      NewExpression: markModuleSideEffect,
      UpdateExpression: markModuleSideEffect,
    });
  },
};
