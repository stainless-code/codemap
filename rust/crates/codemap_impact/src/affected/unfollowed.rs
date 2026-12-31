//! Changed files of which codemap can't know who uses them, such as one in Go, a
//! schema or a `Dockerfile`. "No test" would be a wrong answer that looks right.

use std::path::Path;

use codemap_db::unfollowed::{followed_languages, is_followed};
use codemap_lockfiles::is_lockfile;
use codemap_modules::is_manifest;
use codemap_modules::load_patterns::PatternLoads;
use rusqlite::Connection;

use super::walk::{MoreImporters, importers_of};
use super::{AffectedTest, GoneFiles};
use crate::words::{by_count, count};

pub(super) struct Unfollowed {
    pub(super) files: Vec<String>,
    /// Those that codemap follows, in words.
    languages: String,
}

impl Unfollowed {
    /// A file that isn't code, such as a picture, counts as known when an import
    /// leads to it. Lock files and manifests have answers of their own.
    pub(super) fn among(
        db: &Connection,
        changed: &[String],
        gone: &GoneFiles,
    ) -> rusqlite::Result<Self> {
        let mut files = Vec::new();
        let mut loads = None;
        for path in changed {
            let is_outside = path.starts_with("../") || Path::new(path).has_root();
            if is_outside
                || is_lockfile(path)
                || is_manifest(path)
                || codemap_loads::is_code(path)
                || is_followed(db, path)?
            {
                continue;
            }
            let loads = match &mut loads {
                Some(loads) => loads,
                none => none.insert(PatternLoads::read(db)?),
            };
            let more = MoreImporters { gone: Some(&gone.importers), loads, without: None };
            if importers_of(db, std::slice::from_ref(path), 1, more)?.len() == 1 {
                files.push(path.clone());
            }
        }
        Ok(Self { files, languages: followed_languages(db)? })
    }

    /// The config of a test runner can be any kind of file, and has its tests.
    pub(super) fn without_loaded(mut self, tests: &[AffectedTest]) -> Self {
        self.files
            .retain(|file| tests.iter().all(|test| test.loaded_through.as_ref() != Some(file)));
        self
    }

    /// Nothing if there is no such file.
    pub(super) fn reason(&self) -> Option<String> {
        let files = self.named()?;
        let them = by_count(self.files.len(), "it", "them");
        Some(format!(
            "codemap affected: codemap only follows imports in {}, and none of them leads to {files}, so tests that concern {them} may be missing.",
            self.languages
        ))
    }

    /// For a change that is about nothing else.
    pub(super) fn sentence(&self) -> Option<String> {
        Some(format!(
            "Codemap can't tell which tests concern {}: it only follows imports in {}, and none of them leads there.",
            self.named()?,
            self.languages
        ))
    }

    fn named(&self) -> Option<String> {
        let first = self.files.first()?;
        Some(match self.files.len() - 1 {
            0 => format!("`{first}`"),
            more => format!("`{first}` and {}", count(more, "other changed file")),
        })
    }
}
