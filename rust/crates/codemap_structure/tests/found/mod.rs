use codemap_db::rows::{Read, Rows, Table};
use codemap_structure::{Language, extract};
use codemap_text::{CloneTokens, Marker};

/// What a file becomes.
pub(crate) struct Found {
    rows: Rows,
    pub(crate) failure: Option<String>,
    pub(crate) clone_tokens: Option<CloneTokens>,
    pub(crate) markers: Vec<Marker>,
}

impl Found {
    pub(crate) fn of(language: Language, source: &str) -> Self {
        let mut rows = Rows::default();
        let found = extract(language, source, "a", &mut rows, true);
        let codemap_facts::Extracted { failure, clone_tokens, markers } = found;
        Self { rows, failure, clone_tokens, markers }
    }

    /// The values of each row, with `-` for none.
    pub(crate) fn rows<const N: usize>(&self, table: Table, columns: [&str; N]) -> Vec<String> {
        let shown = |value: Read| {
            let text = value.text().map(ToOwned::to_owned);
            text.or_else(|| value.number().map(|one| one.to_string()))
                .unwrap_or_else(|| "-".to_owned())
        };
        self.rows.read(table, columns).map(|row| row.map(shown).join(" ")).collect()
    }
}
