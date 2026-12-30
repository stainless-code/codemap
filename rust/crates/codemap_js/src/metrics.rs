use codemap_text::{count, js};

use crate::lines::Lines;
use crate::rows::{FileMetrics, FileRows, SymbolKind};

pub(crate) fn of(source: &str, lines: &Lines, rows: &FileRows<'_>) -> FileMetrics {
    let mut metrics = FileMetrics {
        total_lines: lines.count(),
        export_count: count(rows.exports.len()),
        ..FileMetrics::default()
    };
    for (start, end) in lines.ranges() {
        let line = &source[start..end];
        let text = &line[js::spaces(line)..];
        if text.is_empty() {
            metrics.blank_lines += 1;
        } else if text.starts_with('*') || text.starts_with("//") || text.starts_with("/*") {
            metrics.comment_lines += 1;
        }
    }
    metrics.code_lines = metrics.total_lines - metrics.blank_lines - metrics.comment_lines;
    for symbol in &rows.symbols {
        *match symbol.kind {
            SymbolKind::Function => &mut metrics.function_count,
            SymbolKind::Class => &mut metrics.class_count,
            SymbolKind::Interface => &mut metrics.interface_count,
            SymbolKind::Const => &mut metrics.const_count,
            SymbolKind::Let => &mut metrics.let_count,
            SymbolKind::Var => &mut metrics.var_count,
            _ => continue,
        } += 1;
    }
    metrics
}
