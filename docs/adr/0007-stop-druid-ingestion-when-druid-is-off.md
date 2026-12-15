# 7. Stop Druid ingestion when Druid is switched off

## Status

Accepted

## Context

On publish, the command service submits the Druid ingestion spec for every Druid datasource of the dataset. It did not check whether Druid (`indexing_config.olap_store_enabled`) is still on, so unticking Druid and publishing left the supervisor running and events kept landing in Druid.

The Druid datasource record is kept when Druid is switched off, so turning Druid back on can reuse it.

## Decision

When publishing an event dataset with Druid off, the command service terminates the supervisor of each of its Druid datasources (rollups included) instead of submitting the spec. A 404 from Druid (no running supervisor) is not an error. Any other status is handled like a failed submit: the step stops and the draft is kept, so the publish can be retried. An unreachable router raises, as the submit does. management-api-service's command treats the status the same way.

If the setting is missing (older datasets), the spec is submitted as before.

## Consequences

- Unticking Druid stops new data reaching Druid; the data already in Druid stays queryable.
- Ticking Druid again submits the spec, which restarts the supervisor.
