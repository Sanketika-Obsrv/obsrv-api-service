# 4. Denorm preview for PII detection on joined fields

## Status

Accepted

## Context

The console suggests PII fields by running detection on the dataset's sample event. Fields that Data Denormalization joins from a master dataset (for example `school.INSTITUTION_EMAIL`) only exist after the denormalizer runs, so they were never checked and masking could not be set on them (Sanketika-Obsrv/issue-tracker#253). The console has no way to build the joined event itself: it would need every master's sample data and the denorm rules applied the same way the pipeline applies them.

## Decision

`GET /v2/datasets/denorm-preview/:dataset_id?mode=edit` returns `{ event, unavailable_denorm_fields }`.

- `event` is the dataset's own sample (`sample_data.mergedEvent`) flattened to dotted keys, with each master's sample flattened under its `denorm_out_field` (`school.INSTITUTION_EMAIL`). Keys are flat because PII detection matches on field names and the console already sends a flattened event for datasets without denorm.
- `mode=edit` reads the draft dataset, since that is what the Processing step edits; no `mode` reads the live dataset. Any other value, or a repeated `mode`, is a 400.
- Masters are always read from the live `datasets` table with `status: Live` and `type: master`, in both modes. That is the set the pipeline can join: publishing checks that every denorm master exists and is Live (`DatasetStatusTransition`), so a draft-only, retired or missing master is not joined.
- A denorm field names its master by `dataset_id`, or, in older imported configs, only by `redis_db`. Both are resolved the same way `validateDenorms` in `DatasetImportHelper` does: match on `dataset_id`, otherwise on `dataset_config.cache_config.redis_db`.
- An out-field is listed in `unavailable_denorm_fields` when its master is missing, not live, or has no real sample: an empty `mergedEvent` or a `$schema` placeholder left by a schema upload. The console names these out-fields so the user knows PII detection did not cover them, instead of silently showing fewer suggestions.
- If the dataset's own sample is not real (empty or a `$schema` placeholder), the response is an empty `event` with every out-field in `unavailable_denorm_fields`. Schema keywords (`$schema`, `properties.name.type`) never reach PII detection, and the console says which joined fields were not checked instead of showing suggestions for a dataset that has no data yet.

## Consequences

- The preview is a sample-data view. It shows which fields the joins would add for the samples on record; it is not a guarantee of what the pipeline will join for a given event.
- All live masters are read on each call, as `validateDenorms` does. Master counts are small; if that changes, match ids first and fetch `sample_data` only for the matches.
- Consumers: obsrv-web-console and obsrv-management-console-ext (Processing step). Their handling of the response is in their own ADRs.
