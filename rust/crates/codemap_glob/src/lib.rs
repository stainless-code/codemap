//! Finds files by patterns, with the rules of tinyglobby: `!` leaves out what
//! another pattern takes, `*` also takes names that start with a dot, and links
//! are never followed.

mod pattern;

use std::fs;
use std::path::Path;

use fancy_regex::Regex;

/// The patterns are read once, and then match many paths.
#[derive(Debug)]
pub struct Globs {
    included: Matcher,
    excluded: Matcher,
    start: String,
}

impl Globs {
    /// `ignored` patterns have no `!` in front.
    pub fn new(patterns: &[String], ignored: &[String]) -> Self {
        let mut included = Vec::new();
        let mut excluded: Vec<String> = ignored.iter().filter_map(|one| normalized(one)).collect();
        for pattern in patterns {
            match pattern.strip_prefix('!').filter(|rest| !rest.starts_with('(')) {
                Some(rest) if rest.starts_with('!') && !rest.starts_with("!(") => {}
                Some(rest) => excluded.extend(normalized(rest)),
                None => included.extend(normalized(pattern)),
            }
        }
        Self {
            start: shared_folder(&included),
            included: Matcher::new(included),
            excluded: Matcher::new(excluded),
        }
    }

    /// The folder that all patterns share, `""` for the root. The search begins
    /// here, so a disk that ignores case finds this folder in any spelling.
    pub fn start(&self) -> &str {
        &self.start
    }

    /// The files below `root`, in no particular order.
    #[expect(clippy::filetype_is_file, reason = "a pipe would be read forever")]
    pub fn find(&self, root: &Path) -> Vec<String> {
        let mut files = Vec::new();
        let mut folders = vec![self.start.clone()];
        while let Some(folder) = folders.pop() {
            // Unreadable folders hold nothing for us.
            let Ok(entries) = fs::read_dir(root.join(&folder)) else { continue };
            for entry in entries.flatten() {
                let Ok(kind) = entry.file_type() else { continue };
                let name = entry.file_name();
                let name = name.to_string_lossy();
                let path =
                    if folder.is_empty() { name.into_owned() } else { format!("{folder}/{name}") };
                if kind.is_dir() {
                    if !self.excluded.matches(&path) {
                        folders.push(path);
                    }
                } else if kind.is_file()
                    && self.included.matches(&path)
                    && !self.excluded.matches(&path)
                {
                    files.push(path);
                }
            }
        }
        files
    }

    /// Whether [`Self::find`] would find this path.
    pub fn takes(&self, path: &str) -> bool {
        let below_start = if self.start.is_empty() {
            0
        } else if path.starts_with(&self.start) && path[self.start.len()..].starts_with('/') {
            self.start.len() + 1
        } else {
            return false;
        };
        self.included.matches(path)
            && !self.excluded.matches(path)
            && !path[below_start..]
                .match_indices('/')
                .any(|(slash, _)| self.excluded.matches(&path[..below_start + slash]))
    }
}

#[derive(Debug)]
struct Matcher {
    patterns: Vec<String>,
    regex: Option<Regex>,
}

impl Matcher {
    fn new(patterns: Vec<String>) -> Self {
        let mut sources: Vec<String> =
            patterns.iter().map(|pattern| pattern::to_regex(pattern)).collect();
        let join = |sources: &[String]| {
            let is_empty = sources.is_empty();
            (!is_empty).then(|| Regex::new(&format!("^(?:{})$", sources.join("|"))))
        };
        let regex = match join(&sources) {
            // A pattern that makes no sense matches only its own text.
            Some(Err(_)) => {
                sources.retain(|source| Regex::new(source).is_ok());
                join(&sources)
            }
            joined => joined,
        };
        let regex = regex.and_then(Result::ok);
        Self { patterns, regex }
    }

    fn matches(&self, path: &str) -> bool {
        // An error means that it gave up on a pattern with too many ways to match.
        self.regex.as_ref().is_some_and(|regex| regex.is_match(path).unwrap_or(false))
            || self.patterns.iter().any(|pattern| pattern == path)
    }
}

/// Without `./`, `//` and `..`. Nothing if the pattern leads out of the root.
fn normalized(pattern: &str) -> Option<String> {
    let mut parts: Vec<&str> = Vec::new();
    for part in pattern.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            part => parts.push(part),
        }
    }
    if parts.is_empty() || pattern.starts_with('/') { None } else { Some(parts.join("/")) }
}

/// `src/**` also takes a file `src`, so it starts one folder above.
fn shared_folder(patterns: &[String]) -> String {
    let mut shared: Option<Vec<String>> = None;
    for pattern in patterns {
        let parts: Vec<&str> = pattern.split('/').collect();
        let (last, folders) = parts.split_last().expect("a split has at least one part");
        let mut start: Vec<String> = folders.iter().map_while(|part| plain_name(part)).collect();
        if *last == "**" && start.len() == folders.len() {
            start.pop();
        }
        if let Some(shared) = shared {
            let same = shared.iter().zip(&start).take_while(|(a, b)| a == b).count();
            start.truncate(same);
        }
        shared = Some(start);
    }
    shared.unwrap_or_default().join("/")
}

/// The name of a folder, if this part of a pattern can only mean one.
fn plain_name(part: &str) -> Option<String> {
    let mut name = String::new();
    let mut chars = part.chars();
    while let Some(c) = chars.next() {
        match c {
            '\\' => name.push(chars.next()?),
            '*' | '?' | '[' | ']' | '{' | '}' | '(' | ')' | '!' | '|' | '"' => return None,
            c => name.push(c),
        }
    }
    Some(name)
}
