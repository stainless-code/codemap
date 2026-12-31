//! What a file declares, as the index has it: functions, classes with their
//! methods, types and constants at the top level.

use std::rc::Rc;
use std::sync::LazyLock;

use codemap_db::rusqlite::{self, Connection, Row};
use codemap_text::js;
use regex::Regex;
use rustc_hash::FxHashMap;

use crate::sql;

#[derive(Clone, Debug)]
pub(crate) struct ComplexFunction {
    pub(crate) name: String,
    pub(crate) cognitive_complexity: i64,
}

#[derive(Debug)]
pub(crate) struct Declaration {
    /// More than one for a function with overloads.
    pub(crate) ids: Vec<i64>,
    pub(crate) file_path: String,
    /// `Class.method` for a member.
    pub(crate) name: String,
    pub(crate) name_in_owner: String,
    /// The same for two versions of it.
    pub(crate) key: String,
    pub(crate) kind: String,
    pub(crate) line_start: i64,
    pub(crate) lines: i64,
    /// Itself, or a function inside.
    pub(crate) most_complex: Option<ComplexFunction>,
    pub(crate) is_exported: bool,
    pub(crate) is_function: bool,
    pub(crate) is_member: bool,
    /// The first and the last line of each part.
    pub(crate) ranges: Vec<(i64, i64)>,
    pub(crate) members: Vec<Rc<Self>>,
}

impl Declaration {
    pub(crate) fn has_line(&self, path: &str, line: i64) -> bool {
        self.file_path == path
            && self.ranges.iter().any(|(start, end)| (*start..=*end).contains(&line))
    }

    pub(crate) fn is_class(&self) -> bool {
        self.kind == "class"
    }
}

#[expect(clippy::struct_excessive_bools, reason = "columns of one row")]
struct Symbol {
    id: i64,
    file_path: String,
    name: String,
    kind: String,
    signature: String,
    line_start: i64,
    line_end: i64,
    has_body: bool,
    cognitive_complexity: Option<i64>,
    is_declaration: bool,
    is_exported: bool,
    is_member: bool,
    class_scope: Option<i64>,
    /// `#name` takes one column more than `name`.
    is_private: bool,
    is_component: bool,
}

impl Symbol {
    fn read(row: &Row) -> rusqlite::Result<Self> {
        let name: String = row.get("name")?;
        let width: i64 = row.get("name_width")?;
        let receiver: Option<String> = row.get("receiver")?;
        Ok(Self {
            id: row.get("id")?,
            file_path: row.get("file_path")?,
            is_private: width == i64::from(js::utf16_len(&name)) + 1,
            name: receiver.map_or_else(|| name.clone(), |of| format!("{of}.{name}")),
            kind: row.get("kind")?,
            signature: row.get("signature")?,
            line_start: row.get("line_start")?,
            line_end: row.get("line_end")?,
            has_body: row.get::<_, Option<i64>>("body_line_count")?.is_some(),
            cognitive_complexity: row.get("cognitive_complexity")?,
            is_declaration: row.get("is_declaration")?,
            is_exported: row.get("is_exported")?,
            is_member: row.get::<_, i64>("scope_local_id")? != 0,
            class_scope: row.get("class_scope_id")?,
            is_component: row.get("is_component")?,
        })
    }
}

/// While the rows are read, members are numbers of others in one list.
struct Unfinished {
    declaration: Declaration,
    members: Vec<usize>,
}

