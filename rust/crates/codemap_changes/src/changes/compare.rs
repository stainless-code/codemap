//! Which declarations a change adds, changes, moves or removes.

use std::io;
use std::path::PathBuf;
use std::rc::Rc;

use codemap_commits::ChangedFile;
use codemap_db::rusqlite::{self, Connection};
use codemap_text::js;
use rustc_hash::{FxHashMap, FxHashSet};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use super::Problem;
use super::declarations::{Declaration, read_declarations};
use super::source::{Difference, Sources, compare};
use crate::sql;

/// A declaration that was moved keeps at least this share of its lines.
const SHARE_OF_SAME_LINES: f64 = 0.5;
/// One with another name as well needs more than a few that are always the same.
const SAME_LINES_OF_RENAMED: f64 = 10.0;

/// The project at one of the two commits.
#[derive(Debug)]
pub(crate) struct Side<'a> {
    pub(crate) db: &'a Connection,
    pub(crate) root: PathBuf,
    pub(crate) test_files: FxHashSet<String>,
}

impl<'a> Side<'a> {
    pub(crate) fn read(db: &'a Connection, root: PathBuf) -> rusqlite::Result<Self> {
        let test_files = sql::rows(db, "SELECT path FROM test_files", [], |row| row.get(0))?;
        Ok(Self { db, root, test_files: test_files.into_iter().collect() })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, JsonSchema, Serialize)]
#[schemars(rename = "DeclarationChange")]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Added,
    Changed,
    Moved,
    Removed,
}

#[derive(Clone, Debug)]
pub(crate) struct Change {
    pub(crate) kind: Kind,
    pub(crate) before: Option<Rc<Declaration>>,
    pub(crate) after: Option<Rc<Declaration>>,
    pub(crate) moved_from: Option<String>,
    pub(crate) renamed_from: Option<String>,
    pub(crate) has_other_signature: bool,
    /// Those of a class that is new or gone.
    pub(crate) methods: Option<Vec<Self>>,
}

impl Change {
    /// As it is now, or as it was before it was removed.
    pub(crate) fn declaration(&self) -> &Rc<Declaration> {
        self.after.as_ref().or(self.before.as_ref()).expect("every change has a side")
    }

    fn whole(kind: Kind, declaration: &Rc<Declaration>) -> Self {
        let methods =
            || declaration.members.iter().map(|member| Self::whole(kind, member)).collect();
        let is = |wanted: Kind| (kind == wanted).then(|| Rc::clone(declaration));
        Self {
            kind,
            before: is(Kind::Removed),
            after: is(Kind::Added),
            moved_from: None,
            renamed_from: None,
            has_other_signature: false,
            methods: declaration.is_class().then(methods),
        }
    }
}

#[derive(Debug, Default)]
pub(crate) struct Changes {
    pub(crate) changes: Vec<Change>,
    /// How many differ in nothing but their comments.
    pub(crate) only_comments: usize,
}

pub(crate) fn compare_declarations(
    before: &Side,
    now: &Side,
    files: &[&ChangedFile],
) -> Result<Changes, Problem> {
    let paths = |of: fn(&ChangedFile) -> Option<&str>| -> Vec<&str> {
        files.iter().filter_map(|file| of(file)).collect()
    };
    let old = read_declarations(before.db, &paths(|file| file.before.as_deref()))?;
    let current = read_declarations(now.db, &paths(|file| file.after.as_deref()))?;
    let mut comparison = Comparison {
        before: Sources::new(&before.root),
        now: Sources::new(&now.root),
        found: Changes::default(),
        removed: Vec::new(),
        added: Vec::new(),
    };
    for file in files {
        let of = |side: &FxHashMap<String, Vec<Rc<Declaration>>>, path: &Option<String>| {
            path.as_ref().and_then(|path| side.get(path)).cloned().unwrap_or_default()
        };
        comparison.compare_lists(&of(&old, &file.before), &of(&current, &file.after))?;
    }
    comparison.join_moved(Pairing::SameName)?;
    comparison.join_moved(Pairing::OtherName)?;
    let Comparison { mut found, removed, added, .. } = comparison;
    found.changes.extend(removed.iter().map(|old| Change::whole(Kind::Removed, old)));
    found.changes.extend(added.iter().map(|new| Change::whole(Kind::Added, new)));
    Ok(found)
}

