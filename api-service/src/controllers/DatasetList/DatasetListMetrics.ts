import _ from "lodash";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import { executeNativeQuery, executeSqlQuery, getDatasourceListWithSizeFromDruid } from "../../connections/druidConnection";
import { DatasetProcessingHealth, getInfraHealth, getProcessingHealthForDatasets } from "../../services/DatasetHealthService";
import { DatasetStatus, DatasetType, HealthStatus } from "../../types/DatasetModels";
import { config } from "../../configs/Config";
import logger from "../../logger";

dayjs.extend(utc);

/**
 * Build a batch timeseries query that counts events for ALL dataset IDs in one Druid round-trip.
 * Returns rows grouped by ctx_dataset.
 */
const batchTotalEventsQuery = (intervals: string, datasetIds: string[]) => ({
    queryType: "groupBy",
    dataSource: { type: "table", name: "system-events" },
    intervals: { type: "intervals", intervals: [intervals] },
    granularity: { type: "all", timeZone: "UTC" },
    filter: {
        type: "in",
        dimension: "ctx_dataset",
        values: datasetIds
    },
    dimensions: [{ type: "default", dimension: "ctx_dataset", outputName: "ctx_dataset" }],
    aggregations: [
        { type: "longSum", name: "total_events_count", fieldName: "count" }
    ]
});

/**
 * Build a batch groupBy query for failed events (validator failed) for ALL datasets.
 */
const batchFailedEventsQuery = (intervals: string, datasetIds: string[]) => ({
    queryType: "groupBy",
    dataSource: { type: "table", name: "system-events" },
    intervals: { type: "intervals", intervals: [intervals] },
    granularity: { type: "all", timeZone: "UTC" },
    filter: {
        type: "and",
        fields: [
            {
                type: "in",
                dimension: "ctx_dataset",
                values: datasetIds
            },
            {
                type: "equals",
                column: "ctx_pdata_pid",
                matchValueType: "STRING",
                matchValue: "validator"
            },
            {
                type: "equals",
                column: "error_pdata_status",
                matchValueType: "STRING",
                matchValue: "failed"
            }
        ]
    },
    dimensions: [{ type: "default", dimension: "ctx_dataset", outputName: "ctx_dataset" }],
    aggregations: [
        { type: "longSum", name: "failed_events_count", fieldName: "count" }
    ]
});

const listConfig = config.dataset_list_config;

type HealthSummary = { health: string | null; unhealthy_components: string[] };
type CountsById = Record<string, number>;

type MetricsSnapshot = {
    totalEvents: CountsById; // keyed by datasource_ref, only datasources whose count finished
    eventsToday: CountsById | null;
    eventsYesterday: CountsById | null;
    failedToday: CountsById | null;
    druidSizes: CountsById | null;
    health: Record<string, HealthSummary>;
};

/**
 * Execute a batch Druid query and return a map of dataset_id -> count.
 * Returns null on failure so callers can show the metric as unavailable.
 */
const executeBatchQuery = async (query: object, countField: string, signal: AbortSignal): Promise<CountsById | null> => {
    try {
        const result = await executeNativeQuery(query, listConfig.deadline_ms, signal);
        const rows: any[] = _.get(result, "data", []);
        return _.reduce(rows, (acc, row) => {
            const datasetId: string = _.get(row, "event.ctx_dataset") || _.get(row, "ctx_dataset");
            const count: number = _.get(row, `event.${countField}`) ?? _.get(row, countField) ?? 0;
            if (datasetId) acc[datasetId] = count;
            return acc;
        }, {} as CountsById);
    } catch (err) {
        logger.warn({ message: "Batch Druid query failed, metric will be unavailable", aborted: signal.aborted, err });
        return null;
    }
};

/**
 * Fetch Druid datasource sizes keyed by datasource_ref (exact Druid name).
 * Returns a map of datasource_ref -> size_in_bytes, or null if the coordinator call failed.
 */
