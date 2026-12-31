//! Where the names of a file stand, for whoever gives one of them another name.

use std::ops::Range;

use codemap_text::Lines;
use ruff_python_ast::token::TokenKind;
use ruff_python_ast::{
    Alias, Expr, ExprAttribute, Identifier, Parameters, Pattern, PySourceType, Stmt,
};
use ruff_text_size::{Ranged, TextRange};

use crate::bound::How;
use crate::imports::NoModules;
use crate::names::Search;
use crate::walk::{AroundKind, Walk};
use crate::{depth, offers};

/// Everything in a file that has a name of the module or of an import. All places
/// are in bytes. What only a function knows is left out.
#[derive(Debug, Default)]
pub struct Places {
    /// In the order of the text.
    pub names: Vec<NameUse>,
    pub members: Vec<MemberUse>,
    pub imports: Vec<Imported>,
    /// What `__all__` names, without the quotes. Nothing if the file has none.
    pub listed: Option<Vec<Range<usize>>>,
    /// Texts that are one name or a path with dots, without their quotes.
    pub texts: Vec<Range<usize>>,
    /// Calls that ask for a name of the file that they put together.
    pub computed: Vec<Range<usize>>,
    /// Also names that only a function knows.
    has_variables: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NameUse {
    pub place: Range<usize>,
    /// The scope that gives the name its meaning, 0 for the module. Nothing if the
    /// file doesn't: the name is one of the language, or it comes with a `*`.
    pub scope: Option<u32>,
    /// The name gets its meaning here.
    pub is_bound: bool,
    pub when: When,
}

/// When Python looks at a name.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum When {
    /// While the file loads.
    Loading,
    /// When somebody calls the function around it.
    Called,
    /// Never: it is a type in quotes, or `from __future__ import annotations` makes a
    /// text of it.
    Typing,
}

/// `b` in `a.b`
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MemberUse {
    pub place: Range<usize>,
    /// Names with dots between them.
    pub object: Range<usize>,
    /// Of the first name of the object, as in [`NameUse`].
    pub scope: Option<u32>,
    pub when: When,
}

/// One name of an import statement.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Imported {
    /// `..models`, or nothing for `import a.b`.
    pub module: Option<String>,
    /// `a.b`, `name` or `*`
    pub name: Range<usize>,
    /// Behind `as`.
    pub local: Option<Range<usize>>,
    pub scope: u32,
    pub when: When,
}

/// Nothing for a file with a syntax error.
pub fn places(source: &str, path: &str) -> Option<Places> {
    depth::with_stack(source, || read(source, path, false)).flatten()
}

/// The same with parameters and variables of functions, but not those of a lambda or a
/// comprehension.
pub fn places_with_variables(source: &str, path: &str) -> Option<Places> {
    depth::with_stack(source, || read(source, path, true)).flatten()
}

fn read(source: &str, path: &str, has_variables: bool) -> Option<Places> {
    let parsed = ruff_python_parser::parse_unchecked_source(source, PySourceType::Python);
    if !parsed.errors().is_empty() {
        return None;
    }
    let lines = Lines::of(source);
    let mut walk = Walk::new(source, path, &lines, &NoModules);
    walk.places = Some(Places { has_variables, ..Places::default() });
    walk.module(parsed.suite());
    for token in parsed.tokens().iter().filter(|token| token.kind() == TokenKind::Comment) {
        walk.note_type_comment(range(token.range()));
    }
    let computed = walk.facts.runtime_markers.iter().filter(|marker| marker.kind == "own-names");
    let computed: Vec<Range<usize>> = computed
        .filter_map(|marker| {
            let start = lines.offset(source, marker.at.line, marker.at.column)? as usize;
            Some(start..start)
        })
        .collect();
    let mut places = walk.places.take()?;
    places.computed = computed;
    places.listed = offers::listed_places(parsed.suite());
    for place in places.listed.iter().flatten() {
        places.names.push(NameUse {
            place: place.clone(),
            scope: Some(0),
            is_bound: false,
            when: When::Loading,
        });
    }
    for token in parsed.tokens().iter().filter(|token| token.kind() == TokenKind::String) {
        let place = range(token.range());
        let text = &source[place.clone()];
        let Some(open) = text.find(['"', '\'']) else { continue };
        let quote = &text[open..=open];
        let width = if text[open..].starts_with(&quote.repeat(3)) { 3 } else { 1 };
        let inner = place.start + open + width..place.end.saturating_sub(width);
        let is_path = source
            .get(inner.clone())
            .is_some_and(|text| !text.is_empty() && text.split(['.', ':']).all(is_name));
        if is_path {
            places.texts.push(inner);
        }
    }
    places.names.sort_by_key(|name| (name.place.start, !name.is_bound));
    places.names.dedup_by(|next, name| next.place == name.place);
    places.members.sort_by_key(|member| member.place.start);
    places.members.dedup();
    Some(places)
}

