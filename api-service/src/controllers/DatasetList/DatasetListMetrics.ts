import _ from "lodash";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import { executeNativeQuery, getDatasourceListWithSizeFromDruid } from "../../connections/druidConnection";
import { getInfraHealth, getProcessingHealthForDatasets, mapWithConcurrency } from "../../services/DatasetHealthService";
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

type MetricsSnapshot = {
    totalEvents: Record<string, number>; // keyed by datasource_ref
    eventsToday: Record<string, number>;
    eventsYesterday: Record<string, number>;
    failedToday: Record<string, number>;
    druidSizes: Record<string, number>;
    health: Record<string, HealthSummary>;
};

/**
 * Execute a batch Druid query and return a map of dataset_id -> count.
 * Returns {} on failure so callers can gracefully fall back to 0.
 */
const executeBatchQuery = async (query: object, countField: string): Promise<Record<string, number>> => {
    try {
        const result = await executeNativeQuery(query, listConfig.deadline_ms);
        const rows: any[] = _.get(result, "data", []);
        return _.reduce(rows, (acc, row) => {
            const datasetId: string = _.get(row, "event.ctx_dataset") || _.get(row, "ctx_dataset");
            const count: number = _.get(row, `event.${countField}`) ?? _.get(row, countField) ?? 0;
            if (datasetId) acc[datasetId] = count;
            return acc;
        }, {} as Record<string, number>);
    } catch (err) {
        logger.warn({ message: "Batch Druid query failed, metrics will be 0", err });
        return {};
    }
};

/**
 * Fetch Druid datasource sizes keyed by datasource_ref (exact Druid name).
 * Returns a map of datasource_ref -> size_in_bytes.
 */
const getDruidDatasourceSizes = async (): Promise<Record<string, number>> => {
    try {
        const result = await getDatasourceListWithSizeFromDruid(listConfig.deadline_ms);
        const datasources: any[] = _.get(result, "data", []);
        return _.reduce(datasources, (acc, ds: any) => {
            if (ds && ds.name) {
                const size = _.get(ds, "properties.segments.replicatedSize", 0);
                acc[ds.name] = (acc[ds.name] || 0) + size;
            }
            return acc;
        }, {} as Record<string, number>);
    } catch (err) {
        logger.warn({ message: "Failed to fetch Druid datasource sizes", err });
        return {};
    }
};

const ALL_TIME_INTERVAL = "1000-01-01T00:00:00.000Z/3000-01-01T00:00:00.000Z";
const DATASOURCE_COUNT_CONCURRENCY = 5;

/**
 * All-time event count per Druid datasource, written into `counts` as each one finishes so a
 * deadline keeps the counts already done. Datasources are ingested without rollup, so the row count
 * is the number of events stored. Missing or failing datasources are left out (shown as 0).
 */
const getDatasourceEventCounts = async (datasourceRefs: string[], counts: Record<string, number>): Promise<Record<string, number>> => {
    await mapWithConcurrency(datasourceRefs, DATASOURCE_COUNT_CONCURRENCY, async (datasourceRef) => {
        try {
            const result = await executeNativeQuery({
                queryType: "timeseries",
                dataSource: datasourceRef,
                intervals: [ALL_TIME_INTERVAL],
                granularity: "all",
                aggregations: [{ type: "count", name: "event_count" }]
            }, listConfig.deadline_ms);
            counts[datasourceRef] = _.get(result, ["data", 0, "result", "event_count"], 0) || 0;
        } catch (err) {
            logger.warn({ message: `Failed to count events for datasource ${datasourceRef}`, err });
        }
    });
    return counts;
};

/**
 * Resolve with the fallback if the promise fails or does not settle within the list deadline,
 * so one slow dependency cannot hold the dataset list response.
 */
