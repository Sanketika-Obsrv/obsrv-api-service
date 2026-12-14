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
- Processing stats for all datasets come from one Druid groupBy on `system-events`, given half the deadline. If that query fails or times out, no dataset's processing health is known: those datasets are left out (health `null`) instead of all being marked UnHealthy. An infra outage still marks them UnHealthy, since infra health is known.
- Prometheus failure counts are per dataset (the dataset id is part of the metric name); they run `dataset_list_prometheus_concurrency` datasets at a time, with a dataset's four queries in parallel. Unlike the Druid stats query, a failed Prometheus query still marks that failure component UnHealthy, as `/v2/datasets/health` always has; a Prometheus outage therefore shows Live datasets as UnHealthy rather than unknown.
- `/v2/datasets/health` (single dataset) and the list build the six processing components with the same function.

### Volume
`total_events` is the number of rows Druid currently knows for the dataset's own primary Druid datasource (`datasource_ref`). All counts come from one unfiltered Druid SQL query on `sys.segments` (`SUM(num_rows)` over published, not overshadowed segments plus realtime ones), which reads segment metadata instead of scanning data. The broker builds that table from every segment in the cluster whatever the filter, so the query is run once and its result is cached and shared across pages for `dataset_list_cache_ttl_ms`, like the datasource sizes; a failed query is not cached. Obsrv ingests datasources without rollup (rollups are separate, non-primary datasources), so the row count is the number of events stored.

Limits of the value:
- Druid reports `num_rows` as 0 until the broker has read a segment's metadata (e.g. right after a broker restart, or for new segments) and for published segments that are not loaded (drop/retention rules), so Volume can briefly read low.
- A datasource with no segments, or one hidden from the API's Druid user by datasource permissions, has no row and shows 0.
- A dataset without a Druid datasource (e.g. lakehouse only) has no volume (`null`).
- The Druid user the API runs as needs read access to system tables; if it is denied, Volume is `null` for every dataset.

### Day counts and failures
Defined as the consoles' per-card queries did, so the numbers do not change when the consoles read them from this API:
- `events_today` / `events_yesterday`: events the router delivered successfully (`system-events` with `ctx_module=processing`, `ctx_pdata_pid=router`, no `error_code`), over Asia/Kolkata days, in one Druid query for all datasets.
- `failed_today` (Live datasets only): the sum over the day of every pipeline stage's failure counters in Prometheus (dedup, validator, extractor failed and duplicate, transform, and router except for master datasets), one query per dataset at `dataset_list_prometheus_concurrency`. Each counter is summed separately, tagged with its own label and joined with `or`, so a counter with no series adds nothing and counters with the same labels don't collide (a single `{__name__=~"..."}` selector fails with "vector cannot contain metrics with the same labelset" once `sum_over_time` drops the names). If Prometheus has no series at all for the dataset, the value is `null`.

### Unknown values are null
A metric that could not be fetched (no datasource, query failed, deadline reached) is returned as `null`, not 0. The consoles show `—`.

### Deadline
Each computation has one `AbortController`, aborted after `dataset_list_deadline_ms`. The signal is passed to every Druid and Prometheus call the request owns, so queries still running at the deadline are cancelled rather than left to load Druid. Work that finished is kept: functions return `{ results, complete }`, and a dataset whose health checks were cut off is left out (`health: null`) rather than reported UnHealthy.

Shared lookups (infra health, Druid datasource sizes, volume row counts) are not aborted by one request; they are bounded by a timeout instead. Processing health also has a backstop timeout slightly after the deadline (its threshold lookup reads Postgres and cannot be aborted). A result that arrives after its timeout is not used by that request, so a cached result never changes.

### Caching
- Results are cached per set of datasets for `dataset_list_cache_ttl_ms` (default 30 s, 0 turns it off, at most 10 sets) and concurrent identical requests share one computation. The cache key includes `datasource_ref`.
- Infra health and Druid datasource sizes are cached once for all sets (pages) for the same TTL. A failed size lookup is not cached.
- Caches are per pod.

### Per-page metrics
`include_metrics: false` returns the list without health or metrics; `POST /v2/datasets/list/metrics` returns them for up to `dataset_list_max_metrics_ids` dataset ids, so the consoles load metrics for the visible page only. The consoles send at most 20 ids per request, so `dataset_list_max_metrics_ids` has a minimum of 20 (a lower value falls back to the default).

## Consequences
- Health and metrics enrichment is bounded by the deadline plus at most a second, whatever the state of Druid, Prometheus or Kafka. The Postgres reads that list the datasets run before it and are bounded by the pool's acquire timeout (`postgres_pool_acquire_ms`, 30 s); the pool is small by default (`postgres_pool_max` 2) and also serves the infra Postgres check and the thresholds lookup, so under many concurrent page loads raise `postgres_pool_max`.
- After a deadline, some rows show `—` until the next computation (after the cache TTL).
- Volume of a dataset is now independent of `system-events` retention, but depends on the dataset's Druid datasource existing.
- Callers that do not send `include_metrics` get the same response shape as before, with `null` for unknown metrics.
