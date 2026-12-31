//! Whether others can install a package of Python decides which of its names are
//! listed, and only a person knows it for certain.

use std::collections::BTreeSet;

use codemap_answers::Rows;
use codemap_db::has_query_table;
use codemap_db::rusqlite::types::Value;
use codemap_db::rusqlite::{self, Connection};

use super::uncertain::{IN_PUBLIC_PACKAGE, column, is_certain, is_python};
use super::{first_files, texts};

/// What codemap takes the packages for, if that changes the list, and how to say
/// otherwise.
pub(super) fn find(db: &Connection, judged: &Rows) -> rusqlite::Result<Vec<String>> {
    let mut messages = Vec::new();
    if !has_query_table(db, "kept_packages")? {
        return Ok(messages);
    }
    let text = |row: &[Value], name: &str| match column(judged, name).map(|at| &row[at]) {
        Some(Value::Text(text)) => text.clone(),
        _ => String::new(),
    };
    let public = judged.rows.iter().filter(|row| text(row, "why") == IN_PUBLIC_PACKAGE);
    let public: BTreeSet<String> = public.map(|row| text(row, "seen_at")).collect();
    if !public.is_empty() {
        let manifests: Vec<String> = public.into_iter().collect();
        messages.push(format!(
            "Others may install what {} {}, so its public names are left out. If nobody does, add the classifier `Private :: Do Not Upload` there.",
            first_files(&manifests),
            if manifests.len() == 1 { "builds" } else { "build" },
        ));
    }
    let is_certain = is_certain(judged);
    if judged.rows.iter().any(|row| is_certain(row) && is_python(&text(row, "file_path"))) {
        let kept = texts(db, "SELECT manifest FROM temp.kept_packages ORDER BY manifest")?;
        if !kept.is_empty() {
            messages.push(format!(
                "{} can build a package, but nothing here publishes it, so its public names are listed too. If others install it, say in its README how: `pip install <name>`.",
                first_files(&kept),
            ));
        }
    }
    Ok(messages)
}