/// The declarations of these files, by file and in the order of the lines.
pub(crate) fn read_declarations(
    db: &Connection,
    paths: &[&str],
) -> rusqlite::Result<FxHashMap<String, Vec<Rc<Declaration>>>> {
    let symbols =
        sql::rows(db, include_str!("declarations.sql"), [sql::list(paths)], Symbol::read)?;
    let mut all: Vec<Unfinished> = Vec::new();
    let mut by_file: FxHashMap<String, Vec<usize>> = FxHashMap::default();
    let mut known: FxHashMap<(String, Option<usize>, String), usize> = FxHashMap::default();
    let mut classes: FxHashMap<(String, Option<i64>), usize> = FxHashMap::default();
    for symbol in symbols {
        if !symbol.is_declaration {
            let around = by_file.get(&symbol.file_path).and_then(|found| found.last().copied());
            let inner = around.and_then(|around| all[around].members.last().copied());
            let holder = [inner, around].into_iter().flatten().find(|holder| {
                let ranges = &all[*holder].declaration.ranges;
                ranges
                    .iter()
                    .any(|(start, end)| symbol.line_start >= *start && symbol.line_end <= *end)
            });
            if let Some(holder) = holder {
                let Symbol { name, cognitive_complexity, .. } = symbol;
                all[holder].declaration.add_function(&name, cognitive_complexity);
            }
            continue;
        }
        let scope = (symbol.file_path.clone(), symbol.class_scope);
        let owner = if symbol.is_member { classes.get(&scope).copied() } else { None };
        let is_class = symbol.kind == "class";
        let file = symbol.file_path.clone();
        let declaration =
            Declaration::new(symbol, owner.map(|owner| &*all[owner].declaration.name));
        let place = (file.clone(), owner, declaration.key.clone());
        if let Some(same) = known.get(&place) {
            all[*same].declaration.add_overload(declaration);
            continue;
        }
        let number = all.len();
        all.push(Unfinished { declaration, members: Vec::new() });
        known.insert(place, number);
        if is_class {
            classes.insert(scope, number);
        }
        match owner {
            Some(owner) => all[owner].members.push(number),
            None => by_file.entry(file).or_default().push(number),
        }
    }
    let mut all: Vec<Option<Unfinished>> = all.into_iter().map(Some).collect();
    Ok(by_file
        .into_iter()
        .map(|(file, numbers)| (file, numbers.iter().map(|n| finish(&mut all, *n)).collect()))
        .collect())
}

fn finish(all: &mut [Option<Unfinished>], number: usize) -> Rc<Declaration> {
    let Unfinished { mut declaration, members } =
        all[number].take().expect("each belongs to one file or class");
    declaration.members = members.into_iter().map(|member| finish(all, member)).collect();
    Rc::new(declaration)
}

impl Declaration {
    fn new(symbol: Symbol, owner: Option<&str>) -> Self {
        static STATIC: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new("^(?:(?:private|protected) )?static ").expect("a valid pattern")
        });
        let is_member = owner.is_some();
        let name_in_owner =
            if is_member && symbol.is_private { format!("#{}", symbol.name) } else { symbol.name };
        let name =
            owner.map_or_else(|| name_in_owner.clone(), |owner| format!("{owner}.{name_in_owner}"));
        let is_static = is_member && STATIC.is_match(&symbol.signature);
        let mut declaration = Self {
            ids: vec![symbol.id],
            file_path: symbol.file_path,
            key: format!("{}\0{is_static}\0{name_in_owner}", symbol.kind),
            kind: if symbol.is_component { "component".to_owned() } else { symbol.kind },
            line_start: symbol.line_start,
            lines: symbol.line_end - symbol.line_start + 1,
            most_complex: None,
            is_exported: symbol.is_exported,
            is_function: symbol.has_body,
            is_member,
            ranges: vec![(symbol.line_start, symbol.line_end)],
            members: Vec::new(),
            name_in_owner,
            name,
        };
        let name = declaration.name.clone();
        declaration.add_function(&name, symbol.cognitive_complexity);
        declaration
    }

    fn add_function(&mut self, name: &str, complexity: Option<i64>) {
        let known = self.most_complex.as_ref().map_or(-1, |known| known.cognitive_complexity);
        if let Some(cognitive_complexity) = complexity.filter(|complexity| *complexity > known) {
            self.most_complex =
                Some(ComplexFunction { name: name.to_owned(), cognitive_complexity });
        }
    }

    fn add_overload(&mut self, part: Self) {
        self.ids.extend(part.ids);
        self.ranges.extend(part.ranges);
        self.lines += part.lines;
        self.most_complex = self.most_complex.take().or(part.most_complex);
        self.is_function |= part.is_function;
    }
}