struct Comparison<'a> {
    before: Sources<'a>,
    now: Sources<'a>,
    found: Changes,
    /// So far without a counterpart.
    removed: Vec<Rc<Declaration>>,
    added: Vec<Rc<Declaration>>,
}

type Pair = (Rc<Declaration>, Rc<Declaration>);

impl Comparison<'_> {
    /// By kind and name first, then by the name alone.
    fn compare_lists(
        &mut self,
        old: &[Rc<Declaration>],
        current: &[Rc<Declaration>],
    ) -> io::Result<()> {
        let mut old_left = old.to_vec();
        let mut current_left = current.to_vec();
        let keys: [fn(&Declaration) -> &str; 2] =
            [|declaration| &declaration.key, |declaration| &declaration.name_in_owner];
        for key_of in keys {
            let by_key: FxHashMap<&str, usize> =
                old_left.iter().enumerate().map(|(at, old)| (key_of(old), at)).collect();
            let mut taken = FxHashSet::default();
            let mut pairs: Vec<Pair> = Vec::new();
            current_left.retain(|current| {
                let old = by_key.get(key_of(current)).copied().filter(|old| taken.insert(*old));
                pairs.extend(old.map(|old| (Rc::clone(&old_left[old]), Rc::clone(current))));
                old.is_none()
            });
            let mut at = 0;
            old_left.retain(|_| {
                at += 1;
                !taken.contains(&(at - 1))
            });
            for (old, current) in pairs {
                self.compare_pair(&old, &current, false)?;
            }
        }
        self.removed.extend(old_left);
        self.added.extend(current_left);
        Ok(())
    }

    fn compare_pair(
        &mut self,
        old: &Rc<Declaration>,
        now: &Rc<Declaration>,
        is_moved: bool,
    ) -> io::Result<()> {
        let old_source = self.before.read(&old.file_path)?;
        let source = self.now.read(&now.file_path)?;
        let difference = compare(old, &old_source, now, &source);
        if is_moved || difference == Difference::Code {
            let has_signature = now.is_function || now.is_class() || now.kind == "component";
            self.found.changes.push(Change {
                kind: if difference == Difference::Code { Kind::Changed } else { Kind::Moved },
                moved_from: (old.file_path != now.file_path).then(|| old.file_path.clone()),
                renamed_from: (old.name_in_owner != now.name_in_owner).then(|| old.name.clone()),
                has_other_signature: has_signature
                    && old.signature(&old_source) != now.signature(&source),
                before: Some(Rc::clone(old)),
                after: Some(Rc::clone(now)),
                methods: None,
            });
        } else if difference == Difference::OnlyComments {
            self.found.only_comments += 1;
        }
        self.compare_lists(&old.members, &now.members)
    }

    fn join_moved(&mut self, pairing: Pairing) -> io::Result<()> {
        let pairs = self.find_pairs(pairing)?;
        let paired: FxHashSet<*const Declaration> =
            pairs.iter().flat_map(|(old, now)| [Rc::as_ptr(old), Rc::as_ptr(now)]).collect();
        let is_left = |declaration: &Rc<Declaration>| !paired.contains(&Rc::as_ptr(declaration));
        self.removed.retain(is_left);
        self.added.retain(is_left);
        for (old, now) in pairs {
            self.compare_pair(&old, &now, true)?;
        }
        Ok(())
    }

    /// The pairs with the most lines in common, best first.
    fn find_pairs(&mut self, pairing: Pairing) -> io::Result<Vec<Pair>> {
        let mut candidates: FxHashMap<String, Vec<usize>> = FxHashMap::default();
        for (at, added) in self.added.iter().enumerate() {
            if let Some(key) = pairing.key_of(added) {
                candidates.entry(key).or_default().push(at);
            }
        }
        let mut contents: Vec<Option<Content>> = self.added.iter().map(|_| None).collect();
        let mut pairs: Vec<(f64, usize, usize)> = Vec::new();
        for (old_at, old) in self.removed.iter().enumerate() {
            let Some(same) = pairing.key_of(old).and_then(|key| candidates.get(&key)) else {
                continue;
            };
            let old = Content::of(old, &mut self.before)?;
            for &at in same {
                if contents[at].is_none() {
                    contents[at] = Some(Content::of(&self.added[at], &mut self.now)?);
                }
                let current = contents[at].as_ref().expect("read right above");
                if let Some(share) = old.share_of_same_lines(current, pairing.same_lines()) {
                    pairs.push((share, old_at, at));
                }
            }
        }
        pairs.sort_by(|(a, ..), (b, ..)| b.total_cmp(a));
        let (mut used_old, mut used) = (FxHashSet::default(), FxHashSet::default());
        let mut chosen = Vec::new();
        for (_, old, at) in pairs {
            if used_old.contains(&old) || used.contains(&at) {
                continue;
            }
            used_old.insert(old);
            used.insert(at);
            chosen.push((Rc::clone(&self.removed[old]), Rc::clone(&self.added[at])));
        }
        Ok(chosen)
    }
}