const withDeadline = <T>(promise: Promise<T>, fallback: T, label: string): Promise<T> => {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<T>((resolve) => {
        timer = setTimeout(() => {
            logger.warn({ message: `Dataset list: ${label} exceeded ${listConfig.deadline_ms}ms, returning without it` });
            resolve(fallback);
        }, listConfig.deadline_ms);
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

type InfraHealth = { components: any[]; status: string };
const infraHealthCache = new Map<boolean, { expiresAt: number; value: Promise<InfraHealth> }>();

/**
 * Infra health does not depend on the datasets, so one result is shared by every list and
 * page-metrics call (and in-flight checks are reused) for cache_ttl_ms.
 */
const getCachedInfraHealth = (includeRedis: boolean): Promise<InfraHealth> => {
    const cached = infraHealthCache.get(includeRedis);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    const value = getInfraHealth(includeRedis);
    infraHealthCache.set(includeRedis, { expiresAt: Date.now() + listConfig.cache_ttl_ms, value });
    value.catch(() => infraHealthCache.delete(includeRedis));
    return value;
};

const unhealthyTypes = (components: any[]): string[] =>
    _.map(_.filter(components, (component: any) => component.status === HealthStatus.UnHealthy), "type");

const buildHealthSummaries = (
    datasets: Record<string, any>[],
    infra: { components: any[]; status: string } | null,
    processing: Record<string, { components: any[]; status: string }> | null
): Record<string, HealthSummary> => {
    return _.fromPairs(_.map(datasets, (dataset) => {
        const datasetId = dataset.dataset_id;
        const processingHealth = processing ? processing[datasetId] : undefined;
        if (!infra || !processingHealth) {
            return [datasetId, { health: null, unhealthy_components: [] }];
        }
        const isMasterDataset = dataset.type === DatasetType.master;
        const infraComponents = isMasterDataset ? infra.components : _.reject(infra.components, { type: "redis" });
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
    const datasourceEventCounts: Record<string, number> = {};
    const hasMasterDataset = _.some(liveDatasets, (dataset) => dataset.type === DatasetType.master);
    const healthDeadlineAt = startedAt + listConfig.deadline_ms;
    const statsQueryTimeout = Math.floor(listConfig.deadline_ms / 2);
    const completedProcessing: Record<string, { components: any[]; status: string }> = {};

    const [totalEvents, eventsToday, eventsYesterday, failedToday, druidSizes, infra, processing] = await Promise.all([
        withDeadline(getDatasourceEventCounts(datasourceRefs, datasourceEventCounts), datasourceEventCounts, "total events"),
        withDeadline(executeBatchQuery(batchTotalEventsQuery(`${startOfToday}/${endOfToday}`, datasetIds), "total_events_count"), {}, "events today"),
        withDeadline(executeBatchQuery(batchTotalEventsQuery(`${startOfYesterday}/${startOfToday}`, datasetIds), "total_events_count"), {}, "events yesterday"),
        withDeadline(executeBatchQuery(batchFailedEventsQuery(`${startOfToday}/${endOfToday}`, datasetIds), "failed_events_count"), {}, "failed today"),
        withDeadline(getDruidDatasourceSizes(), {}, "datasource sizes"),
        liveDatasets.length ? withDeadline(getCachedInfraHealth(hasMasterDataset), null, "infra health") : Promise.resolve(null),
        liveDatasets.length
            ? withDeadline(getProcessingHealthForDatasets(liveDatasets, listConfig.prometheus_concurrency, statsQueryTimeout, healthDeadlineAt, completedProcessing), null, "processing health")
            : Promise.resolve(null)
    ]);

    const processingHealth = processing ?? (_.isEmpty(completedProcessing) ? null : completedProcessing);
    logger.info({ message: "Dataset list metrics computed", datasets: datasetIds.length, live_datasets: liveDatasets.length, health_checked: _.size(processingHealth), duration_ms: Date.now() - startedAt, infra_health: !!infra });
    return { totalEvents, eventsToday, eventsYesterday, failedToday, druidSizes, health: buildHealthSummaries(liveDatasets, infra, processingHealth) };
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

/**
 * Concurrent and repeated list calls for the same set of datasets share one computation:
 * an in-flight request is reused, and a finished one is cached for cache_ttl_ms.
 */
const getSnapshot = (datasets: Record<string, any>[]): Promise<MetricsSnapshot> => {
    const key = _.sortBy(_.uniq(_.map(datasets, (dataset) => `${dataset.dataset_id}:${dataset.type}:${dataset.status}`))).join(",");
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
};

/**
 * Enrich datasets with metrics. Only Live datasets are health-checked; Retired and Purged
 * datasets get metrics (the consoles show their volume and size) but null health.
 */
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
                total_events: datasourceRef ? (snapshot.totalEvents[datasourceRef] ?? 0) : 0,
                events_today: snapshot.eventsToday[id] ?? 0,
                events_yesterday: snapshot.eventsYesterday[id] ?? 0,
                failed_today: snapshot.failedToday[id] ?? 0,
                storage_size_bytes: datasourceRef ? (snapshot.druidSizes[datasourceRef] ?? 0) : 0
            }
        };
    });
};
