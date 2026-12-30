//! Which token each node of ESTree has, and which of its fields hold others.

use Part::{Always, Either, Flag, Other, Word};
use TokenKind::{Block, Definite, JsxContainer, JsxText, Literal, Named, Nothing, Template};

#[derive(Clone, Copy)]
pub(super) struct Shape {
    pub kind: TokenKind,
    /// The fields with nodes in them, in the order of `visitorKeys` in the npm
    /// package. oxc writes them in the same order.
    pub children: &'static [&'static str],
    /// The fields that the token says something about.
    pub parts: &'static [Part],
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum TokenKind {
    /// Only what is inside of it counts.
    Nothing,
    /// This text, and then the parts.
    Named(&'static str),
    /// A block in a list, or the body of an arrow function. Any other one is part
    /// of the node around it.
    Block,
    /// `let a!: string`
    Definite,
    Literal,
    Template,
    JsxText,
    /// `{…}`, and nothing for `{/* a comment */}`
    JsxContainer,
}

#[derive(Clone, Copy)]
pub(super) enum Part {
    /// The value.
    Word(&'static str),
    /// `:optional` for `true`, and `:optional+` for `+`.
    Flag(&'static str),
    /// `:value`, unless it is the usual one.
    Other(&'static str, &'static str),
    Either(&'static str, &'static str, &'static str),
    Always(&'static str),
}

impl Part {
    pub(super) const fn field(self) -> &'static str {
        match self {
            Word(field) | Flag(field) | Other(field, _) | Either(field, ..) => field,
            Always(_) => "",
        }
    }

    /// `value` is JSON, or empty if the node has no such field.
    pub(super) fn write(self, value: &str, out: &mut String) {
        let text = value.trim_matches('"');
        let is_missing = matches!(value, "" | "null" | "false");
        match self {
            Word(_) => out.push_str(text),
            Flag(_) | Other(..) if is_missing => {}
            Flag(field) => {
                out.push(':');
                out.push_str(field);
                out.push_str(if value == "true" { "" } else { text });
            }
            Other(_, usual) if text == usual => {}
            Other(..) => {
                out.push(':');
                out.push_str(text);
            }
            Either(_, yes, no) => out.push_str(if is_missing { no } else { yes }),
            Always(text) => out.push_str(text),
        }
    }
}

const fn node(kind: TokenKind, children: &'static [&'static str], parts: &'static [Part]) -> Shape {
    Shape { kind, children, parts }
}

const FUNCTION: &[&str] = &["id", "typeParameters", "params", "returnType", "body"];
const SIGNATURE: &[&str] = &["typeParameters", "params", "returnType"];
const CLASS: &[&str] = &[
    "decorators",
    "id",
    "typeParameters",
    "superClass",
    "superTypeArguments",
    "implements",
    "body",
];
const FIELD: &[&str] = &["decorators", "key", "typeAnnotation", "value"];
const ABSTRACT_FIELD: &[&str] = &["decorators", "key", "typeAnnotation"];
const CALL: &[&str] = &["callee", "typeArguments", "arguments"];

const IMPORTED: &[Part] = &[Other("importKind", "value")];
const EXPORTED: &[Part] = &[Other("exportKind", "value")];
const RUNS: &[Part] = &[Flag("async"), Flag("generator")];
const FIELD_PARTS: &[Part] = &[
    Flag("static"),
    Other("accessibility", ""),
    Flag("override"),
    Flag("optional"),
    Flag("readonly"),
    Flag("declare"),
    Flag("definite"),
    Flag("computed"),
];

#[expect(clippy::too_many_lines, reason = "one line for each node")]
#[expect(clippy::match_same_arms, reason = "in the order of the npm package")]
pub(super) fn shape_of(node_type: &str) -> Shape {
    match node_type {
        "DebuggerStatement" => node(Named("debugger"), &[], &[]),
        "EmptyStatement" => node(Named("empty"), &[], &[]),
        "Literal" => {
            node(Literal, &[], &[Word("value"), Word("raw"), Word("regex"), Word("bigint")])
        }
        "PrivateIdentifier" => node(Named("id:#"), &[], &[Word("name")]),
        "Super" => node(Named("super"), &[], &[]),
        "TemplateElement" => node(Template, &[], &[Word("value")]),
        "ThisExpression" => node(Named("this"), &[], &[]),
        "JSXClosingFragment" => node(Named("jsx:fragment:close"), &[], &[]),
        "JSXIdentifier" => node(Named("jsx:"), &[], &[Word("name")]),
        "JSXOpeningFragment" => node(Named("jsx:fragment:open"), &[], &[]),
        "JSXText" => node(JsxText, &[], &[Word("value")]),
        "TSAnyKeyword" => node(Named("ts:any"), &[], &[]),
        "TSBigIntKeyword" => node(Named("ts:bigint"), &[], &[]),
        "TSBooleanKeyword" => node(Named("ts:boolean"), &[], &[]),
        "TSIntrinsicKeyword" => node(Named("ts:intrinsic"), &[], &[]),
        "TSNeverKeyword" => node(Named("ts:never"), &[], &[]),
        "TSNullKeyword" => node(Named("ts:null"), &[], &[]),
        "TSNumberKeyword" => node(Named("ts:number"), &[], &[]),
        "TSObjectKeyword" => node(Named("ts:object"), &[], &[]),
        "TSStringKeyword" => node(Named("ts:string"), &[], &[]),
        "TSSymbolKeyword" => node(Named("ts:symbol"), &[], &[]),
        "TSThisType" => node(Named("ts:this"), &[], &[]),
        "TSUndefinedKeyword" => node(Named("ts:undefined"), &[], &[]),
        "TSUnknownKeyword" => node(Named("ts:unknown"), &[], &[]),
        "TSVoidKeyword" => node(Named("ts:void"), &[], &[]),

        "AccessorProperty" => node(Named("field:accessor"), FIELD, FIELD_PARTS),
        "ArrayExpression" => node(Named("array"), &["elements"], &[]),
        "ArrayPattern" => {
            node(Named("pattern:array"), &["decorators", "elements", "typeAnnotation"], &[])
        }
        "ArrowFunctionExpression" => {
            node(Named("fn:arrow"), &["typeParameters", "params", "returnType", "body"], RUNS)
        }
        "AssignmentExpression" => node(Named("assign:"), &["left", "right"], &[Word("operator")]),
        "AssignmentPattern" => {
            node(Named("pattern:default"), &["decorators", "left", "right", "typeAnnotation"], &[])
        }
        "AwaitExpression" => node(Named("await"), &["argument"], &[]),
        "BinaryExpression" => node(Named("bin:"), &["left", "right"], &[Word("operator")]),
        "BlockStatement" => node(Block, &["body"], &[]),
        "BreakStatement" => node(Named("break"), &["label"], &[]),
        "CallExpression" => node(Named("call"), CALL, &[Flag("optional")]),
        "CatchClause" => node(Named("catch"), &["param", "body"], &[]),
        "ChainExpression" => node(Named("chain"), &["expression"], &[]),
        "ClassBody" => node(Nothing, &["body"], &[]),
        "ClassDeclaration" => node(Named("class"), CLASS, &[Flag("abstract"), Flag("declare")]),
        "ClassExpression" => node(Named("class:expr"), CLASS, &[Flag("abstract"), Flag("declare")]),
        "ConditionalExpression" => node(Named("cond"), &["test", "consequent", "alternate"], &[]),
        "ContinueStatement" => node(Named("continue"), &["label"], &[]),
        "Decorator" => node(Named("decorator"), &["expression"], &[]),
        "DoWhileStatement" => node(Named("do"), &["body", "test"], &[]),
        "ExportAllDeclaration" => {
            node(Named("export:*"), &["exported", "source", "attributes"], EXPORTED)
        }
        "ExportDefaultDeclaration" => node(Named("export:default"), &["declaration"], &[]),
        "ExportNamedDeclaration" => {
            node(Named("export"), &["declaration", "specifiers", "source", "attributes"], EXPORTED)
        }
        "ExportSpecifier" => node(Named("export:spec"), &["local", "exported"], EXPORTED),
        "ExpressionStatement" => node(Nothing, &["expression"], &[]),
        "ForInStatement" => node(Named("for-in"), &["left", "right", "body"], &[]),
        "ForOfStatement" => node(Named("for-of"), &["left", "right", "body"], &[Flag("await")]),
        "ForStatement" => node(Named("for"), &["init", "test", "update", "body"], &[]),
        "FunctionDeclaration" => {
            node(Named("fn"), FUNCTION, &[Flag("async"), Flag("generator"), Flag("declare")])
        }
        "FunctionExpression" => node(Named("fn:expr"), FUNCTION, RUNS),
        "Identifier" => {
            node(Named("id:"), &["decorators", "typeAnnotation"], &[Word("name"), Flag("optional")])
        }
        "IfStatement" => node(Named("if"), &["test", "consequent", "alternate"], &[]),
        "ImportAttribute" => node(Named("import:attribute"), &["key", "value"], &[]),
        "ImportDeclaration" => {
            node(Named("import"), &["specifiers", "source", "attributes"], IMPORTED)
        }
        "ImportDefaultSpecifier" => node(Named("import:default"), &["local"], &[]),
        "ImportExpression" => node(Named("import()"), &["source", "options"], &[]),
        "ImportNamespaceSpecifier" => node(Named("import:ns"), &["local"], &[]),
        "ImportSpecifier" => node(Named("import:spec"), &["imported", "local"], IMPORTED),
        "LabeledStatement" => node(Named("label"), &["label", "body"], &[]),
        "LogicalExpression" => node(Named("logic:"), &["left", "right"], &[Word("operator")]),
        "MemberExpression" => node(
            Named("member"),
            &["object", "property"],
            &[Either("computed", "[]", ""), Flag("optional")],
        ),
        "MetaProperty" => node(Named("meta"), &["meta", "property"], &[]),
        "MethodDefinition" => node(
            Named("method:"),
            &["decorators", "key", "value"],
            &[
                Word("kind"),
                Flag("static"),
                Other("accessibility", ""),
                Flag("override"),
                Flag("optional"),
                Flag("computed"),
            ],
        ),
        "NewExpression" => node(Named("new"), CALL, &[]),
        "ObjectExpression" => node(Named("object"), &["properties"], &[]),
        "ObjectPattern" => {
            node(Named("pattern:object"), &["decorators", "properties", "typeAnnotation"], &[])
        }
        "Program" => node(Nothing, &["body"], &[]),
        "Property" => node(
            Named("prop:"),
            &["key", "value"],
            &[Word("kind"), Flag("computed"), Flag("method"), Flag("shorthand")],
        ),
        "PropertyDefinition" => node(Named("field"), FIELD, FIELD_PARTS),
        "RestElement" => node(Named("rest"), &["decorators", "argument", "typeAnnotation"], &[]),
        "ReturnStatement" => node(Named("return"), &["argument"], &[]),
        "SequenceExpression" => node(Named("seq"), &["expressions"], &[]),
        "SpreadElement" => node(Named("spread"), &["argument"], &[]),
        "StaticBlock" => node(Named("class:static"), &["body"], &[]),
        "SwitchCase" => node(Named("case"), &["test", "consequent"], &[]),
        "SwitchStatement" => node(Named("switch"), &["discriminant", "cases"], &[]),
        "TaggedTemplateExpression" => {
            node(Named("tagged"), &["tag", "typeArguments", "quasi"], &[])
        }
        "TemplateLiteral" => node(Nothing, &["quasis", "expressions"], &[]),
        "ThrowStatement" => node(Named("throw"), &["argument"], &[]),
        "TryStatement" => node(Named("try"), &["block", "handler", "finalizer"], &[]),
        "UnaryExpression" => node(Named("un:"), &["argument"], &[Word("operator")]),
        "UpdateExpression" => node(
            Named("upd:"),
            &["argument"],
            &[Word("operator"), Either("prefix", ":pre", ":post")],
        ),
        "V8IntrinsicExpression" => node(Named("v8"), &["name", "arguments"], &[]),
        "VariableDeclaration" => {
            node(Named("var:"), &["declarations"], &[Word("kind"), Flag("declare")])
        }
        "VariableDeclarator" => node(Definite, &["id", "init"], &[Flag("definite")]),
        "WhileStatement" => node(Named("while"), &["test", "body"], &[]),
        "WithStatement" => node(Named("with"), &["object", "body"], &[]),
        "YieldExpression" => node(Named("yield"), &["argument"], &[Flag("delegate")]),

        "JSXAttribute" => node(Named("jsx:attr"), &["name", "value"], &[]),
        "JSXClosingElement" => node(Named("jsx:close"), &["name"], &[]),
        "JSXElement" => node(Named("jsx"), &["openingElement", "children", "closingElement"], &[]),
        "JSXExpressionContainer" => node(JsxContainer, &["expression"], &[]),
        "JSXFragment" => {
            node(Named("jsx:fragment"), &["openingFragment", "children", "closingFragment"], &[])
        }
        "JSXMemberExpression" => node(Named("jsx:member"), &["object", "property"], &[]),
        "JSXNamespacedName" => node(Named("jsx:ns-name"), &["namespace", "name"], &[]),
        "JSXOpeningElement" => node(
            Named("jsx:open"),
            &["name", "typeArguments", "attributes"],
            &[Either("selfClosing", ":self", "")],
        ),
        "JSXSpreadAttribute" => node(Named("jsx:spread"), &["argument"], &[]),
        "JSXSpreadChild" => node(Named("jsx:spread-child"), &["expression"], &[]),

        "TSAbstractAccessorProperty" => {
            node(Named("field:accessor:abstract"), ABSTRACT_FIELD, FIELD_PARTS)
        }
        "TSAbstractMethodDefinition" => node(
            Named("method:"),
            &["key", "value"],
            &[
                Word("kind"),
                Always(":abstract"),
                Flag("static"),
                Other("accessibility", ""),
                Flag("override"),
                Flag("optional"),
                Flag("computed"),
            ],
        ),
        "TSAbstractPropertyDefinition" => {
            node(Named("field:abstract"), ABSTRACT_FIELD, FIELD_PARTS)
        }
        "TSArrayType" => node(Named("ts:array"), &["elementType"], &[]),
        "TSAsExpression" => node(Named("ts:as"), &["expression", "typeAnnotation"], &[]),
        "TSCallSignatureDeclaration" => node(Named("ts:call-sig"), SIGNATURE, &[]),
        "TSClassImplements" => node(Named("ts:implements"), &["expression", "typeArguments"], &[]),
        "TSConditionalType" => node(
            Named("ts:conditional"),
            &["checkType", "extendsType", "trueType", "falseType"],
            &[],
        ),
        "TSConstructSignatureDeclaration" => node(Named("ts:ctor-sig"), SIGNATURE, &[]),
        "TSConstructorType" => node(Named("ts:ctor"), SIGNATURE, &[Flag("abstract")]),
        "TSDeclareFunction" => {
            node(Named("fn"), FUNCTION, &[Flag("async"), Flag("generator"), Always(":declare")])
        }
        "TSEmptyBodyFunctionExpression" => {
            node(Named("fn:empty"), &["id", "typeParameters", "params", "returnType"], RUNS)
        }
        "TSEnumBody" => node(Nothing, &["members"], &[]),
        "TSEnumDeclaration" => {
            node(Named("ts:enum"), &["id", "body"], &[Flag("const"), Flag("declare")])
        }
        "TSEnumMember" => {
            node(Named("ts:enum-member"), &["id", "initializer"], &[Flag("computed")])
        }
        "TSExportAssignment" => node(Named("ts:export-assign"), &["expression"], &[]),
        "TSExternalModuleReference" => node(Named("ts:external-module"), &["expression"], &[]),
        "TSFunctionType" => node(Named("ts:function-type"), SIGNATURE, &[]),
        "TSImportEqualsDeclaration" => {
            node(Named("ts:import-equals"), &["id", "moduleReference"], IMPORTED)
        }
        "TSImportType" => {
            node(Named("ts:import-type"), &["source", "options", "qualifier", "typeArguments"], &[])
        }
        "TSIndexSignature" => node(
            Named("ts:index-sig"),
            &["parameters", "typeAnnotation"],
            &[Flag("static"), Flag("readonly")],
        ),
        "TSIndexedAccessType" => {
            node(Named("ts:indexed-access"), &["objectType", "indexType"], &[])
        }
        "TSInferType" => node(Named("ts:infer"), &["typeParameter"], &[]),
        "TSInstantiationExpression" => {
            node(Named("ts:instantiation"), &["expression", "typeArguments"], &[])
        }
        "TSInterfaceBody" => node(Nothing, &["body"], &[]),
        "TSInterfaceDeclaration" => node(
            Named("ts:interface"),
            &["id", "typeParameters", "extends", "body"],
            &[Flag("declare")],
        ),
        "TSInterfaceHeritage" => node(Named("ts:heritage"), &["expression", "typeArguments"], &[]),
        "TSIntersectionType" => node(Named("ts:intersection"), &["types"], &[]),
        "TSLiteralType" => node(Named("ts:literal"), &["literal"], &[]),
        "TSMappedType" => node(
            Named("ts:mapped"),
            &["key", "constraint", "nameType", "typeAnnotation"],
            &[Flag("optional"), Flag("readonly")],
        ),
        "TSMethodSignature" => node(
            Named("ts:method-sig"),
            &["key", "typeParameters", "params", "returnType"],
            &[Other("kind", "method"), Flag("computed"), Flag("optional")],
        ),
        "TSModuleBlock" => node(Nothing, &["body"], &[]),
        "TSModuleDeclaration" => {
            node(Named("ts:module"), &["id", "body"], &[Other("kind", "module"), Flag("declare")])
        }
        "TSNamedTupleMember" => {
            node(Named("ts:named-tuple-member"), &["label", "elementType"], &[Flag("optional")])
        }
        "TSNamespaceExportDeclaration" => node(Named("ts:namespace-export"), &["id"], &[]),
        "TSNonNullExpression" => node(Named("ts:non-null"), &["expression"], &[]),
        "TSOptionalType" => node(Named("ts:optional-type"), &["typeAnnotation"], &[]),
        "TSParameterProperty" => node(
            Named("ts:param-prop"),
            &["decorators", "parameter"],
            &[
                Flag("static"),
                Other("accessibility", ""),
                Flag("override"),
                Flag("optional"),
                Flag("readonly"),
            ],
        ),
        "TSPropertySignature" => node(
            Named("ts:prop"),
            &["key", "typeAnnotation"],
            &[Flag("computed"), Flag("optional"), Flag("readonly")],
        ),
        "TSQualifiedName" => node(Named("ts:qualified"), &["left", "right"], &[]),
        "TSRestType" => node(Named("ts:rest-type"), &["typeAnnotation"], &[]),
        "TSSatisfiesExpression" => {
            node(Named("ts:satisfies"), &["expression", "typeAnnotation"], &[])
        }
        "TSTemplateLiteralType" => node(Named("ts:template-type"), &["quasis", "types"], &[]),
        "TSTupleType" => node(Named("ts:tuple"), &["elementTypes"], &[]),
        "TSTypeAliasDeclaration" => {
            node(Named("ts:type"), &["id", "typeParameters", "typeAnnotation"], &[Flag("declare")])
        }
        "TSTypeAssertion" => node(Named("ts:assertion"), &["typeAnnotation", "expression"], &[]),
        "TSTypeLiteral" => node(Named("ts:type-literal"), &["members"], &[]),
        "TSTypeOperator" => node(Named("ts:"), &["typeAnnotation"], &[Word("operator")]),
        "TSTypeParameter" => node(
            Named("ts:type-param"),
            &["name", "constraint", "default"],
            &[Flag("in"), Flag("out"), Flag("const")],
        ),
        "TSTypeParameterDeclaration" => node(Named("ts:type-params"), &["params"], &[]),
        "TSTypeParameterInstantiation" => node(Named("ts:type-args"), &["params"], &[]),
        "TSTypePredicate" => {
            node(Named("ts:predicate"), &["parameterName", "typeAnnotation"], &[Flag("asserts")])
        }
        "TSTypeQuery" => node(Named("ts:typeof"), &["exprName", "typeArguments"], &[]),
        "TSTypeReference" => node(Named("ts:ref"), &["typeName", "typeArguments"], &[]),
        "TSUnionType" => node(Named("ts:union"), &["types"], &[]),
        "ParenthesizedExpression" => node(Nothing, &["expression"], &[]),
        "TSJSDocNonNullableType"
        | "TSJSDocNullableType"
        | "TSParenthesizedType"
        | "TSTypeAnnotation" => node(Nothing, &["typeAnnotation"], &[]),
        // Among them `JSXEmptyExpression`.
        _ => node(Nothing, &[], &[]),
    }
}
