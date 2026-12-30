//! The project where the change starts.

use codemap_commits::{Base, BaseIndex};
use codemap_project::Refusal;

pub(crate) struct Then {
    pub(crate) index: BaseIndex,
    /// All files, if somebody reads those that the index doesn't have.
    pub(crate) files: Option<Vec<String>>,
}

impl Then {
    pub(crate) fn open(base: Base, needs_all_files: bool) -> Result<Self, Refusal> {
        let mut index = base.open()?;
        let write = || index.write_all_files(base.config, base.commit);
        let files = needs_all_files.then(write).transpose()?;
        Ok(Self { index, files })
    }
}
