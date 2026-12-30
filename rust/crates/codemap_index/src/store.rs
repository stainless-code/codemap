use codemap_css::Stylesheet;
use codemap_db::rows::{Import, ParseError, ScriptRows};
use codemap_db::rusqlite::{self, Connection};
use codemap_db::{FileStore, Insert};
use codemap_text::{Marker, Suppression};

use crate::read::{Content, Parsed};

/// Writes the rows of all kinds of files.
pub(crate) struct Store<'db> {
    files: FileStore<'db>,
    markers: Insert<'db>,
    suppressions: Insert<'db>,
    css_variables: Insert<'db>,
    css_classes: Insert<'db>,
    css_keyframes: Insert<'db>,
}

impl<'db> Store<'db> {
    pub(crate) fn new(db: &'db Connection) -> rusqlite::Result<Self> {
        Ok(Self {
            files: FileStore::new(db)?,
            markers: Insert::new(
                db,
                "markers",
                "file_path, line_number, kind, content, column_start, column_end",
            )?,
            suppressions: Insert::new(db, "suppressions", "file_path, line_number, recipe_id")?,
            css_variables: Insert::new(
                db,
                "css_variables",
                "file_path, name, value, scope, line_number",
            )?,
            css_classes: Insert::new(db, "css_classes", "file_path, name, is_module, line_number")?,
            css_keyframes: Insert::new(db, "css_keyframes", "file_path, name, line_number")?,
        })
    }

    pub(crate) fn add(&mut self, content: &Content) -> rusqlite::Result<()> {
        let path = &content.file.path;
        self.files.file(&content.file)?;
        self.files.parse_errors(path, &content.errors)?;
        match &content.parsed {
            Parsed::Text => {}
            Parsed::Stylesheet(sheet) => self.stylesheet(path, sheet)?,
            Parsed::Script(rows) => self.files.script(path, rows)?,
            Parsed::Failed(failure) => {
                let message = format!("parser threw: {failure}");
                self.files.parse_errors(path, &[ParseError { line: 0, column: 0, message }])?;
            }
        }
        self.notes(path, &content.markers, &content.suppressions)
    }

    fn notes(
        &mut self,
        path: &str,
        markers: &[Marker],
        suppressions: &[Suppression],
    ) -> rusqlite::Result<()> {
        self.markers.rows(markers, |out, marker| {
            out.add(&[
                &path,
                &marker.line_number,
                &marker.kind,
                &marker.content,
                &marker.column_start,
                &marker.column_end,
            ])
        })?;
        self.suppressions.rows(suppressions, |out, suppression| {
            out.add(&[&path, &suppression.line_number, &suppression.recipe_id])
        })
    }

    fn stylesheet(&mut self, path: &str, sheet: &Stylesheet) -> rusqlite::Result<()> {
        self.css_variables.rows(&sheet.variables, |out, variable| {
            out.add(&[
                &path,
                &variable.name,
                &variable.value,
                &variable.scope,
                &variable.line_number,
            ])
        })?;
        self.css_classes.rows(&sheet.classes, |out, class| {
            out.add(&[&path, &class.name, &class.is_module, &class.line_number])
        })?;
        self.css_keyframes.rows(&sheet.keyframes, |out, keyframes| {
            out.add(&[&path, &keyframes.name, &keyframes.line_number])
        })?;
        let imports = sheet.imports.iter().map(|import| Import {
            source: import.source.clone(),
            kind: "import",
            specifiers: "[]".to_owned(),
            is_type_only: false,
            line_number: import.line_number,
            line_end: None,
        });
        self.files.script(path, &ScriptRows { imports: imports.collect(), ..ScriptRows::default() })
    }
}
