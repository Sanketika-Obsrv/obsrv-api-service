# 9. Alert rules treat "no data" as OK by default

## Status

Accepted

## Context

Every Grafana alert rule has a "no data" state: what Grafana does when the rule's query returns nothing. `transformRule` meant to read it from the rule's metadata, but it read the query list instead, so every rule got the fallback `NoData`. With `NoData`, Grafana raises a separate `DatasourceNoData` alert for the rule.

Many Obsrv rules return nothing in the healthy case. The per-dataset unparseable-data, Kafka lag and offset rules use metrics that only exist after the first event of that kind. A healthy dataset therefore raised a critical `DatasourceNoData` alert, repeated every 4 hours (Sanketika-Obsrv/issue-tracker#280).

## Decision

- `no_data_state` defaults to `OK` for all rules, and is read from `rule.metadata.no_data_state`.
- `exec_err_state` keeps its `Error` default and is read from `rule.metadata.exec_err_state`, so a failing query still alerts.
- A rule that needs "no data" to alert sets `no_data_state: NoData` in its metadata.

## Consequences

- No more `DatasourceNoData` alerts for rules whose metric doesn't exist yet.
- A stopped metrics exporter no longer shows up as `DatasourceNoData`. It is covered by a separate "metrics exporter is down" system rule (`count(up == 0)`), because the bundled Prometheus Alertmanager has no receiver configured.
- Rules already in Grafana keep their old state until they are re-published.
