{OFFERS}
SELECT o.id AS wanted, i.source, i.file_path, i.line_number AS line_start
FROM offers o
CROSS JOIN import_specifiers s ON s.imported_name = o.name AND s.kind = 'named'
CROSS JOIN imports i ON i.id = s.import_id AND i.resolved_path IS NULL
UNION
SELECT o.id, NULL, r.file_path, r.line_start
FROM offers o
CROSS JOIN "references" r ON r.name = o.name AND r.kind = 'type'
CROSS JOIN bindings b ON b.reference_id = r.id AND b.resolution_kind = 'unresolved'