const KEYWORDS: [&str; 35] = [
    "False", "None", "True", "and", "as", "assert", "async", "await", "break", "class", "continue",
    "def", "del", "elif", "else", "except", "finally", "for", "from", "global", "if", "import",
    "in", "is", "lambda", "nonlocal", "not", "or", "pass", "raise", "return", "try", "while",
    "with", "yield",
];

/// Whether a text can be a name.
pub fn is_name(text: &str) -> bool {
    text.starts_with(|c: char| c == '_' || c.is_alphabetic())
        && text.chars().all(|c| c == '_' || c.is_alphanumeric())
        && !is_keyword(text)
}

/// Whether a word has a meaning in the language itself, so nothing can be called so.
pub fn is_keyword(text: &str) -> bool {
    KEYWORDS.contains(&text)
}

pub(crate) fn range(range: TextRange) -> Range<usize> {
    range.start().to_usize()..range.end().to_usize()
}

impl Walk<'_> {
    pub(crate) fn note_name(&mut self, name: &str, place: TextRange, is_bound: bool) {
        let Some(places) = &self.places else { return };
        let is_left_out = if places.has_variables {
            self.is_of_inner(name)
        } else {
            self.search(name) == Search::Variable
        };
        if is_left_out {
            return;
        }
        let (scope, when) = (self.scope_of(name, is_bound), self.when());
        if let Some(places) = &mut self.places {
            places.names.push(NameUse { place: range(place), scope, is_bound, when });
        }
    }

    /// The function is the innermost thing around.
    pub(crate) fn note_parameters(&mut self, parameters: &Parameters) {
        if self.places.as_ref().is_some_and(|places| places.has_variables) {
            for parameter in parameters {
                self.note_declared(parameter.name());
            }
        }
    }

    pub(crate) fn note_declared(&mut self, name: &Identifier) {
        self.note_name(&name.id, name.range(), true);
    }

    /// `global save` in a function, which means the one of the module.
    pub(crate) fn note_global(&mut self, names: &[Identifier]) {
        for name in names {
            self.note_name(&name.id, name.range(), true);
        }
    }

    /// All members in `a.b.c`.
    pub(crate) fn note_members(&mut self, attribute: &ExprAttribute) {
        if self.places.is_none() {
            return;
        }
        let mut members = vec![attribute];
        while let Expr::Attribute(inner) = &*members[members.len() - 1].value {
            members.push(inner);
        }
        let Expr::Name(root) = &*members[members.len() - 1].value else { return };
        if self.search(&root.id) == Search::Variable {
            return;
        }
        let (scope, when) = (self.scope_of(&root.id, false), self.when());
        if let Some(places) = &mut self.places {
            places.members.extend(members.iter().map(|member| MemberUse {
                place: range(member.attr.range()),
                object: range(member.value.range()),
                scope,
                when,
            }));
        }
    }

    pub(crate) fn note_import(&mut self, module: Option<&str>, alias: &Alias) {
        if self.places.is_none() {
            return;
        }
        let when = self.when();
        let local = alias.asname.as_ref();
        let own = local.unwrap_or(&alias.name);
        let first = own.id.split('.').next().unwrap_or(&own.id);
        let scope = self.scope_of(first, true).unwrap_or(0);
        let names = match local {
            Some(local) => Some(local.range()),
            // `import a.b` binds `a`.
            None if alias.name.id == "*" => None,
            None => {
                let start = alias.name.start();
                Some(TextRange::at(start, ruff_text_size::TextSize::of(first)))
            }
        };
        if let Some(place) = names {
            self.note_name(first, place, true);
        }
        if let Some(places) = &mut self.places {
            places.imports.push(Imported {
                module: module.map(str::to_owned),
                name: range(alias.name.range()),
                local: local.map(|local| range(local.range())),
                scope,
                when,
            });
        }
    }

    pub(crate) fn note_pattern(&mut self, pattern: &Pattern) {
        let name = match pattern {
            Pattern::MatchAs(one) => one.name.as_ref(),
            Pattern::MatchStar(one) => one.name.as_ref(),
            Pattern::MatchMapping(one) => one.rest(),
            _ => None,
        };
        if let Some(name) = name {
            self.note_declared(name);
        }
    }

    /// Nothing for a name that no scope of the file binds.
    ///
    /// A class shows its names only to itself, and only from there on: in
    /// `class A: save = save`, the second one is that of the module.
    fn scope_of(&self, name: &str, is_bound: bool) -> Option<u32> {
        let first = self.around.len() - 1 - usize::from(self.is_outside);
        let mut around = self.around[..=first].iter().enumerate().rev();
        let binder = around.find(|(at, around)| {
            let is_visible = around.kind != AroundKind::Class
                || *at == first
                    && (is_bound || around.bound_so_far.iter().any(|it| it.how(name).is_some()));
            is_visible && !matches!(around.bound.how(name), None | Some(How::Elsewhere))
        });
        binder.map(|(_, around)| around.scope)
    }

    /// `globals()["save"]`
    pub(crate) fn note_own_name(&mut self, place: TextRange) {
        let is_bound = self.around[0].bound.how(self.text(place)).is_some();
        let (scope, when) = (is_bound.then_some(0), self.when());
        if let Some(places) = &mut self.places {
            places.names.push(NameUse { place: range(place), scope, is_bound: false, when });
        }
    }

    /// `"Item"` in `Item = TypeVar("Item")`. A type checker wants both to be the same.
    pub(crate) fn note_type_name(&mut self, statement: &Stmt) {
        const MAKERS: [&str; 9] = [
            "Enum",
            "NamedTuple",
            "NewType",
            "ParamSpec",
            "TypeAliasType",
            "TypeVar",
            "TypeVarTuple",
            "TypedDict",
            "namedtuple",
        ];
        let Stmt::Assign(assign) = statement else { return };
        let ([Expr::Name(name)], Expr::Call(call)) = (&*assign.targets, &*assign.value) else {
            return;
        };
        let maker = match &*call.func {
            Expr::Name(name) => &*name.id,
            Expr::Attribute(attribute) => &*attribute.attr.id,
            _ => return,
        };
        let Some(Expr::StringLiteral(text)) = call.arguments.args.first() else { return };
        if MAKERS.contains(&maker)
            && let [part] = text.value.as_slice()
            && *part.value == *name.id
        {
            self.note_name(&name.id, part.content_range(), false);
        }
    }

    /// `# type: (models.Item) -> None`, from before Python had types of its own.
    fn note_type_comment(&mut self, comment: Range<usize>) {
        let Some(types) = self.source[comment.clone()]
            .strip_prefix('#')
            .and_then(|text| text.trim_ascii_start().strip_prefix("type:"))
            .filter(|text| !text.trim_ascii_start().starts_with("ignore"))
        else {
            return;
        };
        let Some(places) = &mut self.places else { return };
        let mut at = comment.end - types.len();
        for path in types.split(|c: char| c != '.' && c != '_' && !c.is_alphanumeric()) {
            let start = at;
            at += path.len();
            at += self.source[at..].chars().next().map_or(0, char::len_utf8);
            let mut parts = path.split('.');
            let first = parts.next().filter(|name| is_name(name));
            let Some(name) = first.filter(|name| self.around[0].bound.how(name).is_some()) else {
                continue;
            };
            let (scope, when) = (Some(0), When::Typing);
            let mut object = start..start + name.len();
            places.names.push(NameUse { place: object.clone(), scope, is_bound: false, when });
            for part in parts {
                let place = object.end + 1..object.end + 1 + part.len();
                let end = place.end;
                places.members.push(MemberUse { place, object: object.clone(), scope, when });
                object.end = end;
            }
        }
    }

    fn when(&self) -> When {
        let is_late = self.is_annotation && self.source_has_future();
        if is_late || self.is_quoted || self.is_type_checking {
            return When::Typing;
        }
        let outer = self.around.len() - usize::from(self.is_outside);
        let is_in_function =
            self.around[..outer].iter().any(|around| around.kind == AroundKind::Function);
        if is_in_function || self.lambdas > 0 { When::Called } else { When::Loading }
    }

    fn source_has_future(&self) -> bool {
        let is_it = |import: &&Imported| {
            import.module.as_deref() == Some("__future__")
                && &self.source[import.name.clone()] == "annotations"
        };
        self.places.as_ref().is_some_and(|places| places.imports.iter().any(|one| is_it(&one)))
    }
}

