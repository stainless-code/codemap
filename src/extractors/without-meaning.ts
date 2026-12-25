import type { Node } from "oxc-parser";

type NodeType = Node["type"];

const IMPORTS_AND_EXPORTS: NodeType[] = [
  "ExportAllDeclaration",
  "ExportSpecifier",
  "ImportAttribute",
  "ImportDeclaration",
  "ImportDefaultSpecifier",
  "ImportNamespaceSpecifier",
  "ImportSpecifier",
  "TSExternalModuleReference",
  "TSImportEqualsDeclaration",
  "TSNamespaceExportDeclaration",
];

const EMPTY: NodeType[] = [
  "EmptyStatement",
  "Hashbang",
  "JSXClosingElement",
  "JSXClosingFragment",
  "JSXEmptyExpression",
  "JSXOpeningFragment",
];

const TYPES: NodeType[] = [
  "TSAbstractAccessorProperty",
  "TSAbstractMethodDefinition",
  "TSAbstractPropertyDefinition",
  "TSAnyKeyword",
  "TSArrayType",
  "TSBigIntKeyword",
  "TSBooleanKeyword",
  "TSCallSignatureDeclaration",
  "TSClassImplements",
  "TSConditionalType",
  "TSConstructSignatureDeclaration",
  "TSConstructorType",
  "TSDeclareFunction",
  "TSEmptyBodyFunctionExpression",
  "TSFunctionType",
  "TSImportType",
  "TSIndexSignature",
  "TSIndexedAccessType",
  "TSInferType",
  "TSInterfaceBody",
  "TSInterfaceDeclaration",
  "TSInterfaceHeritage",
  "TSIntersectionType",
  "TSIntrinsicKeyword",
  "TSJSDocNonNullableType",
  "TSJSDocNullableType",
  "TSJSDocUnknownType",
  "TSLiteralType",
  "TSMappedType",
  "TSMethodSignature",
  "TSNamedTupleMember",
  "TSNeverKeyword",
  "TSNullKeyword",
  "TSNumberKeyword",
  "TSObjectKeyword",
  "TSOptionalType",
  "TSParenthesizedType",
  "TSPropertySignature",
  "TSRestType",
  "TSStringKeyword",
  "TSSymbolKeyword",
  "TSTemplateLiteralType",
  "TSThisType",
  "TSTupleType",
  "TSTypeAliasDeclaration",
  "TSTypeAnnotation",
  "TSTypeLiteral",
  "TSTypeOperator",
  "TSTypeParameter",
  "TSTypeParameterDeclaration",
  "TSTypeParameterInstantiation",
  "TSTypePredicate",
  "TSTypeQuery",
  "TSTypeReference",
  "TSUndefinedKeyword",
  "TSUnionType",
  "TSUnknownKeyword",
  "TSVoidKeyword",
];

export const NODES_WITHOUT_MEANING: ReadonlySet<NodeType> = new Set([
  ...IMPORTS_AND_EXPORTS,
  ...EMPTY,
  ...TYPES,
]);

export const ONLY_AROUND_CODE: ReadonlySet<NodeType> = new Set<NodeType>([
  "BlockStatement",
  "ExportNamedDeclaration",
  "ExpressionStatement",
  "JSXExpressionContainer",
  "ParenthesizedExpression",
  "Program",
  "TSAsExpression",
  "TSInstantiationExpression",
  "TSNonNullExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
]);

const PLACE = ["end", "parent", "range", "start"];

const ONLY_FOR_TYPES = [
  "abstract",
  "accessibility",
  "declare",
  "definite",
  "implements",
  "override",
  "readonly",
  "returnType",
  "superTypeArguments",
  "typeAnnotation",
  "typeArguments",
  "typeParameters",
  "AccessorProperty.optional",
  "ArrayPattern.optional",
  "AssignmentPattern.optional",
  "Identifier.optional",
  "MethodDefinition.optional",
  "ObjectPattern.optional",
  "PropertyDefinition.optional",
  "RestElement.optional",
];

const ONLY_ANOTHER_WAY_TO_WRITE = [
  "raw",
  "JSXOpeningElement.selfClosing",
  "Property.shorthand",
  "TSModuleDeclaration.kind",
  "TemplateElement.tail",
];

const PART_OF_ANOTHER_PROPERTY = [
  "ExpressionStatement.directive",
  "Literal.bigint",
  "Literal.regex",
];

const IMPORTS_AND_EXPORTS_OF_CODE = [
  "ExportDefaultDeclaration.exportKind",
  "ExportNamedDeclaration.attributes",
  "ExportNamedDeclaration.exportKind",
  "ExportNamedDeclaration.source",
  "ExportNamedDeclaration.specifiers",
];

const ABOUT_THE_FILE = ["Program.hashbang", "Program.sourceType"];

export const PROPERTIES_WITHOUT_MEANING: ReadonlySet<string> = new Set([
  ...PLACE,
  ...ONLY_FOR_TYPES,
  ...ONLY_ANOTHER_WAY_TO_WRITE,
  ...PART_OF_ANOTHER_PROPERTY,
  ...IMPORTS_AND_EXPORTS_OF_CODE,
  ...ABOUT_THE_FILE,
]);

export const hasMeaning = (type: string, property: string): boolean =>
  !PROPERTIES_WITHOUT_MEANING.has(property) &&
  !PROPERTIES_WITHOUT_MEANING.has(`${type}.${property}`);