/// Which declarations can be the same one in another place.
#[derive(Clone, Copy)]
enum Pairing {
    SameName,
    /// Only for classes with methods: a function is too small to be sure.
    OtherName,
}

impl Pairing {
    fn key_of(self, declaration: &Declaration) -> Option<String> {
        match self {
            Self::SameName => Some(format!("{}\0{}", declaration.name, declaration.key)),
            Self::OtherName => {
                let is_class = declaration.is_class() && !declaration.members.is_empty();
                is_class.then(|| declaration.kind.clone())
            }
        }
    }

    fn same_lines(self) -> f64 {
        match self {
            Self::SameName => 0.0,
            Self::OtherName => SAME_LINES_OF_RENAMED,
        }
    }
}

struct Content {
    lines: Vec<String>,
    /// How often each line with a word in it is there, without the first line,
    /// which has the name.
    counts: FxHashMap<String, usize>,
    size: usize,
}

impl Content {
    fn of(declaration: &Declaration, sources: &mut Sources) -> io::Result<Self> {
        let source = sources.read(&declaration.file_path)?;
        let lines: Vec<String> = declaration.code(&source).into_iter().map(str::to_owned).collect();
        let mut counts: FxHashMap<String, usize> = FxHashMap::default();
        let mut size = 0;
        for line in lines.iter().skip(1).map(|line| js::trim(line)) {
            if line.bytes().any(js::is_word) {
                *counts.entry(line.to_owned()).or_default() += 1;
                size += 1;
            }
        }
        Ok(Self { lines, counts, size })
    }

    #[expect(clippy::cast_precision_loss, reason = "a file has fewer lines than that")]
    fn share_of_same_lines(&self, other: &Self, at_least: f64) -> Option<f64> {
        if self.size == 0 || other.size == 0 {
            return (self.lines == other.lines).then_some(1.0);
        }
        let larger = self.size.max(other.size) as f64;
        let needed = (larger * SHARE_OF_SAME_LINES).max(at_least);
        if (self.size.min(other.size) as f64) < needed {
            return None;
        }
        let shared: usize = other
            .counts
            .iter()
            .map(|(line, count)| self.counts.get(line).map_or(0, |known| *known.min(count)))
            .sum();
        let shared = shared as f64;
        (shared >= needed).then_some(shared / larger)
    }
}
