# 0001: Dataset list health and metrics: deadlines, caching and per-datasource volume

- Status: Accepted
- Date: 2026-12-11
- Issue: Sanketika-Obsrv/issue-tracker#277

## Context

`POST /v2/datasets/list` returned every dataset with its health and metrics. In 2.1.1 it ran a full health check per dataset (Postgres, Druid, Flink, Kafka, Prometheus, Redis) plus an all-time scan of `system-events`, all in parallel and without timeouts. On Infosys wn-dev (117 datasets, ~45k `system-events` segments) a page load took longer than Kong's 60 s and returned 504.

## Decision

### What is checked
- Only Live datasets are health-checked. Retired and Purged rows get metrics and `health: null`.
- Infra health (Postgres, Druid, Flink, Kafka, Redis) does not depend on the dataset, so it is checked once and shared by every dataset in the request.
- Processing stats for all datasets come from one Druid groupBy on `system-events`, given half the deadline. Prometheus failure counts are per dataset (the dataset id is part of the metric name); they run `dataset_list_prometheus_concurrency` datasets at a time.
- `/v2/datasets/health` (single dataset) and the list build the six processing components with the same function.

### Volume
`total_events` is the all-time row count of the dataset's own primary Druid datasource (`datasource_ref`), counted `dataset_list_datasource_count_concurrency` datasources at a time. Obsrv ingests datasources without rollup (rollups are separate, non-primary datasources), so the row count is the number of events stored. A dataset without a Druid datasource (e.g. lakehouse only) has no volume.

### Unknown values are null
A metric that could not be fetched (no datasource, query failed, deadline reached) is returned as `null`, not 0. The consoles show `—`.

### Deadline
Each computation has one `AbortController`, aborted after `dataset_list_deadline_ms`. The signal is passed to every Druid and Prometheus call the request owns, so queries still running at the deadline are cancelled rather than left to load Druid. Work that finished is kept: functions return `{ results, complete }`, and a dataset whose health checks were cut off is left out (`health: null`) rather than reported UnHealthy.

Shared lookups (infra health, Druid datasource sizes) are not aborted by one request; they are bounded by a timeout instead. Processing health also has a backstop timeout slightly after the deadline, because its threshold lookup reads Postgres and cannot be aborted.

### Caching
- Results are cached per set of datasets for `dataset_list_cache_ttl_ms` (default 30 s, at most 10 sets) and concurrent identical requests share one computation. The cache key includes `datasource_ref`.
- Infra health and Druid datasource sizes are cached once for all sets (pages) for the same TTL. A failed size lookup is not cached.
- Caches are per pod.

### Per-page metrics
`include_metrics: false` returns the list without health or metrics; `POST /v2/datasets/list/metrics` returns them for up to `dataset_list_max_metrics_ids` dataset ids, so the consoles load metrics for the visible page only.

## Consequences
- The list call is bounded by the deadline plus at most a second, whatever the state of Druid, Prometheus or Kafka.
- After a deadline, some rows show `—` until the next computation (after the cache TTL).
- Volume of a dataset is now independent of `system-events` retention, but depends on the dataset's Druid datasource existing.
- Callers that do not send `include_metrics` get the same response shape as before, with `null` for unknown metrics.