/// `global a` and `nonlocal a` in the statements of a function.
pub(crate) const fn names_of_outer_scopes(statement: &Stmt) -> Option<&Vec<Identifier>> {
    match statement {
        Stmt::Global(global) => Some(&global.names),
        Stmt::Nonlocal(nonlocal) => Some(&nonlocal.names),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Each `save` and `run` with its scope: `0` for the module, `-` for no scope of the
    /// file, and `=` where it gets its meaning.
    fn shown(source: &str) -> String {
        let places = places(source, "a.py").unwrap();
        let is_asked = |place: &Range<usize>| matches!(&source[place.clone()], "save" | "run");
        let line = |place: &Range<usize>| source[..place.start].matches('\n').count() + 1;
        let scope =
            |scope: Option<u32>| scope.map_or_else(|| "-".to_owned(), |scope| scope.to_string());
        let names = places.names.iter().filter(|name| is_asked(&name.place)).map(|name| {
            let bound = if name.is_bound { "=" } else { "" };
            format!("{}:{}{bound}", line(&name.place), scope(name.scope))
        });
        let members = places.members.iter().filter(|member| is_asked(&member.place)).map(|it| {
            format!("{}:{}@{}", line(&it.place), &source[it.object.clone()], scope(it.scope))
        });
        names.chain(members).collect::<Vec<_>>().join(" ")
    }

    #[test]
    fn a_name_belongs_to_the_scope_that_binds_it() {
        for (source, expected) in [
            ("def save(): pass\nsave()\n", "1:0= 2:0"),
            ("def save(x: 'save' = save): save(x)\n", "1:0= 1:0 1:0 1:0"),
            ("save = 1\ndef f():\n  save = 2\n  save\n", "1:0="),
            ("save = 1\ndef f(save): save\n", "1:0="),
            ("save = 1\ndef f():\n  global save\n  save += 1\n", "1:0= 3:0= 4:0="),
            ("save = 1\nclass A:\n  save = save\n  def f(self): save\n", "1:0= 3:1= 3:0 4:0"),
            (
                "def save(): pass\nclass A:\n  save()\n  def save(self, x=save): save\n  save\n",
                "1:0= 3:0 4:2= 4:0 4:0 5:2",
            ),
            ("save = 1\n[save for save in save]\n", "1:0= 2:0"),
            ("def f():\n  from b import save\n  save()\nsave\n", "2:1= 3:1 4:-"),
            ("from b import run as save\nsave\n", "1:0= 2:0"),
            ("from b import *\nsave\n", "2:-"),
            ("import b.c\nb.c.save\nb.run\n", "2:b.c@0 3:b@0"),
            ("import b as c\ndef f(b): b.save, c.save\n", "2:c@0"),
            ("try: x\nexcept E as save: save\n", "2:0= 2:0"),
            ("match x:\n  case [save, *run]: save\n", "2:0= 2:0= 2:0"),
            ("save = 1\n__all__ = ['save']\n__all__ += ('run',)\n", "1:0= 2:0 3:0"),
            ("save = 1\nglobals()['save']\nf'{save}'\ndel save\n", "1:0= 2:0 3:0 4:0="),
            ("def save(): pass\n@save\ndef f(): pass\n", "1:0= 2:0"),
            ("save = t.TypeVar('save')\nrun = NewType('save', int)\n", "1:0= 1:0 2:0="),
            (
                "import b, save\ndef f(*a):\n  # type: (*save, b.run) -> List[save]\n  pass # type: ignore[save]\n",
                "1:0= 3:0 3:0 3:b@0",
            ),
        ] {
            assert_eq!(shown(source), expected, "{source}");
        }
        assert_eq!(places("def f(:\n", "a.py").map(|_| ()), None);
    }

    #[test]
    fn a_name_is_read_while_the_file_loads_or_later() {
        for (source, expected) in [
            ("@save\ndef f(x=save): save\n", "Loading Loading Called"),
            (
                "class A(save):\n  x = save\n  def f(self, y=save): save\n",
                "Loading Loading Loading Called",
            ),
            (
                "a = [save for x in save]\nb = lambda x=save: save\n",
                "Loading Loading Loading Called",
            ),
            ("def f():\n  @save\n  def g(): pass\n", "Called"),
            ("def f(x: save) -> 'save': pass\n", "Loading Typing"),
            (
                "from __future__ import annotations\ndef f(x: save): save\ny: save = save\n",
                "Typing Called Typing Loading",
            ),
            ("if TYPE_CHECKING:\n  from a import save\n", "Typing"),
        ] {
            let places = places(source, "a.py").unwrap();
            let names = places.names.iter().filter(|name| &source[name.place.clone()] == "save");
            let when: Vec<String> = names.map(|name| format!("{:?}", name.when)).collect();
            assert_eq!(when.join(" "), expected, "{source}");
        }
    }

    #[test]
    fn variables_have_the_scope_of_their_function() {
        let source = "def f(save, x=save):\n  save = save\n  [save for save in x]\n  def g(): save\n  lambda save: save\nsave\n";
        let places = places_with_variables(source, "a.py").unwrap();
        let names = places.names.iter().filter(|name| &source[name.place.clone()] == "save");
        let shown: Vec<String> = names
            .map(|name| format!("{}:{:?}", name.place.start, name.scope.unwrap_or(9)))
            .collect();
        assert_eq!(shown, ["6:1", "14:9", "23:1", "30:1", "69:1", "94:9"]);
    }

    #[test]
    fn a_text_can_be_a_name_or_a_path() {
        let source = "a = ['b', \"\"\"b.c\"\"\", 'b c', '', r'b:c', f'b{a}', '1b']\n";
        let texts = places(source, "a.py").unwrap().texts;
        let texts: Vec<&str> = texts.into_iter().map(|text| &source[text]).collect();
        assert_eq!(texts, ["b", "b.c", "b:c"]);
    }
}
