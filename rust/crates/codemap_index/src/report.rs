//! What a run says to the person who started it.

use std::time::Duration;

use codemap_db::rusqlite::{self, Connection};
use codemap_db::unfollowed::FileCounts;
use codemap_modules::Coverage;

use crate::run::{Indexed, Mode};
use crate::session::Session;

const RULER: &str = "  ───────────────────────────────────";

/// Files that were read, and what was wrong with them.
#[derive(Default)]
pub(crate) struct Stored {
    pub(crate) files: usize,
    /// They have the content that the index already knows.
    pub(crate) unchanged: usize,
    pub(crate) failures: usize,
    /// Each with the reason.
    pub(crate) unreadable: Vec<(String, String)>,
}

impl Stored {
    pub(crate) fn warn_unreadable(&self, session: &mut Session) {
        if let [(_, reason), ..] = &self.unreadable[..] {
            let count = self.unreadable.len();
            let paths = first_paths(self.unreadable.iter().map(|(path, _)| path), count);
            session.note(format!("Warning: {count} file(s) could not be read ({reason}): {paths}"));
        }
    }

    /// With the number of rows in each table.
    pub(crate) fn report(
        &self,
        db: &Connection,
        mode: Mode,
        took: Duration,
        session: &mut Session,
    ) -> rusqlite::Result<()> {
        warn_parse_errors(db, session)?;
        // Counting takes longer than a small update.
        if session.is_quiet {
            return Ok(());
        }
        let failures = match self.failures {
            0 => String::new(),
            count => format!(", {count} parse failures"),
        };
        let title = if mode == Mode::Full { "full rebuild" } else { "incremental" };
        let Self { files, unchanged, .. } = self;
        let took = took.as_millis();
        session.result(format!("\n  Codemap ({title})"));
        session
            .result(format!("  {files} files indexed, {unchanged} unchanged{failures}, {took}ms"));
        session.result(RULER);
        for (name, count) in count_rows(db)? {
            let name = format!("{name}:");
            session.result(format!("  {name:<14}{count}"));
        }
        session.result("");
        Ok(())
    }
}

fn warn_parse_errors(db: &Connection, session: &mut Session) -> rusqlite::Result<()> {
    let failed: Vec<String> = db
        .prepare("SELECT DISTINCT file_path FROM parse_errors ORDER BY file_path")?
        .query_map([], |row| row.get(0))?
        .collect::<Result<_, _>>()?;
    if !failed.is_empty() {
        let count = failed.len();
        let paths = first_paths(failed.iter(), count);
        session.note(format!("Warning: {count} file(s) with parse errors: {paths}"));
    }
    Ok(())
}

/// The last line.
pub(crate) fn report_end(
    db: &Connection,
    indexed: &Indexed,
    took: Duration,
    session: &mut Session,
) -> rusqlite::Result<()> {
    let total: i64 = db.query_row("SELECT count(*) FROM files", [], |row| row.get(0))?;
    let size: i64 = db.query_row(
        "SELECT page_count * page_size FROM pragma_page_count(), pragma_page_size()",
        [],
        |row| row.get(0),
    )?;
    let unfollowed = FileCounts::unfollowed_below(db, "")?;
    let &Indexed { mode, files, deleted, ref coverage } = indexed;
    let files = match mode {
        Mode::Full => format!("{total} {}", if total == 1 { "file" } else { "files" }),
        _ if deleted > 0 => format!("{files} of {total} files, removed {deleted}"),
        _ => format!("{files} of {total} files"),
    };
    session.result(format!(
        "  Indexed {files} in {} · {} database · {}",
        duration(took),
        bytes(size),
        share_resolved(coverage, unfollowed.as_ref()),
    ));
    Ok(())
}

