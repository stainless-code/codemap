use codemap_edits::Answer;
use codemap_text::js;

/// `name` is the recipe, or `--rows`.
pub(super) fn describe(answer: &Answer, name: &str, is_dry_run: bool) -> String {
    let mut lines = outcome(answer, name, is_dry_run);
    lines.extend(skipped_uses(answer, name));
    lines.join("\n")
}

fn outcome(answer: &Answer, name: &str, is_dry_run: bool) -> Vec<String> {
    let summary = &answer.summary;
    if !answer.conflicts.is_empty() {
        return if answer.applied { stopped(answer, name) } else { refused(answer, name) };
    }
    let mut lines = Vec::new();
    if let (Some(passes), Some(reason)) = (answer.passes, answer.terminated_by) {
        let reason = reason.text();
        lines.push(format!(
            "apply {name}: loop finished ({passes} passes, terminated_by={reason})."
        ));
    }
    lines.push(if is_dry_run && answer.files.is_empty() {
        format!("apply {name} --dry-run: no rows applicable.")
    } else if is_dry_run {
        let (files, rows) = (summary.files, summary.rows);
        format!("apply {name} --dry-run: would modify {files} files ({rows} rows).")
    } else if answer.applied {
        let (files, rows) = (summary.files_modified, summary.rows_applied);
        format!("apply {name}: modified {files} files, applied {rows} rows.")
    } else {
        format!("apply {name}: no rows applicable.")
    });
    lines.extend(answer.hint.clone());
    lines
}

/// Nothing was written.
fn refused(answer: &Answer, name: &str) -> Vec<String> {
    let mut lines = vec![format!(
        "apply {name}: aborted ({} conflicts in {} files); see --json for details",
        answer.summary.conflicts, answer.summary.files_with_conflicts
    )];
    let about_evidence = answer.conflicts.iter().filter(|it| it.reason.is_about_evidence());
    lines.extend(about_evidence.map(|conflict| {
        let signal = conflict.signal_id.as_deref().unwrap_or("(no signal_id)");
        let (path, line) = (&conflict.file_path, conflict.line_start);
        format!("  - {signal} {path}:{line} ({})", conflict.reason.text())
    }));
    lines.extend(answer.hint.clone());
    lines
}

/// A later pass of `--until-empty` met a conflict.
fn stopped(answer: &Answer, name: &str) -> Vec<String> {
    let summary = &answer.summary;
    let files = summary.files_with_conflicts;
    let noun = if files == 1 { "file" } else { "files" };
    let pass = answer.passes.unwrap_or_default();
    let first = format!(
        "apply {name}: modified {} files, applied {} rows, left {files} {noun} alone. The loop stopped in pass {pass}.",
        summary.files_modified, summary.rows_applied
    );
    let mut lines = vec![first, "Modified:".to_owned()];
    lines.extend(answer.files.iter().map(|file| format!("  - {}", file.file_path)));
    lines.push(format!("Left alone in pass {pass}:"));
    for conflict in &answer.conflicts {
        let line = format!("  - {}: {}", conflict.file_path, conflict.reason.text());
        if !lines.contains(&line) {
            lines.push(line);
        }
    }
    lines
}

fn skipped_uses(answer: &Answer, name: &str) -> Vec<String> {
    let skipped = &answer.skipped_uses;
    if skipped.is_empty() {
        return Vec::new();
    }
    let noun = if skipped.len() == 1 { "use" } else { "uses" };
    let count = skipped.len();
    let first = match name {
        "remove-export-keyword" => {
            format!("apply: left alone {}, each with its reason:", js::counted(count, "export"))
        }
        "rename-preview" => format!("apply: {count} possible {noun} not renamed — check by hand:"),
        _ => format!("apply: {count} possible {noun} not changed — check by hand:"),
    };
    let places = skipped.iter().map(|place| {
        let reason = place.reason.as_ref().map_or_else(String::new, |it| format!(" ({it})"));
        format!("  - {}:{}{reason}", place.file_path, place.line_start)
    });
    std::iter::once(first).chain(places).collect()
}

/// What a person agrees to.
pub(super) fn question(preview: &Answer, name: &str) -> String {
    let summary = &preview.summary;
    let mut lines = vec![format!("apply {name}: {} files, {} rows", summary.files, summary.rows)];
    lines.extend(preview.files.iter().map(|file| format!("  - {}", file.file_path)));
    lines.extend(skipped_uses(preview, name));
    lines.push(String::new());
    lines.join("\n")
}
