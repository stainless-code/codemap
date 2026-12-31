//! `resolve.alias` of a `vite.config.ts`, as far as it is written down: nobody runs
//! the file. <https://vite.dev/config/shared-options#resolve-alias>

use codemap_text::js;
use oxc::allocator::Allocator;
use oxc::ast::ast::{
    Argument, ArrowFunctionBody, CallExpression, Declaration, ExportDefaultDeclarationKind,
    Expression, FunctionBody, ObjectExpression, ObjectPropertyKind, Program, PropertyKey,
    Statement,
};
use oxc::span::GetSpan;

use crate::ast::{binding_name, first_argument, identifier, unwrap_types};
use crate::source::{Source, string_text};

/// `{ "@": path.resolve(__dirname, "src") }`
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ViteAlias {
    /// `@`, for `@` itself and everything that starts with `@/`.
    pub name: String,
    /// `src`, from the folder of the config.
    pub place: String,
}

/// In the order in which Vite tries them. An alias for a package, a regular
/// expression, and whatever a variable or a plugin decides isn't one of them.
pub fn vite_aliases(path: &str, text: &str) -> Vec<ViteAlias> {
    // Most configs have none, and a word costs less than a tree.
    if !text.contains("alias") {
        return Vec::new();
    }
    let arena = Allocator::default();
    let Some(source) = Source::read(&arena, path, text).filter(|source| !source.has_errors) else {
        return Vec::new();
    };
    source.walk(|program| Reader { arena: &arena, text, program }.aliases().unwrap_or_default())
}

struct Reader<'a, 's> {
    arena: &'a Allocator,
    text: &'s str,
    program: &'a Program<'a>,
}

