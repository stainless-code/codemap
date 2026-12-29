import type { PropertyKey } from "oxc-parser";

function identifierKeyName(key: PropertyKey): string | null {
  if (key.type === "Identifier" || key.type === "PrivateIdentifier") {
    return key.name;
  }
  return null;
}

export function propertyKeyName(key: PropertyKey): string | number | null {
  const identifierName = identifierKeyName(key);
  if (identifierName) return identifierName;
  if (
    key.type === "Literal" &&
    (typeof key.value === "string" || typeof key.value === "number")
  ) {
    return key.value;
  }
  return null;
}

export function memberName(key: PropertyKey, computed: boolean): string | null {
  if (computed && key.type !== "Literal") return null;
  return propertyKeyName(key)?.toString() || null;
}