const getDruidDatasourceSizes = async (): Promise<CountsById | null> => {
    try {
        const result = await getDatasourceListWithSizeFromDruid(listConfig.deadline_ms);
        const datasources: any[] = _.get(result, "data", []);
        return _.reduce(datasources, (acc, ds: any) => {
            if (ds && ds.name) {
                const size = _.get(ds, "properties.segments.replicatedSize", 0);
                acc[ds.name] = (acc[ds.name] || 0) + size;
            }
            return acc;
        }, {} as CountsById);
    } catch (err) {
        logger.warn({ message: "Failed to fetch Druid datasource sizes", err });
        return null;
    }
};

const ABORT_GRACE_MS = 1000;

// Row counts come from segment metadata (sys.segments), so one query covers every datasource without scanning data.
const datasourceRowCountsQuery = (datasourceRefs: string[]) => ({
    query: `SELECT "datasource", SUM("num_rows") AS "event_count" FROM sys.segments
        WHERE (("is_published" = 1 AND "is_overshadowed" = 0) OR "is_realtime" = 1) AND "datasource" IN (${_.map(datasourceRefs, () => "?").join(", ")})
        GROUP BY "datasource"`,
    parameters: _.map(datasourceRefs, (value) => ({ type: "VARCHAR", value }))
});

const getDatasourceEventCounts = async (datasourceRefs: string[], signal: AbortSignal): Promise<{ results: CountsById; complete: boolean }> => {
    if (_.isEmpty(datasourceRefs)) return { results: {}, complete: true };
    try {
        const response = await executeSqlQuery(datasourceRowCountsQuery(datasourceRefs), listConfig.deadline_ms, signal);
        const counts = _.mapValues(_.keyBy(_.get(response, "data", []), "datasource"), (row: any) => _.toNumber(row.event_count) || 0);
        // A datasource with no segments yet has no row in sys.segments; it has 0 events.
        return { results: _.fromPairs(_.map(datasourceRefs, (ref) => [ref, counts[ref] ?? 0])), complete: true };
    } catch (err) {
        logger.warn({ message: "Failed to count datasource rows from sys.segments, volume will be unavailable", aborted: signal.aborted, err });
        return { results: {}, complete: false };
    }
};

const withDeadline = <T>(promise: Promise<T>, fallback: T, label: string, timeoutMs: number = listConfig.deadline_ms): Promise<T> => {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<T>((resolve) => {
        timer = setTimeout(() => {
            logger.warn({ message: `Dataset list: ${label} exceeded ${timeoutMs}ms, returning without it` });
            resolve(fallback);
        }, timeoutMs);
    });
    const guarded = promise.catch((err) => {
        logger.warn({ message: `Dataset list: ${label} failed`, err });
        return fallback;
    });
    return Promise.race([guarded, deadline]).then((result) => {
        clearTimeout(timer);
        return result;
    });
};

type CacheEntry<T> = { expiresAt: number; value: Promise<T> };

const cachedFor = <K, T>(cache: Map<K, CacheEntry<T>>, key: K, load: () => Promise<T>, isUsable: (value: T) => boolean): Promise<T> => {
    const cached = cache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    const value = load();
    cache.set(key, { expiresAt: Date.now() + listConfig.cache_ttl_ms, value });
    const evict = () => { if (cache.get(key)?.value === value) cache.delete(key); };
    value.then((result) => { if (!isUsable(result)) evict(); }, evict);
    return value;
};

type InfraHealth = { components: any[]; status: string };
const infraHealthCache = new Map<boolean, CacheEntry<InfraHealth>>();
const druidSizesCache = new Map<string, CacheEntry<CountsById | null>>();

const getCachedInfraHealth = (includeRedis: boolean) => cachedFor(infraHealthCache, includeRedis, () => getInfraHealth(includeRedis), () => true);
const getCachedDruidSizes = () => cachedFor(druidSizesCache, "all", getDruidDatasourceSizes, (sizes) => sizes !== null);

