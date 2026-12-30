export type ValueType = TypeName | ValuePath | KnownProperties;

type TypeName = string;

interface KnownProperties {
  readonly [property: string]: ValueType;
}

export type ValuePath = readonly [ValueRoot, ...ValueStep[]];

export type ValueRoot =
  | VariableName
  | {
      readonly type: ValueType;
      readonly without?: readonly string[];
      readonly isReplaceable?: true;
    }
  | { readonly import: string }
  | { readonly this: ClassScopeId; readonly isStatic?: true }
  | FirstArgument
  | TypeOfConstructors;

type VariableName = string;

type ClassScopeId = number;

interface FirstArgument {
  readonly argument: ConstructorTypes;
}

interface TypeOfConstructors {
  readonly constructs: ConstructorTypes;
}

type ConstructorTypes = readonly TypeName[];

type PropertyStep = `.${string}`;

type CallStep = readonly [firstArgument?: ValueType];

export type ValueStep = PropertyStep | CallStep | "new" | "await" | "promise";

export function isValuePath(type: ValueType): type is ValuePath {
  return Array.isArray(type);
}

export function withStep(
  type: ValueType | undefined,
  step: ValueStep,
): ValueType | undefined {
  if (type === undefined) return undefined;
  if (!isValuePath(type)) {
    if (typeof type !== "string" && isProperty(step)) {
      return ownProperty(type, step.slice(1));
    }
    return [{ type }, step];
  }
  if (step === "await" && type.at(-1) === "promise") {
    const [root, ...steps] = type;
    const before = steps.slice(0, -1);
    return before.length === 0 &&
      typeof root === "object" &&
      "type" in root &&
      root.without === undefined
      ? root.type
      : [root, ...before];
  }
  return [...type, step];
}

export function isProperty(step: ValueStep): step is PropertyStep {
  return typeof step === "string" && step.startsWith(".");
}

export function elementOf(
  type: ValueType | undefined,
  index: number,
): ValueType | undefined {
  return typeof type === "object" && !isValuePath(type)
    ? ownProperty(type, String(index))
    : undefined;
}

export function ownProperty(
  type: KnownProperties,
  name: string,
): ValueType | undefined {
  return Object.hasOwn(type, name) ? type[name] : undefined;
}

export function namesIn(type: ValueType): string[] {
  if (typeof type === "string") return [type.split(".")[0]!];
  if (!isValuePath(type)) return Object.values(type).flatMap(namesIn);
  const [root, ...steps] = type;
  const names = steps.flatMap((step) =>
    typeof step === "object" && step[0] !== undefined ? namesIn(step[0]) : [],
  );
  if (typeof root === "string") return [root, ...names];
  if ("type" in root) return [...namesIn(root.type), ...names];
  if ("argument" in root) return [...root.argument, ...names];
  if ("constructs" in root) return [...root.constructs, ...names];
  return names;
}

export const isReplaceable = (type: ValueType | undefined): boolean =>
  type !== undefined &&
  isValuePath(type) &&
  typeof type[0] === "object" &&
  "isReplaceable" in type[0];

export function parseValueType(json: string | null): ValueType | undefined {
  return json === null ? undefined : (JSON.parse(json) as ValueType);
}