impl<'a> Reader<'a, '_> {
    fn aliases(&self) -> Option<Vec<ViteAlias>> {
        let exported = self.program.body.iter().find_map(|statement| match statement {
            Statement::ExportDefaultDeclaration(it) => Some(&it.declaration),
            _ => None,
        })?;
        let config = match exported {
            ExportDefaultDeclarationKind::FunctionDeclaration(it) => {
                self.returned(it.body.as_deref()?)?
            }
            exported => self.config(exported.as_expression()?)?,
        };
        let resolve = self.object(self.value(config, "resolve")?)?;
        // `/src` starts at the root, which is the folder of the config without it.
        let has_root = self.value(config, "root").is_some();
        let alias = |name: Option<&str>, place: &'a Expression<'a>| {
            let place = self.place(place, has_root)?;
            Some(ViteAlias { name: name?.to_owned(), place })
        };
        Some(match unwrap_types(self.value(resolve, "alias")?) {
            Expression::ObjectExpression(all) => {
                let each = all.properties.iter().filter_map(|property| match property {
                    ObjectPropertyKind::ObjectProperty(it) => Some(it),
                    ObjectPropertyKind::SpreadProperty(_) => None,
                });
                each.filter_map(|it| alias(self.key(&it.key, it.computed), &it.value)).collect()
            }
            Expression::ArrayExpression(all) => {
                let each = all.elements.iter().filter_map(|one| self.object(one.as_expression()?));
                each.filter_map(|one| {
                    let name = string_text(self.arena, self.value(one, "find")?);
                    alias(name, self.value(one, "replacement")?)
                })
                .collect()
            }
            _ => Vec::new(),
        })
    }

    /// `{ … }`, `defineConfig({ … })`, `defineConfig(({ mode }) => ({ … }))`, or a
    /// name for one of them.
    fn config(&self, written: &'a Expression<'a>) -> Option<&'a ObjectExpression<'a>> {
        match unwrap_types(written) {
            Expression::ObjectExpression(it) => Some(it),
            Expression::CallExpression(it) if identifier(&it.callee) == Some("defineConfig") => {
                self.config(first_argument(&it.arguments)?)
            }
            Expression::FunctionExpression(it) => self.returned(it.body.as_deref()?),
            Expression::ArrowFunctionExpression(it) => match &it.body {
                ArrowFunctionBody::FunctionBody(body) => self.returned(body),
                body => self.config(body.as_expression()?),
            },
            Expression::Identifier(it) => {
                let value = self.declared(&it.name)?;
                // Whatever else it is, `const a = b; const b = a` has to end.
                let is_name = matches!(unwrap_types(value), Expression::Identifier(_));
                if is_name { None } else { self.config(value) }
            }
            _ => None,
        }
    }

    /// What a function returns, if it is the same in every case.
    fn returned(&self, body: &'a FunctionBody<'a>) -> Option<&'a ObjectExpression<'a>> {
        let (last, before) = body.statements.split_last()?;
        let Statement::ReturnStatement(last) = last else { return None };
        let may_return = |statement: &Statement<'a>| {
            !matches!(
                statement,
                Statement::VariableDeclaration(_) | Statement::FunctionDeclaration(_)
            ) && statement.span().source_text(self.text).contains("return")
        };
        if before.iter().any(may_return) {
            return None;
        }
        self.config(last.argument.as_ref()?)
    }

    /// The value of a `const` at the top of the file.
    fn declared(&self, name: &str) -> Option<&'a Expression<'a>> {
        self.program.body.iter().find_map(|statement| {
            let declaration = match statement {
                Statement::VariableDeclaration(it) => it,
                Statement::ExportNamedDeclaration(it) => match it.declaration.as_ref()? {
                    Declaration::VariableDeclaration(it) => it,
                    _ => return None,
                },
                _ => return None,
            };
            let mut each = declaration.declarations.iter();
            each.find(|one| binding_name(&one.id) == Some(name))?.init.as_ref()
        })
    }

    fn object(&self, written: &'a Expression<'a>) -> Option<&'a ObjectExpression<'a>> {
        match unwrap_types(written) {
            Expression::ObjectExpression(it) => Some(it),
            _ => None,
        }
    }

    fn value(&self, object: &'a ObjectExpression<'a>, name: &str) -> Option<&'a Expression<'a>> {
        object.properties.iter().find_map(|property| match property {
            ObjectPropertyKind::ObjectProperty(it) => {
                (self.key(&it.key, it.computed) == Some(name)).then_some(&it.value)
            }
            ObjectPropertyKind::SpreadProperty(_) => None,
        })
    }

    fn key(&self, key: &'a PropertyKey<'a>, is_computed: bool) -> Option<&'a str> {
        match key {
            PropertyKey::StaticIdentifier(it) if !is_computed => Some(it.name.as_str()),
            key => string_text(self.arena, key.as_expression()?),
        }
    }

    /// Where an alias leads, from the folder of the config. Vite takes a text as it
    /// is, so `src` would be a package and `./src` a folder beside the importer.
    fn place(&self, written: &'a Expression<'a>, has_root: bool) -> Option<String> {
        let written = unwrap_types(written);
        if let Some(text) = string_text(self.arena, written) {
            return text.strip_prefix('/').filter(|_| !has_root).map(str::to_owned);
        }
        let Expression::CallExpression(call) = written else { return None };
        match called(call)? {
            "fileURLToPath" => self.beside(first_argument(&call.arguments)?),
            "resolve" => {
                let (folder, parts) = call.arguments.split_first()?;
                if !self.is_own_folder(folder.as_expression()?) {
                    return None;
                }
                let text = |part: &'a Argument<'a>| string_text(self.arena, part.as_expression()?);
                let parts: Vec<&str> = parts.iter().map(text).collect::<Option<_>>()?;
                // `resolve(__dirname, "/src")` leaves the folder.
                let stays = !parts.iter().any(|part| part.starts_with('/'));
                stays.then(|| parts.join("/"))
            }
            _ => None,
        }
    }

    /// `./src` of `new URL("./src", import.meta.url)`
    fn beside(&self, written: &'a Expression<'a>) -> Option<String> {
        let Expression::NewExpression(url) = unwrap_types(written) else { return None };
        let [place, base] = &*url.arguments else { return None };
        let is_url = identifier(&url.callee) == Some("URL")
            && self.is_written(base.as_expression()?, "import.meta.url");
        let place = string_text(self.arena, place.as_expression()?)?;
        (is_url && !place.starts_with('/') && !place.contains(':')).then(|| place.to_owned())
    }

    /// `__dirname`, which a module makes itself, or `import.meta.dirname`
    fn is_own_folder(&self, written: &'a Expression<'a>) -> bool {
        if identifier(written) != Some("__dirname") {
            return self.is_written(written, "import.meta.dirname");
        }
        self.declared("__dirname").is_none_or(|value| {
            self.is_written(value, "path.dirname(fileURLToPath(import.meta.url))")
                || self.is_written(value, "dirname(fileURLToPath(import.meta.url))")
                || matches!(self.place(value, true).as_deref(), Some("." | "./"))
        })
    }

    fn is_written(&self, node: &Expression<'a>, code: &str) -> bool {
        node.span().source_text(self.text).split(js::is_space).eq([code])
    }
}

/// `resolve` for `path.resolve(…)` and `resolve(…)`
fn called<'a>(call: &'a CallExpression<'a>) -> Option<&'a str> {
    match &call.callee {
        Expression::Identifier(it) => Some(it.name.as_str()),
        Expression::StaticMemberExpression(it) if identifier(&it.object) == Some("path") => {
            Some(it.property.name.as_str())
        }
        _ => None,
    }
}
