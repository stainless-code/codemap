//! The project where the change starts.

use codemap_commits::{Base, BaseIndex};
use codemap_project::Refusal;

pub(crate) struct Then {
    pub(crate) index: BaseIndex,
    /// All files, if somebody reads those that the index doesn't have.
    pub(crate) files: Option<Vec<String>>,
}

impl Then {
    pub(crate) fn open(base: &Base) -> Result<Self, Refusal> {
        Self::of(base, base.open()?)
    }

    /// Together with the index of the project, see [`Base::open_with`].
    pub(crate) fn open_with<T>(
        base: &Base,
        open: impl FnMut() -> Result<T, Refusal>,
    ) -> Result<(T, Result<Self, Refusal>), Refusal> {
        let (now, index) = base.open_with(open)?;
        Ok((now, index.and_then(|index| Self::of(base, index))))
    }

    fn of(base: &Base, mut index: BaseIndex) -> Result<Self, Refusal> {
        let files = base
            .with_all_files
            .then(|| index.write_all_files(base.config, base.commit))
            .transpose()?;
        Ok(Self { index, files })
    }
}