pub(crate) fn report_coverage(coverage: &Coverage, session: &mut Session) {
    let mut print = |line: String| session.result(line);
    print("  Resolution coverage".to_owned());
    print(RULER.to_owned());
    for (name, count) in [
        ("resolved:", coverage.resolved),
        ("external:", coverage.external),
        ("not_indexed:", coverage.not_indexed),
        ("unresolved:", coverage.unresolved),
    ] {
        print(format!("  {name:<14}{count}"));
    }
    let percent = coverage.unresolved_ratio() * 100.0;
    print(format!("  {percent:.1}% of local imports lack graph edges"));
    for (title, specifiers) in [
        ("Top unresolved specifiers", &coverage.top_unresolved),
        ("Top non-indexed specifiers", &coverage.top_not_indexed),
    ] {
        if specifiers.is_empty() {
            continue;
        }
        print(RULER.to_owned());
        print(format!("  {title}"));
        for (specifier, count) in specifiers {
            print(format!("    {specifier:<30}{count}"));
        }
    }
    print(String::new());
}

fn share_resolved(coverage: &Coverage, unfollowed: Option<&FileCounts>) -> String {
    let has_some = coverage.resolved + coverage.unresolved + coverage.not_indexed > 0;
    let percent = (1.0 - coverage.unresolved_ratio()) * 100.0;
    let share = format!("{percent:.1}% of local imports resolved");
    match unfollowed {
        None if has_some => share,
        None => "no local imports".to_owned(),
        Some(files) if has_some => format!("{share}, but those of {files} not followed"),
        Some(files) => format!("imports of {files} not followed"),
    }
}

fn first_paths<'a>(paths: impl Iterator<Item = &'a String>, count: usize) -> String {
    const SHOWN: usize = 5;
    let shown: Vec<&str> = paths.take(SHOWN).map(String::as_str).collect();
    let more = if count > SHOWN { ", ..." } else { "" };
    format!("{}{more}", shown.join(", "))
}

fn count_rows(db: &Connection) -> rusqlite::Result<Vec<(&'static str, i64)>> {
    [
        ("files", "files"),
        ("symbols", "symbols"),
        ("imports", "imports"),
        ("exports", "exports"),
        ("components", "components"),
        ("dependencies", "dependencies"),
        ("markers", "markers"),
        ("type_members", "type_members"),
        ("type_heritage", "type_heritage"),
        ("calls", "calls"),
        ("css_vars", "css_variables"),
        ("css_classes", "css_classes"),
        ("css_keyframes", "css_keyframes"),
        ("scopes", "scopes"),
        ("references", "references"),
        ("bindings", "bindings"),
        ("import_specifiers", "import_specifiers"),
        ("function_params", "function_params"),
        ("runtime_markers", "runtime_markers"),
        ("test_suites", "test_suites"),
        ("re_export_chains", "re_export_chains"),
        ("module_cycles", "module_cycles"),
        ("dynamic_imports", "dynamic_imports"),
        ("file_metrics", "file_metrics"),
        ("file_churn", "file_churn"),
    ]
    .into_iter()
    .map(|(name, table)| {
        let count = format!("SELECT count(*) FROM \"{}\"", codemap_db::rows_of(table));
        Ok((name, db.query_row(&count, [], |row| row.get(0))?))
    })
    .collect()
}

fn duration(elapsed: Duration) -> String {
    if elapsed.as_millis() < 1000 {
        format!("{}ms", elapsed.as_millis())
    } else {
        format!("{:.1}s", elapsed.as_secs_f64())
    }
}

#[expect(clippy::cast_precision_loss, reason = "shown with one digit")]
fn bytes(size: i64) -> String {
    if size < 1024 {
        return format!("{size} B");
    }
    let mut value = size as f64 / 1024.0;
    let mut unit = "KB";
    for larger in ["MB", "GB"] {
        if value >= 1024.0 {
            value /= 1024.0;
            unit = larger;
        }
    }
    let digits = usize::from(value < 10.0);
    format!("{value:.digits$} {unit}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_have_a_unit() {
        const MB: i64 = 1024 * 1024;
        for (size, text) in [
            (512, "512 B"),
            (15 * 1024, "15 KB"),
            (800 * 1024, "800 KB"),
            (MB * 14 / 10, "1.4 MB"),
            (3 * 1024 * MB, "3.0 GB"),
        ] {
            assert_eq!(bytes(size), text);
        }
        for (milliseconds, text) in [(999, "999ms"), (2400, "2.4s"), (61_000, "61.0s")] {
            assert_eq!(duration(Duration::from_millis(milliseconds)), text);
        }
    }
}
