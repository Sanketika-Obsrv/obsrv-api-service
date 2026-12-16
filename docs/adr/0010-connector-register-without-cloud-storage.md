# 10. Register a connector without cloud storage

## Status

Accepted

## Context

**Add Connector** in the console sends the connector package to `/v2/connector/register`. dataset-api uploads it to cloud storage through a signed URL and passes a signed read URL to command-api, which downloads, unpacks and registers it. The Docker Compose install (sizes XS and S, Sanketika-Obsrv/issue-tracker#285) has no object storage, so the upload fails and connectors cannot be registered from the console (Sanketika-Obsrv/issue-tracker#288).

command-api downloads from whatever URL it is given; only dataset-api depends on cloud storage here.

## Decision

- New setting `connector_package_store`, default `cloud` (no change for existing installs).
- With `local`, dataset-api writes the uploaded package to `connector_package_dir` under a unique name and gives command-api `{dataset_api_internal_url}/v2/connector/package/{name}`.
- `GET /v2/connector/package/:file` serves that file. It answers only when the store is `local`, only for a plain file name in that folder, and has no RBAC check, because command-api calls it without a user token.

## Consequences

- Connectors can be registered from the console on installs without object storage.
- In `local` mode anyone who can reach dataset-api can download uploaded connector packages by name. The names include a random prefix, and packages are the published connector releases, not secrets.
- Packages stay in `connector_package_dir`; in Docker this is the container's disk unless a volume is mounted.
