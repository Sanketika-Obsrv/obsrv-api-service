# 6. Master dataset size from Redis

## Status

Accepted

## Context

The dataset list returns `metrics.storage_size_bytes`, and the console shows it in the Size column when it has no Druid size for the dataset. `DatasetListMetrics.ts` set it only from Druid. Master datasets keep their data in the denorm Redis, not in Druid, so they always showed 0 B (Sanketika-Obsrv/issue-tracker#278, follow-up to #257).

Each master dataset has its own Redis database on the denorm Redis, assigned at create time and stored in `dataset_config.cache_config.redis_db` (older datasets: `dataset_config.redis_db`).

## Decision

- For Live master datasets with a `redis_db`, `storage_size_bytes` is the Redis size of that database. Other datasets keep the Druid size.
- Size = average `MEMORY USAGE` of up to 50 keys from one `SCAN` × `DBSIZE`. Summing `MEMORY USAGE` over every key would mean one call per key on every list request; a sample keeps it to at most 52 calls per master dataset.
- One connection per list request, with a 5 s connect timeout and no reconnect. Databases are read one after another because `SELECT` changes the database for the whole connection.
- Failures never fail the list: a dataset whose read fails is left out (the response falls back to its Druid size or 0), and an unreachable Redis gives no Redis sizes.
- No console change: the console already falls back to `metrics.storage_size_bytes` when Druid has no datasource for the dataset.

## Consequences

- The value is an estimate of Redis memory for the dataset's keys, not an exact byte count. It is accurate when keys are of similar size, which is the case for one master dataset's records.
- Each list request opens one extra connection to the denorm Redis when Live master datasets exist.
