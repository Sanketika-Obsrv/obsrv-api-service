# 5. Null fields in schema generation

## Status

Accepted

## Context

`POST /v2/datasets/dataschema` infers a schema per sample record, merges them, and resolves fields whose records disagree on type (a "type conflict"). A sample field that was `null` returned a generic 500 (Sanketika-Obsrv/issue-tracker#255), and fields that were null in only some records resolved to the wrong type, lost their date format, or lost their nested fields. Fixed in Sanketika-Obsrv/obsrv-api-service#391.

## Decision

- `null` marks that a field can be empty; it is not a type to resolve to. Conflict resolution ignores it when picking the winning type (`SchemaAnalyser.findDataTypeConflicts`), and an all-null field becomes `type: "null"` with a `NULL_FIELD` suggestion.
- `"null"` is deliberately kept out of a conflict's `oneof`/`values`. It was added once and reverted: listing it made the console offer "Change Data Type to Null", which clears the field's arrival format, and nothing downstream reads `oneof` as a nullability flag.
- Inferred type lists such as `["string", "null"]` (nullable fields inside arrays of objects) are normalised to the non-null type right after inference. User-uploaded JSON schemas are left as they are.
- On a type conflict, formats are tracked per type, and a format (`date-time`, `epoch`, …) is kept only if every record of the winning type had it. The merged schema's format can't be used: `_.merge` takes it from any record, including one of the losing type, so one epoch value among strings would make a text field `epoch`.
- A resolved type keeps only the shape that fits it: `properties` on objects (and arrays without `items`), `items` on arrays. Conflicts are resolved per path, so a child path of the losing type can otherwise leave a shape behind.
- A record that is `null` where others hold an object is skipped when the cardinality analyser walks into nested fields.

## Consequences

- Known limitation: a field without a type conflict still takes a date format if any single record had one (this predates #391). Because of that, adding a null to a sample can change the result: `["abc", "xyz", <date>]` gives `date-time`, with a null added it gives `string`. Tracked in Sanketika-Obsrv/issue-tracker#276.
- Changing the no-conflict rule would change the generated schema of every dataset with an occasional date value, so it needs a product decision first.
