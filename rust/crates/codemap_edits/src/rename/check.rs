//! Refuses a rename that would change what the code means, or of which codemap
//! can't see all uses.

use codemap_db::unfollowed;
use codemap_js::oxc::syntax::identifier::is_identifier_name;
use indexmap::IndexSet;
use rusqlite::params;

use super::collisions::Collisions;
use super::exports::Exports;
use super::modules::Lookup;
use super::private_member::declared_at;
use super::words::find_word;
use super::{Rename, Site};
use crate::ask::Ask;
use crate::sources::{Around, Sources, around};

pub(crate) const RESERVED_WORDS: [&str; 49] = [
    "arguments",
    "await",
    "break",
    "case",
    "catch",
    "class",
    "const",
    "continue",
    "debugger",
    "default",
    "delete",
    "do",
    "else",
    "enum",
    "eval",
    "export",
    "extends",
    "false",
    "finally",
    "for",
    "function",
    "if",
    "implements",
    "import",
    "in",
    "instanceof",
    "interface",
    "let",
    "new",
    "null",
    "package",
    "private",
    "protected",
    "public",
    "return",
    "static",
    "super",
    "switch",
    "this",
    "throw",
    "true",
    "try",
    "typeof",
    "undefined",
    "var",
    "void",
    "while",
    "with",
    "yield",
];
const NAMES_OF_TYPES: [&str; 9] =
    ["any", "bigint", "boolean", "never", "number", "object", "string", "symbol", "unknown"];

/// A definition with the old name.
#[derive(Clone, Debug)]
pub(crate) struct Target {
    pub(crate) id: i64,
    name: String,
    pub(crate) file: String,
    pub(crate) kind: String,
    pub(crate) line: u32,
    pub(crate) column: u32,
    signature: String,
    parent: Option<String>,
    pub(crate) scope: u32,
    is_exported: bool,
    scope_kind: Option<String>,
    /// Of the `declare module "x"` around it.
    module_signature: Option<String>,
}

impl Target {
    pub(crate) fn place(&self) -> String {
        format!("{}:{}", self.file, self.line)
    }

    pub(super) fn parent(&self) -> Option<&str> {
        self.parent.as_deref()
    }

    fn is_member(&self) -> bool {
        is_member(&self.kind)
    }
}

pub(crate) fn is_member(kind: &str) -> bool {
    matches!(kind, "method" | "property" | "getter" | "setter")
}

/// Why nothing is changed for a symbol of `file`.
pub(crate) fn cant_follow(symbol: &str, file: &str, language: &str) -> String {
    format!(
        "\"{symbol}\" is in {file}. codemap doesn't edit {language} files yet. `codemap search -w \"{symbol}\"` lists the places with the name."
    )
}

fn is_module(signature: Option<&str>) -> bool {
    let signature = signature.unwrap_or_default();
    let rest = signature.strip_prefix("declare ").unwrap_or(signature);
    rest.strip_prefix("module ").is_some_and(|rest| rest.starts_with(['"', '\'']))
}

const MODULE_SIGNATURE: &str = "(SELECT m.signature FROM symbols m
  WHERE m.file_path = s.file_path AND m.kind = 'namespace'
    AND m.name = sc.owner_symbol_name AND m.line_start = sc.line_start)";

pub(crate) struct Check<'a, 's> {
    pub(crate) rename: &'a Rename,
    pub(crate) ask: &'a Ask<'a>,
    pub(crate) sources: &'a Sources<'s>,
    pub(crate) lookup: &'a Lookup<'a>,
    pub(crate) broken: &'a [String],
}