const unhealthyTypes = (components: any[]): string[] =>
    _.map(_.filter(components, (component: any) => component.status === HealthStatus.UnHealthy), "type");

const buildHealthSummaries = (
    datasets: Record<string, any>[],
    infra: InfraHealth | null,
    processing: Record<string, DatasetProcessingHealth>
): Record<string, HealthSummary> => {
    return _.fromPairs(_.map(datasets, (dataset) => {
        const datasetId = dataset.dataset_id;
        const processingHealth = processing[datasetId];
        if (!infra) {
            return [datasetId, { health: null, unhealthy_components: [] }];
        }
        const isMasterDataset = dataset.type === DatasetType.master;
        const infraComponents = isMasterDataset ? infra.components : _.reject(infra.components, { type: "redis" });
        if (!processingHealth) {
            // Processing unknown: an infra outage still makes the dataset UnHealthy, otherwise its health is unknown.
            const unhealthyInfra = unhealthyTypes(infraComponents);
            return [datasetId, unhealthyInfra.length ? { health: HealthStatus.UnHealthy, unhealthy_components: unhealthyInfra } : { health: null, unhealthy_components: [] }];
        }
        const flink = _.find(infra.components, { type: "flink" });
        const components = [...infraComponents, { type: "pipeline", status: _.get(flink, "status", HealthStatus.UnHealthy) }, ...processingHealth.components];
        const unhealthy = unhealthyTypes(components);
        return [datasetId, { health: unhealthy.length ? HealthStatus.UnHealthy : HealthStatus.Healthy, unhealthy_components: unhealthy }];
    }));
};

const computeSnapshot = async (datasets: Record<string, any>[]): Promise<MetricsSnapshot> => {
    const startedAt = Date.now();
    const uniqueDatasets = _.uniqBy(datasets, "dataset_id");
    const datasetIds = _.map(uniqueDatasets, "dataset_id");
    const liveDatasets = _.filter(uniqueDatasets, (dataset) => dataset.status === DatasetStatus.Live);
    const now = dayjs.utc().startOf("day");
    const startOfToday = now.toISOString();
    const startOfYesterday = now.subtract(1, "day").toISOString();
    const endOfToday = now.add(1, "day").toISOString();
    const datasourceRefs = _.uniq(_.compact(_.map(datasets, "datasource_ref")));
    const hasMasterDataset = _.some(liveDatasets, (dataset) => dataset.type === DatasetType.master);

    const controller = new AbortController();
    const signal = controller.signal;
    const timer = setTimeout(() => controller.abort(), listConfig.deadline_ms);
    // Backstop for work that ignores the abort (e.g. the Postgres thresholds lookup in processing health).
    const backstopMs = listConfig.deadline_ms + Math.min(ABORT_GRACE_MS, listConfig.deadline_ms);
    try {
        const [volume, eventsToday, eventsYesterday, failedToday, druidSizes, infra, processing] = await Promise.all([
            withDeadline(getDatasourceEventCounts(datasourceRefs, signal), { results: {}, complete: false }, "volume", backstopMs),
            executeBatchQuery(batchTotalEventsQuery(`${startOfToday}/${endOfToday}`, datasetIds), "total_events_count", signal),
            executeBatchQuery(batchTotalEventsQuery(`${startOfYesterday}/${startOfToday}`, datasetIds), "total_events_count", signal),
            executeBatchQuery(batchFailedEventsQuery(`${startOfToday}/${endOfToday}`, datasetIds), "failed_events_count", signal),
            withDeadline(getCachedDruidSizes(), null, "datasource sizes"),
            liveDatasets.length ? withDeadline(getCachedInfraHealth(hasMasterDataset), null, "infra health") : Promise.resolve(null),
            liveDatasets.length
                ? withDeadline(
                    getProcessingHealthForDatasets(liveDatasets, { concurrency: listConfig.prometheus_concurrency, statsTimeout: Math.floor(listConfig.deadline_ms / 2), signal }),
                    { results: {}, complete: false },
                    "processing health",
                    backstopMs
                )
                : Promise.resolve({ results: {}, complete: true })
        ]);
        logger.info({
            message: "Dataset list metrics computed", datasets: datasetIds.length, live_datasets: liveDatasets.length, duration_ms: Date.now() - startedAt,
            deadline_reached: signal.aborted, volume_complete: volume.complete, health_complete: processing.complete, infra_health: !!infra
        });
        return { totalEvents: volume.results, eventsToday, eventsYesterday, failedToday, druidSizes, health: buildHealthSummaries(liveDatasets, infra, processing.results) };
    } finally {
        clearTimeout(timer);
    }
};