impl<'a> Check<'a, '_> {
    pub(crate) fn run(&self, sites: &[Site]) -> Result<Exports<'a>, String> {
        let rename = self.rename;
        if rename.old_name == "this" {
            return Err("\"this\" is not a name.".to_owned());
        }
        check_new_name(rename)?;
        if rename.define_line.is_some() && rename.define_in.is_none() {
            return Err("--define-line needs --define-in with the file.".to_owned());
        }
        self.refuse_unfollowed()?;
        let matched = self.find_targets(rename.kind.as_deref(), rename.define_line);
        self.refuse_several(&matched)?;
        let targets = self.with_neighbours(matched);
        if targets.is_empty() {
            return Err(self.why_nothing_is_found());
        }
        self.refuse_broken(targets.iter().map(|target| target.file.as_str()))?;
        self.refuse_new_hash(&targets)?;
        self.refuse_unsupported(&targets)?;
        self.refuse_merged_type_parameters(&targets)?;
        self.refuse_exported_by_namespace(&targets)?;
        let is_type = |target: &Target| {
            matches!(&*target.kind, "class" | "enum" | "interface" | "type" | "type-param")
        };
        let new_name = &rename.new_name;
        if NAMES_OF_TYPES.contains(&&**new_name) && targets.iter().any(is_type) {
            return Err(format!("\"{new_name}\" is a reserved word for types."));
        }

        let renamed: Vec<Target> =
            targets.into_iter().filter(|target| !target.is_member()).collect();
        let definitions: IndexSet<String> = renamed
            .iter()
            .filter(|target| target.scope == 0)
            .map(|target| target.file.clone())
            .collect();
        let exports = Exports::new(&rename.old_name, definitions, self.lookup);
        self.refuse_foreign_modules(&renamed, &exports)?;
        let sites: Vec<&Site> = sites.iter().collect();
        let collisions =
            Collisions { rename, ask: self.ask, sources: self.sources, targets: &renamed };
        if let Some(taken) = collisions.find(&exports, &sites) {
            return Err(format!(
                "\"{new_name}\" is already used at {taken}, so the rename would change what the code means. Choose another name."
            ));
        }
        self.refuse_small_tags()?;
        if let Some(Site { file, line, .. }) = find_word(self.sources, new_name, &sites) {
            return Err(format!(
                "\"{new_name}\" is a word of the language at {file}:{line}, so the code would not compile or mean something else. Choose another name."
            ));
        }
        Ok(exports)
    }

    /// The definitions if all of them can be one member of a class.
    pub(super) fn members(&self) -> Option<Vec<Target>> {
        check_new_name(self.rename).ok()?;
        let Rename { kind, define_line, .. } = self.rename;
        let targets = self.find_targets(kind.as_deref(), *define_line);
        self.refuse_new_hash(&targets).ok()?;
        let file = &targets.first()?.file;
        let is_one = targets.iter().all(|target| target.file == *file)
            && (targets.iter().all(Target::is_member)
                || targets.len() == 1 && self.around(&targets[0]).is_property);
        is_one.then_some(targets)
    }

    fn refuse_unfollowed(&self) -> Result<(), String> {
        let Rename { old_name, define_in, .. } = self.rename;
        let found = match define_in {
            Some(file) => self.ask.unfollowed_language(file).map(|it| (file.clone(), it)),
            None => self.ask.unfollowed_symbol(old_name),
        };
        found.map_or(Ok(()), |(file, language)| Err(cant_follow(old_name, &file, language)))
    }

    fn find_targets(&self, kind: Option<&str>, line: Option<i64>) -> Vec<Target> {
        let sql = format!(
            "SELECT s.id, s.name, s.file_path, s.kind, s.name_line, s.name_column_start,
                    s.signature, s.parent_name, s.scope_local_id, s.is_exported,
                    sc.kind, {MODULE_SIGNATURE}
             FROM symbols s
             LEFT JOIN scopes sc
               ON sc.file_path = s.file_path AND sc.local_id = s.scope_local_id
             WHERE s.name = ?
               AND s.file_path = COALESCE(?, s.file_path)
               AND s.file_path NOT IN {}
               AND s.kind = COALESCE(?, s.kind)
               AND s.name_line = COALESCE(?, s.name_line)
               AND (? OR (s.file_path NOT LIKE '%test.%' AND s.file_path NOT LIKE '%spec.%'))
             ORDER BY s.file_path, s.name_line",
            unfollowed::OTHER_LANGUAGES
        );
        let Rename { old_name, define_in, has_tests, old_has_hash, .. } = self.rename;
        let mut targets =
            self.ask.list(&sql, params![old_name, define_in, kind, line, has_tests], |row| {
                Ok(Target {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    file: row.get(2)?,
                    kind: row.get(3)?,
                    line: row.get(4)?,
                    column: row.get(5)?,
                    signature: row.get(6)?,
                    parent: row.get(7)?,
                    scope: row.get(8)?,
                    is_exported: row.get(9)?,
                    scope_kind: row.get(10)?,
                    module_signature: row.get(11)?,
                })
            });
        targets.retain(|target| !old_has_hash || self.has_hash(target));
        targets
    }

    /// `#size = 1`
    fn has_hash(&self, target: &Target) -> bool {
        let look = || {
            let tree = self.sources.tree(&target.file)?;
            let at = tree.lines.offset(tree.text, target.line, target.column)? as usize;
            Some(tree.text[at..].starts_with('#') || tree.text[..at].ends_with('#'))
        };
        target.is_member() && look() == Some(true)
    }

    /// `#count` is only a name for what has a `#` already.
    fn refuse_new_hash(&self, targets: &[Target]) -> Result<(), String> {
        let Rename { old_name, new_name, new_has_hash, .. } = self.rename;
        let other = targets.iter().find(|target| !self.has_hash(target)).filter(|_| *new_has_hash);
        other.map_or(Ok(()), |other| {
            Err(format!(
                "{} is \"{old_name}\", without a #. With one it would be private at run time too, so \"#{new_name}\" is no new name for it.",
                other.place()
            ))
        })
    }

    fn around(&self, target: &Target) -> Around {
        let tree = self.sources.tree(&target.file);
        tree.map_or_else(Around::default, |tree| around(&tree, target.line, target.column))
    }

    /// The definitions in the same scope: one import names a type and a value
    /// together, so both get the new name.
    fn with_neighbours(&self, matched: Vec<Target>) -> Vec<Target> {
        let names: Vec<_> = matched.iter().filter(|target| !target.is_member()).collect();
        let Rename { kind, define_line, .. } = self.rename;
        if (kind.is_none() && define_line.is_none()) || names.is_empty() {
            return matched;
        }
        let mut all = self.find_targets(None, None);
        all.retain(|target| {
            !target.is_member()
                && names.iter().any(|name| name.file == target.file && name.scope == target.scope)
        });
        all
    }

    /// Without `--define-line`, only one definition in the file may have the name.
    fn refuse_several(&self, matched: &[Target]) -> Result<(), String> {
        let Rename { old_name, define_in, .. } = self.rename;
        let names: Vec<_> = matched.iter().filter(|target| !target.is_member()).collect();
        let (Some(file), Some(first)) = (define_in, names.first()) else { return Ok(()) };
        if names.iter().all(|name| name.scope == first.scope) {
            return Ok(());
        }
        let list: Vec<_> =
            names.iter().map(|name| format!("{} ({})", name.place(), name.kind)).collect();
        Err(format!(
            "{file} has more than one definition of \"{old_name}\": {}. Add --define-line <line> (define_line), or --kind when only one of them has that kind.",
            list.join(", ")
        ))
    }

    fn refuse_broken<'f>(&self, files: impl IntoIterator<Item = &'f str>) -> Result<(), String> {
        for file in files {
            let lines: Vec<u32> = self.ask.list(
                "SELECT line FROM parse_errors WHERE file_path = ? ORDER BY line LIMIT 1",
                [file],
                |row| row.get(0),
            );
            if let Some(line) = lines.first() {
                return Err(format!(
                    "{file}:{line} has a syntax error. Fix it first, codemap can't see everything in that file."
                ));
            }
        }
        Ok(())
    }

    fn why_nothing_is_found(&self) -> String {
        let Rename { old_name, define_in, define_line, kind, .. } = self.rename;
        let place = match (define_in, define_line) {
            (Some(file), _) if !self.ask.has_file(file) => {
                return format!("\"{file}\" is not an indexed file.");
            }
            (Some(file), Some(line)) => format!(" in {file} on line {line}"),
            (Some(file), None) => format!(" in {file}"),
            (None, _) => String::new(),
        };
        if let Some(kind) = kind
            && let Some(other) = self.find_targets(None, *define_line).first()
        {
            return format!(
                "no {kind} named \"{old_name}\"{place}. {} has a {} with that name.",
                other.place(),
                other.kind
            );
        }
        let broken = match define_in {
            Some(file) => self.refuse_broken([file.as_str()]),
            None => self.refuse_broken(self.broken.iter().map(String::as_str)),
        };
        let broken = broken.err().map_or_else(String::new, |broken| format!(" {broken}"));
        let hash = if self.rename.old_has_hash { "#" } else { "" };
        format!("no symbol named \"{hash}{old_name}\"{place}.{broken}")
    }

    fn refuse_unsupported(&self, targets: &[Target]) -> Result<(), String> {
        let mut names = targets
            .iter()
            .filter(|target| !target.is_member() && !is_module(Some(&target.signature)))
            .peekable();
        if names.peek().is_none()
            && let Some(first) = targets.first()
        {
            return Err(if is_module(Some(&first.signature)) {
                format!("{} is the name of a module, not a symbol.", first.place())
            } else if targets.len() > 1 && targets.iter().any(|target| self.is_private(target)) {
                let place = |target: &Target| format!("{} ({})", target.place(), target.kind);
                format!(
                    "more than one class has a member \"{}\": {}. A private one can be renamed: say which with --define-in <file> and --define-line <line>.",
                    first.name,
                    targets.iter().take(5).map(place).collect::<Vec<_>>().join(", ")
                )
            } else {
                format!(
                    "{} is a {} of {}. codemap can't find every use of a class member, so it does not rename it.",
                    first.place(),
                    first.kind,
                    first.parent.as_deref().unwrap_or("a class")
                )
            });
        }
        for target in names {
            let place = target.place();
            if target.kind == "component" {
                return Err(format!(
                    "\"{}\" is the name of {}, not one in its code. `codemap move {} <new path>` gives the file another name and corrects the imports.",
                    target.name, target.file, target.file
                ));
            }
            if target.kind == "namespace" && target.name == "JSX" {
                return Err(format!(
                    "{place} is the JSX namespace. TypeScript looks it up by this name."
                ));
            }
            if target.scope_kind.as_deref() == Some("namespace")
                && target.is_exported
                && !is_module(target.module_signature.as_deref())
            {
                return Err(format!(
                    "{place} is a member of namespace {}. codemap can't find every use of it, so it does not rename it.",
                    target.parent.as_deref().unwrap_or_default()
                ));
            }
            let around = self.around(target);
            if around.is_property && self.is_private(target) {
                if self.members().is_none() {
                    return Err(format!(
                        "{place} is a private member of {}, and others have the name too. Say which one with --define-in <file> and --define-line <line>.",
                        target.parent.as_deref().unwrap_or("a class")
                    ));
                }
            } else if around.is_property {
                return Err(format!(
                    "{place} is a constructor parameter that is also a class property. codemap can't find every use of a class member, so it does not rename it."
                ));
            }
            if around.is_global {
                return Err(format!(
                    "{place} is a global declaration. codemap can't find every use of it, so it does not rename it."
                ));
            }
        }
        Ok(())
    }

    fn is_private(&self, target: &Target) -> bool {
        let tree = self.sources.tree(&target.file);
        tree.is_some_and(|tree| declared_at(&tree, &[(target.line, target.column)]).is_some())
    }

    /// All declarations of an interface have to use the same names.
    fn refuse_merged_type_parameters(&self, targets: &[Target]) -> Result<(), String> {
        let sql = format!(
            "SELECT s.file_path, {MODULE_SIGNATURE}
             FROM symbols s
             LEFT JOIN scopes sc
               ON sc.file_path = s.file_path AND sc.local_id = s.scope_local_id
             WHERE s.name = ? AND s.kind IN ('interface', 'class')"
        );
        for target in targets.iter().filter(|target| target.kind == "type-param") {
            let is_of_type = matches!(target.scope_kind.as_deref(), Some("interface" | "class"));
            let Some(parent) = target.parent.as_ref().filter(|name| is_of_type && !name.is_empty())
            else {
                continue;
            };
            let declarations: Vec<(String, Option<String>)> =
                self.ask.list(&sql, [parent], |row| Ok((row.get(0)?, row.get(1)?)));
            let in_file = declarations.iter().filter(|(file, _)| *file == target.file).count();
            let is_extended = declarations.iter().any(|(_, module)| is_module(module.as_deref()));
            if in_file > 1 || (is_extended && declarations.len() > 1) {
                return Err(format!(
                    "{} is a type parameter of {parent}, which has more than one declaration. All of them must use the same names.",
                    target.place()
                ));
            }
        }
        Ok(())
    }

    /// `declare namespace n { export type { T } }` with `export = n`. No row says
    /// that the file has such an export, so no import of it would follow.
    fn refuse_exported_by_namespace(&self, targets: &[Target]) -> Result<(), String> {
        let sql = r#"SELECT r.file_path || ':' || r.line_start
             FROM symbols s
             JOIN bindings b ON b.resolved_symbol_id = s.id AND b.resolution_kind = 'imported'
             JOIN "references" r ON r.id = b.reference_id AND r.name = s.name
             WHERE s.id = ? AND NOT EXISTS (
               SELECT 1 FROM exports e WHERE e.file_path = s.file_path
                 AND s.name IN (e.name, e.re_export_imported_name)
             )
             ORDER BY r.file_path, r.line_start LIMIT 1"#;
        for target in targets.iter().filter(|target| target.scope == 0) {
            let imports: Vec<String> = self.ask.list(sql, [target.id], |row| row.get(0));
            if let Some(import) = imports.first() {
                return Err(format!(
                    "{} is exported by a namespace, and {import} imports it. codemap can't follow such an export, so it does not rename it.",
                    target.place()
                ));
            }
        }
        Ok(())
    }

    /// `declare module "./a" { interface T {} }` follows only when `./a`
    /// declares `T` too.
    fn refuse_foreign_modules(&self, targets: &[Target], exports: &Exports) -> Result<(), String> {
        for target in targets {
            let signature = target.module_signature.as_deref();
            let Some(signature) = signature.filter(|_| is_module(signature)) else { continue };
            let quoted = signature.split_once(['"', '\'']).map(|(_, rest)| rest);
            let name = quoted.and_then(|rest| rest.rsplit_once(['"', '\''])).map(|(name, _)| name);
            let module = name.and_then(|name| self.lookup.resolve(&target.file, name));
            let file = module.and_then(|module| module.file);
            if !file.is_some_and(|file| exports.publishes(&file)) {
                return Err(format!(
                    "{} is declared inside {signature}. Rename the original declaration, with --define-in and its file.",
                    target.place()
                ));
            }
        }
        Ok(())
    }

    /// `<menu />` is an element of HTML.
    fn refuse_small_tags(&self) -> Result<(), String> {
        let Rename { old_name, new_name, define_in, .. } = self.rename;
        if !new_name.starts_with(char::is_lowercase) {
            return Ok(());
        }
        let tags: Vec<String> = self.ask.list(
            r#"SELECT r.file_path || ':' || r.line_start FROM "references" r
               JOIN bindings b ON b.reference_id = r.id
               JOIN symbols s ON s.id = b.resolved_symbol_id
               WHERE r.name = ? AND r.kind = 'jsx' AND s.name = r.name
                 AND s.file_path = COALESCE(?, s.file_path)
               ORDER BY r.file_path, r.line_start LIMIT 1"#,
            params![old_name, define_in],
            |row| row.get(0),
        );
        tags.first().map_or(Ok(()), |tag| {
            Err(format!(
                "{tag} uses it as a JSX tag, and a tag that starts with a lowercase letter is an HTML element. Choose a name that starts with a capital letter."
            ))
        })
    }
}

fn check_new_name(Rename { old_name, new_name, .. }: &Rename) -> Result<(), String> {
    if !is_identifier_name(new_name) {
        return Err(format!("\"{new_name}\" is not a valid name."));
    }
    if RESERVED_WORDS.contains(&&**new_name) {
        return Err(format!("\"{new_name}\" is a reserved word."));
    }
    if new_name == old_name {
        return Err(format!("\"{new_name}\" is already the name."));
    }
    Ok(())
}