const MAX_CACHED_SNAPSHOTS = 10;
const cachedSnapshots = new Map<string, { expiresAt: number; snapshot: MetricsSnapshot }>();
const inflightSnapshots = new Map<string, Promise<MetricsSnapshot>>();

const cacheSnapshot = (key: string, snapshot: MetricsSnapshot) => {
    const now = Date.now();
    cachedSnapshots.forEach((entry, cachedKey) => {
        if (entry.expiresAt <= now) cachedSnapshots.delete(cachedKey);
    });
    cachedSnapshots.delete(key);
    cachedSnapshots.set(key, { expiresAt: now + listConfig.cache_ttl_ms, snapshot });
    if (cachedSnapshots.size > MAX_CACHED_SNAPSHOTS) {
        const oldestKey = cachedSnapshots.keys().next().value;
        if (oldestKey !== undefined) cachedSnapshots.delete(oldestKey);
    }
};

const getSnapshot = (datasets: Record<string, any>[]): Promise<MetricsSnapshot> => {
    const key = _.sortBy(_.uniq(_.map(datasets, (dataset) => `${dataset.dataset_id}:${dataset.type}:${dataset.status}:${dataset.datasource_ref ?? ""}`))).join(",");
    const cached = cachedSnapshots.get(key);
    if (cached && cached.expiresAt > Date.now()) {
        return Promise.resolve(cached.snapshot);
    }
    const inflight = inflightSnapshots.get(key);
    if (inflight) return inflight;
    const pending = computeSnapshot(datasets).then(
        (snapshot) => {
            cacheSnapshot(key, snapshot);
            inflightSnapshots.delete(key);
            return snapshot;
        },
        (err) => {
            inflightSnapshots.delete(key);
            throw err;
        }
    );
    inflightSnapshots.set(key, pending);
    return pending;
};

export const resetDatasetListMetricsCache = () => {
    cachedSnapshots.clear();
    inflightSnapshots.clear();
    infraHealthCache.clear();
    druidSizesCache.clear();
};

const countFor = (counts: CountsById | null, id: string): number | null => (counts ? (counts[id] ?? 0) : null);

// Live datasets get health; Retired and Purged get metrics only. A metric that could not be fetched is null.
export const enrichDatasetsWithMetrics = async (datasets: Record<string, any>[]): Promise<Record<string, any>[]> => {
    if (datasets.length === 0) return [];

    const snapshot = await getSnapshot(datasets);

    return datasets.map((dataset) => {
        const id = dataset.dataset_id;
        const datasourceRef: string | undefined = dataset.datasource_ref;
        const healthInfo = (dataset.status === DatasetStatus.Live && snapshot.health[id]) || { health: null, unhealthy_components: [] };
        return {
            ...dataset,
            health: healthInfo.health,
            unhealthy_components: healthInfo.unhealthy_components,
            metrics: {
                total_events: datasourceRef && _.has(snapshot.totalEvents, datasourceRef) ? snapshot.totalEvents[datasourceRef] : null,
                events_today: countFor(snapshot.eventsToday, id),
                events_yesterday: countFor(snapshot.eventsYesterday, id),
                failed_today: countFor(snapshot.failedToday, id),
                storage_size_bytes: datasourceRef ? countFor(snapshot.druidSizes, datasourceRef) : null
            }
        };
    });
};
