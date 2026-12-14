import chai, { expect } from "chai";
import spies from "chai-spies";
import nock from "nock";
import { describe, it } from "mocha";
import _ from "lodash";
import * as druidConnection from "../../../connections/druidConnection";
import * as healthService from "../../../services/DatasetHealthService";
import * as databaseConnection from "../../../connections/databaseConnection";
import * as kafkaConnection from "../../../connections/kafkaConnection";
import * as redis from "redis";
import { enrichDatasetsWithMetrics, resetDatasetListMetricsCache } from "../../../controllers/DatasetList/DatasetListMetrics";
import { config } from "../../../configs/Config";
import { intFromEnv } from "../../../configs/intFromEnv";
import { TestInputsForDatasetList } from "./Fixtures";

chai.use(spies);

const liveEvent = { dataset_id: "orders", type: "event", status: "Live", datasource_ref: "orders.1_day" };
const liveEventSecondPrimary = { dataset_id: "orders", type: "event", status: "Live", datasource_ref: "orders_druid" };
const liveMaster = { dataset_id: "users", type: "master", status: "Live", datasource_ref: "users_druid" };
const retired = { dataset_id: "old-orders", type: "event", status: "Retired", datasource_ref: "old_orders" };
const purged = { dataset_id: "older-orders", type: "event", status: "Purged", datasource_ref: "older_orders" };

const healthyProcessing = (datasets: any[]) =>
    Promise.resolve({ results: _.fromPairs(_.map(datasets, (dataset) => [dataset.dataset_id, { status: "Healthy", components: [{ type: "eventsProcessedCount", status: "Healthy" }] }])), complete: true });


describe("DATASET LIST METRICS", () => {
    const originalConfig = { ...config.dataset_list_config };
    let druidPayloads: any[];
    let sqlPayloads: any[];
    let failedCountCalls: any[][];

    beforeEach(() => {
        resetDatasetListMetricsCache();
        druidPayloads = [];
        sqlPayloads = [];
        chai.spy.on(druidConnection, "executeNativeQuery", (payload: any) => {
            druidPayloads.push(payload);
            return Promise.resolve({ data: [] });
        });
        chai.spy.on(druidConnection, "executeSqlQuery", (payload: any) => {
            sqlPayloads.push(payload);
            return Promise.resolve({ data: [{ datasource: "orders.1_day", event_count: 1234 }] });
        });
        chai.spy.on(druidConnection, "getDatasourceListWithSizeFromDruid", () =>
            Promise.resolve({ data: [{ name: "orders.1_day", properties: { segments: { replicatedSize: 100 } } }, { name: "orders_druid", properties: { segments: { replicatedSize: 7 } } }] }));
        failedCountCalls = [];
        chai.spy.on(healthService, "getFailedEventsCount", (...args: any[]) => {
            failedCountCalls.push(args);
            return Promise.resolve(2);
        });
    });

    afterEach(() => {
        chai.spy.restore();
        Object.assign(config.dataset_list_config, originalConfig);
        nock.cleanAll();
    });

    it("runs the infra health check once per request regardless of dataset count", async () => {
        const infra = chai.spy.on(healthService, "getInfraHealth", () => Promise.resolve(TestInputsForDatasetList.HEALTHY_INFRA));
        const processing = chai.spy.on(healthService, "getProcessingHealthForDatasets", healthyProcessing);
        const datasets = _.times(50, (index) => ({ dataset_id: `ds-${index}`, type: "event", status: "Live", datasource_ref: `ds_${index}` }));

        const result = await enrichDatasetsWithMetrics(datasets);

        expect(infra).to.have.been.called.once;
        expect(processing).to.have.been.called.once;
        expect(_.every(result, { health: "Healthy" })).to.be.true;
    });

    it("health-checks only Live datasets but still returns metrics for Retired and Purged ones", async () => {
        chai.spy.on(healthService, "getInfraHealth", () => Promise.resolve(TestInputsForDatasetList.HEALTHY_INFRA));
        const processing = chai.spy.on(healthService, "getProcessingHealthForDatasets", healthyProcessing);
        const retiredWithSize = { ...retired, datasource_ref: "orders.1_day" };

        const result = await enrichDatasetsWithMetrics([liveEvent, retiredWithSize, purged]);

        const checkedIds = _.map((processing as any).__spy.calls[0][0], "dataset_id");
        expect(checkedIds).to.deep.equal(["orders"]);
        const retiredRow = _.find(result, { dataset_id: "old-orders" });
        expect(retiredRow).to.deep.include({ health: null, unhealthy_components: [] });
        expect(retiredRow?.metrics).to.include({ storage_size_bytes: 100, total_events: 1234 });
        expect(_.find(result, { dataset_id: "older-orders" })?.metrics).to.be.an("object");
        const systemEventQueries = _.filter(druidPayloads, (payload) => _.get(payload, "dataSource.name") === "system-events");
        expect(_.every(systemEventQueries, (payload) => _.includes(payload.filter.values || payload.filter.fields[0].values, "old-orders"))).to.be.true;
    });

    it("skips health checks but returns metrics when there are no Live datasets", async () => {
        const infra = chai.spy.on(healthService, "getInfraHealth", () => Promise.resolve(TestInputsForDatasetList.HEALTHY_INFRA));
        const processing = chai.spy.on(healthService, "getProcessingHealthForDatasets", healthyProcessing);

        const result = await enrichDatasetsWithMetrics([retired, purged]);

        expect(infra).to.not.have.been.called();
        expect(processing).to.not.have.been.called();
        expect(_.filter(druidPayloads, (payload) => _.get(payload, "dataSource.name") === "system-events")).to.have.length(2);
        expect(failedCountCalls).to.have.length(0);
        expect(sqlPayloads).to.have.length(1);
        expect(_.every(result, (row) => row.health === null && _.isObject(row.metrics))).to.be.true;
    });

    it("counts every dataset's all-time volume from segment metadata in one query, not from system-events", async () => {
        chai.spy.on(healthService, "getInfraHealth", () => Promise.resolve(TestInputsForDatasetList.HEALTHY_INFRA));
        chai.spy.on(healthService, "getProcessingHealthForDatasets", healthyProcessing);

        const result = await enrichDatasetsWithMetrics([liveEvent, liveMaster, retired]);

        expect(_.find(result, { dataset_id: "orders" })?.metrics).to.include({ total_events: 1234 });
        expect(_.find(result, { dataset_id: "users" })?.metrics).to.include({ total_events: 0 });
        expect(sqlPayloads).to.have.length(1);
        expect(sqlPayloads[0].query).to.match(/FROM sys\.segments/);
        expect(sqlPayloads[0].query).to.match(/"is_overshadowed" = 0/);
        expect(sqlPayloads[0].query).to.match(/GROUP BY "datasource"/);
        expect(_.filter(druidPayloads, (payload) => _.isString(payload.dataSource))).to.have.length(0);
        const systemEventIntervals = _.map(_.filter(druidPayloads, (payload) => _.get(payload, "dataSource.name") === "system-events"), (payload) => payload.intervals.intervals[0]);
        expect(_.some(systemEventIntervals, (interval) => interval.startsWith("2000-01-01"))).to.be.false;
    });

    it("gives each row of a dataset listed twice the volume of its own datasource", async () => {
        chai.spy.on(healthService, "getInfraHealth", () => Promise.resolve(TestInputsForDatasetList.HEALTHY_INFRA));
        chai.spy.on(healthService, "getProcessingHealthForDatasets", healthyProcessing);

        const result = await enrichDatasetsWithMetrics([liveEvent, liveEventSecondPrimary]);

        expect(_.map(result, "metrics.total_events")).to.deep.equal([1234, 0]);
    });

    it("returns null volume and size for a dataset without a Druid datasource", async () => {
        chai.spy.on(healthService, "getInfraHealth", () => Promise.resolve(TestInputsForDatasetList.HEALTHY_INFRA));
        chai.spy.on(healthService, "getProcessingHealthForDatasets", healthyProcessing);
        const lakehouseOnly = { dataset_id: "lake", type: "event", status: "Live" };

        const result = await enrichDatasetsWithMetrics([lakehouseOnly]);

        expect(result[0].metrics).to.include({ total_events: null, storage_size_bytes: null });
    });

    it("returns null volume when the row count query fails, without failing the other metrics", async () => {
        chai.spy.restore(druidConnection, "executeNativeQuery");
        chai.spy.restore(druidConnection, "executeSqlQuery");
        chai.spy.on(druidConnection, "executeNativeQuery", () => Promise.resolve({ data: [{ event: { ctx_dataset: "orders", total_events_count: 9 } }] }));
        chai.spy.on(druidConnection, "executeSqlQuery", () => Promise.reject(new Error("Unauthorized")));
        chai.spy.on(healthService, "getInfraHealth", () => Promise.resolve(TestInputsForDatasetList.HEALTHY_INFRA));
        chai.spy.on(healthService, "getProcessingHealthForDatasets", healthyProcessing);

        const result = await enrichDatasetsWithMetrics([liveEvent]);

        expect(result[0].metrics).to.include({ total_events: null, events_today: 9, storage_size_bytes: 100 });
    });

    it("returns null volume when the row count query hangs past the deadline", async () => {
        config.dataset_list_config.deadline_ms = 50;
        chai.spy.restore(druidConnection, "executeSqlQuery");
        chai.spy.on(druidConnection, "executeSqlQuery", () => new Promise(() => undefined));
        chai.spy.on(healthService, "getInfraHealth", () => Promise.resolve(TestInputsForDatasetList.HEALTHY_INFRA));
        chai.spy.on(healthService, "getProcessingHealthForDatasets", healthyProcessing);

        const startedAt = Date.now();
        const result = await enrichDatasetsWithMetrics([liveEvent]);

        expect(Date.now() - startedAt).to.be.lessThan(1000);
        expect(result[0].metrics).to.include({ total_events: null, storage_size_bytes: 100 });
    });

    it("shares one row count query across pages, but retries it after a failure", async () => {
        chai.spy.restore(druidConnection, "executeSqlQuery");
        let fail = true;
        const rowCounts = chai.spy.on(druidConnection, "executeSqlQuery", () =>
            fail ? Promise.reject(new Error("broker down")) : Promise.resolve({ data: [{ datasource: "orders.1_day", event_count: 1234 }] }));
        chai.spy.on(healthService, "getInfraHealth", () => Promise.resolve(TestInputsForDatasetList.HEALTHY_INFRA));
        chai.spy.on(healthService, "getProcessingHealthForDatasets", healthyProcessing);
        const page = (index: number) => [{ dataset_id: `ds-${index}`, type: "event", status: "Live", datasource_ref: "orders.1_day" }];

        const failed = await enrichDatasetsWithMetrics(page(1));
        fail = false;
        const second = await enrichDatasetsWithMetrics(page(2));
        const third = await enrichDatasetsWithMetrics(page(3));

        expect(failed[0].metrics).to.include({ total_events: null });
        expect(second[0].metrics).to.include({ total_events: 1234 });
        expect(third[0].metrics).to.include({ total_events: 1234 });
        expect(rowCounts).to.have.been.called.twice;
    });

    it("does not change a cached result when the volume query resolves after the deadline", async () => {
        config.dataset_list_config.deadline_ms = 30;
        let resolveLate: (value: unknown) => void = () => undefined;
        chai.spy.restore(druidConnection, "executeSqlQuery");
        chai.spy.on(druidConnection, "executeSqlQuery", () => new Promise((resolve) => { resolveLate = resolve; }));
        chai.spy.on(healthService, "getInfraHealth", () => Promise.resolve(TestInputsForDatasetList.HEALTHY_INFRA));
        chai.spy.on(healthService, "getProcessingHealthForDatasets", healthyProcessing);

        const result = await enrichDatasetsWithMetrics([liveEvent]);
        expect(result[0].metrics).to.include({ total_events: null });
        resolveLate({ data: [{ datasource: "orders.1_day", event_count: 99 }] });
        await new Promise((resolve) => setTimeout(resolve, 10));
        const cached = await enrichDatasetsWithMetrics([liveEvent]);

        expect(cached[0].metrics).to.include({ total_events: null });
    });

    it("counts today's and yesterday's events as router-delivered events over Asia/Kolkata days, like the consoles", async () => {
        chai.spy.on(healthService, "getInfraHealth", () => Promise.resolve(TestInputsForDatasetList.HEALTHY_INFRA));
        chai.spy.on(healthService, "getProcessingHealthForDatasets", healthyProcessing);

        await enrichDatasetsWithMetrics([liveEvent]);

        const dayQueries = _.filter(druidPayloads, (payload) => _.get(payload, "dataSource.name") === "system-events");
        expect(dayQueries).to.have.length(2);
        _.forEach(dayQueries, (query) => {
            expect(query.granularity).to.deep.equal({ type: "all", timeZone: "Asia/Kolkata" });
            expect(query.filter.fields).to.deep.include.members([
                { type: "selector", dimension: "ctx_module", value: "processing" },
                { type: "selector", dimension: "ctx_pdata_pid", value: "router" },
                { type: "selector", dimension: "error_code", value: null }
            ]);
            const [start, end] = query.intervals.intervals[0].split("/");
            expect(start).to.match(/T00:00:00\+05:30$/);
            expect(end).to.match(/T00:00:00\+05:30$/);
        });
    });

    it("reads failed events today from Prometheus for Live datasets only, and returns null when that fails", async () => {
        chai.spy.restore(healthService, "getFailedEventsCount");
        const calls: any[][] = [];
        chai.spy.on(healthService, "getFailedEventsCount", (...args: any[]) => {
            calls.push(args);
            return Promise.resolve(args[0] === "users" ? null : 7);
        });
        chai.spy.on(healthService, "getInfraHealth", () => Promise.resolve(TestInputsForDatasetList.HEALTHY_INFRA));
        chai.spy.on(healthService, "getProcessingHealthForDatasets", healthyProcessing);

        const result = await enrichDatasetsWithMetrics([liveEvent, liveMaster, retired]);

        expect(_.map(calls, (call) => [call[0], call[1]]).sort()).to.deep.equal([["orders", false], ["users", true]]);
        expect(_.find(result, { dataset_id: "orders" })?.metrics).to.include({ failed_today: 7 });
        expect(_.find(result, { dataset_id: "users" })?.metrics).to.include({ failed_today: null });
        expect(_.find(result, { dataset_id: "old-orders" })?.metrics).to.include({ failed_today: null });
        const endOfDay = calls[0][2];
        expect(new Date(endOfDay * 1000).toISOString()).to.match(/T18:29:59\.000Z$/);
    });

    it("shows redis health only for master datasets", async () => {
        chai.spy.on(healthService, "getInfraHealth", () => Promise.resolve({
            status: "UnHealthy",
            components: [{ type: "postgres", status: "Healthy" }, { type: "flink", status: "Healthy" }, { type: "redis", status: "UnHealthy" }]
        }));
        chai.spy.on(healthService, "getProcessingHealthForDatasets", healthyProcessing);

        const result = await enrichDatasetsWithMetrics([liveEvent, liveMaster]);

        expect(_.find(result, { dataset_id: "users" })).to.deep.include({ health: "UnHealthy", unhealthy_components: ["redis"] });
        expect(_.find(result, { dataset_id: "orders" })).to.deep.include({ health: "Healthy", unhealthy_components: [] });
    });

    it("gives every row of a dataset with two primary datasources the same health, and each its own size", async () => {
        chai.spy.on(healthService, "getInfraHealth", () => Promise.resolve(TestInputsForDatasetList.HEALTHY_INFRA));
        const processing = chai.spy.on(healthService, "getProcessingHealthForDatasets", healthyProcessing);

        const result = await enrichDatasetsWithMetrics([liveEvent, liveEventSecondPrimary]);

        expect((processing as any).__spy.calls[0][0]).to.have.length(1);
        expect(_.map(result, "health")).to.deep.equal(["Healthy", "Healthy"]);
        expect(_.map(result, "metrics.storage_size_bytes")).to.deep.equal([100, 7]);
    });

    it("returns the list without health when a dependency hangs past the deadline", async () => {
        config.dataset_list_config.deadline_ms = 50;
        chai.spy.on(healthService, "getInfraHealth", () => Promise.resolve(TestInputsForDatasetList.HEALTHY_INFRA));
        chai.spy.on(healthService, "getProcessingHealthForDatasets", () => new Promise(() => undefined));

        const startedAt = Date.now();
        const result = await enrichDatasetsWithMetrics([liveEvent]);

        expect(Date.now() - startedAt).to.be.lessThan(1000);
        expect(result[0]).to.include({ health: null });
        expect(result[0].metrics).to.include({ storage_size_bytes: 100 });
    });

    it("returns null, not 0, for metrics whose Druid queries fail", async () => {
        chai.spy.restore(druidConnection, "executeNativeQuery");
        chai.spy.on(druidConnection, "executeNativeQuery", () => Promise.reject(new Error("Request failed with status code 500")));
        chai.spy.on(healthService, "getInfraHealth", () => Promise.resolve(TestInputsForDatasetList.HEALTHY_INFRA));
        chai.spy.on(healthService, "getProcessingHealthForDatasets", healthyProcessing);

        const result = await enrichDatasetsWithMetrics([liveEvent]);

        expect(result[0].metrics).to.include({ events_today: null, events_yesterday: null, failed_today: 2, storage_size_bytes: 100 });
    });

    it("shares one computation between concurrent calls and caches it for repeat calls", async () => {
        let release: () => void = () => undefined;
        const infra = chai.spy.on(healthService, "getInfraHealth", () => new Promise((resolve) => {
            release = () => resolve(TestInputsForDatasetList.HEALTHY_INFRA);
        }));
        chai.spy.on(healthService, "getProcessingHealthForDatasets", healthyProcessing);

        const first = enrichDatasetsWithMetrics([liveEvent]);
        const second = enrichDatasetsWithMetrics([liveEvent]);
        await new Promise((resolve) => setImmediate(resolve));
        release();
        await Promise.all([first, second]);
        await enrichDatasetsWithMetrics([liveEvent]);

        expect(infra).to.have.been.called.once;
    });

    it("keeps separate cached results for different dataset sets", async () => {
        const infra = chai.spy.on(healthService, "getInfraHealth", () => Promise.resolve(TestInputsForDatasetList.HEALTHY_INFRA));
        chai.spy.on(healthService, "getProcessingHealthForDatasets", healthyProcessing);

        await enrichDatasetsWithMetrics([liveEvent]);
        await enrichDatasetsWithMetrics([liveMaster]);
        await enrichDatasetsWithMetrics([liveEvent]);
        await enrichDatasetsWithMetrics([liveMaster]);

        expect(infra).to.have.been.called.twice;
    });

    it("shares one infra health check across different dataset sets (pages)", async () => {
        const infra = chai.spy.on(healthService, "getInfraHealth", () => Promise.resolve(TestInputsForDatasetList.HEALTHY_INFRA));
        const processing = chai.spy.on(healthService, "getProcessingHealthForDatasets", healthyProcessing);
        const page1 = [liveEvent];
        const page2 = [{ dataset_id: "payments", type: "event", status: "Live", datasource_ref: "payments.1_day" }];

        await enrichDatasetsWithMetrics(page1);
        await enrichDatasetsWithMetrics(page2);

        expect(infra).to.have.been.called.once;
        expect(processing).to.have.been.called.twice;
    });

    it("shares one Druid datasource size lookup across pages, but retries it after a failure", async () => {
        chai.spy.restore(druidConnection, "getDatasourceListWithSizeFromDruid");
        let fail = true;
        const sizes = chai.spy.on(druidConnection, "getDatasourceListWithSizeFromDruid", () =>
            fail ? Promise.reject(new Error("coordinator down")) : Promise.resolve({ data: [{ name: "orders.1_day", properties: { segments: { replicatedSize: 100 } } }] }));
        chai.spy.on(healthService, "getInfraHealth", () => Promise.resolve(TestInputsForDatasetList.HEALTHY_INFRA));
        chai.spy.on(healthService, "getProcessingHealthForDatasets", healthyProcessing);
        const page = (index: number) => [{ dataset_id: `ds-${index}`, type: "event", status: "Live", datasource_ref: "orders.1_day" }];

        const failed = await enrichDatasetsWithMetrics(page(1));
        fail = false;
        const second = await enrichDatasetsWithMetrics(page(2));
        const third = await enrichDatasetsWithMetrics(page(3));

        expect(failed[0].metrics).to.include({ storage_size_bytes: null });
        expect(second[0].metrics).to.include({ storage_size_bytes: 100 });
        expect(third[0].metrics).to.include({ storage_size_bytes: 100 });
        expect(sizes).to.have.been.called.twice;
    });

    it("leaves health unknown when processing health is unavailable and infra is healthy", async () => {
        chai.spy.on(healthService, "getInfraHealth", () => Promise.resolve(TestInputsForDatasetList.HEALTHY_INFRA));
        chai.spy.on(healthService, "getProcessingHealthForDatasets", () => Promise.resolve({ results: {}, complete: false }));

        const result = await enrichDatasetsWithMetrics([liveEvent]);

        expect(result[0]).to.deep.include({ health: null, unhealthy_components: [] });
    });

    it("still reports an infra outage when processing health is unavailable", async () => {
        chai.spy.on(healthService, "getInfraHealth", () => Promise.resolve({ status: "UnHealthy", components: [{ type: "druid", status: "UnHealthy" }, { type: "flink", status: "Healthy" }, { type: "redis", status: "UnHealthy" }] }));
        chai.spy.on(healthService, "getProcessingHealthForDatasets", () => Promise.resolve({ results: {}, complete: false }));

        const result = await enrichDatasetsWithMetrics([liveEvent]);

        expect(result[0]).to.deep.include({ health: "UnHealthy", unhealthy_components: ["druid"] });
    });

    it("does not let a slow failed size lookup evict a newer cached one", async () => {
        config.dataset_list_config.cache_ttl_ms = 40;
        chai.spy.restore(druidConnection, "getDatasourceListWithSizeFromDruid");
        let call = 0;
        const sizes = chai.spy.on(druidConnection, "getDatasourceListWithSizeFromDruid", () => {
            call++;
            if (call === 1) return new Promise((_resolve, reject) => setTimeout(() => reject(new Error("slow failure")), 80));
            return Promise.resolve({ data: [{ name: "orders.1_day", properties: { segments: { replicatedSize: 100 } } }] });
        });
        chai.spy.on(healthService, "getInfraHealth", () => Promise.resolve(TestInputsForDatasetList.HEALTHY_INFRA));
        chai.spy.on(healthService, "getProcessingHealthForDatasets", healthyProcessing);
        const page = (index: number) => [{ dataset_id: `ds-${index}`, type: "event", status: "Live", datasource_ref: "orders.1_day" }];

        const first = enrichDatasetsWithMetrics(page(1));
        await new Promise((resolve) => setTimeout(resolve, 50));
        await enrichDatasetsWithMetrics(page(2));
        await first;
        const third = await enrichDatasetsWithMetrics(page(3));

        expect(third[0].metrics).to.include({ storage_size_bytes: 100 });
        expect(sizes).to.have.been.called.twice;
    });

    it("keeps health for datasets that finished when the deadline is hit", async () => {
        config.dataset_list_config.deadline_ms = 50;
        chai.spy.on(healthService, "getInfraHealth", () => Promise.resolve(TestInputsForDatasetList.HEALTHY_INFRA));
        chai.spy.on(healthService, "getProcessingHealthForDatasets", (_datasets: any[], options: any) => new Promise((resolve) => {
            options.signal.addEventListener("abort", () => resolve({ results: { orders: { status: "Healthy", components: [] } }, complete: false }));
        }));

        const result = await enrichDatasetsWithMetrics([liveEvent, liveMaster]);

        expect(_.find(result, { dataset_id: "orders" })).to.include({ health: "Healthy" });
        expect(_.find(result, { dataset_id: "users" })).to.include({ health: null });
    });

    it("gives the Druid processing stats query half of the deadline", async () => {
        chai.spy.on(healthService, "getInfraHealth", () => Promise.resolve(TestInputsForDatasetList.HEALTHY_INFRA));
        const processing = chai.spy.on(healthService, "getProcessingHealthForDatasets", healthyProcessing);

        await enrichDatasetsWithMetrics([liveEvent]);

        expect((processing as any).__spy.calls[0][1].statsTimeout).to.equal(Math.floor(config.dataset_list_config.deadline_ms / 2));
    });

    it("recomputes once the cache expires", async () => {
        config.dataset_list_config.cache_ttl_ms = 0;
        const infra = chai.spy.on(healthService, "getInfraHealth", () => Promise.resolve(TestInputsForDatasetList.HEALTHY_INFRA));
        chai.spy.on(healthService, "getProcessingHealthForDatasets", healthyProcessing);

        await enrichDatasetsWithMetrics([liveEvent]);
        await new Promise((resolve) => setTimeout(resolve, 5));
        await enrichDatasetsWithMetrics([liveEvent]);

        expect(infra).to.have.been.called.twice;
    });
});

describe("PROCESSING HEALTH FOR DATASETS", () => {
    afterEach(() => {
        chai.spy.restore();
        nock.cleanAll();
    });

    it("uses one Druid query for all datasets and reads each dataset's own pipeline job", async () => {
        const druid = chai.spy.on(druidConnection, "executeNativeQuery", () => Promise.resolve({
            data: [
                { event: { ctx_dataset: "orders", ctx_pdata_id: "DruidRouterJob", count: 200, processing_time: 400000 } },
                { event: { ctx_dataset: "users", ctx_pdata_id: "MasterDataProcessorJob", count: 10, processing_time: 5000 } }
            ]
        }));
        nock(config.query_api.prometheus.url).persist().get("/api/v1/query").query(true).reply(200, { data: { result: [] } });

        const result = await healthService.getProcessingHealthForDatasets([{ dataset_id: "orders", type: "event" }, { dataset_id: "users", type: "master" }], { concurrency: 2 });

        expect(druid).to.have.been.called.once;
        expect(result.complete).to.be.true;
        const results = result.results;
        expect(_.find(results.orders.components, { type: "eventsProcessedCount" })).to.include({ count: 200, status: "Healthy" });
        expect(_.find(results.orders.components, { type: "avgProcessingSpeedInSec" })).to.include({ count: 2 });
        expect(_.find(results.users.components, { type: "eventsProcessedCount" })).to.include({ count: 10 });
        expect(results.orders.status).to.equal("Healthy");
    });

    it("marks transform failures on the transform component, not the denorm one", async () => {
        chai.spy.on(druidConnection, "executeNativeQuery", () => Promise.resolve({
            data: [{ event: { ctx_dataset: "orders", ctx_pdata_id: "DruidRouterJob", count: 100, processing_time: 1000 } }]
        }));
        nock(config.query_api.prometheus.url).persist().get("/api/v1/query").query((query: any) => /TransformerJob/.test(query.query)).reply(200, { data: { result: [{ value: [0, "50"] }] } });
        nock(config.query_api.prometheus.url).persist().get("/api/v1/query").query(true).reply(200, { data: { result: [] } });

        const { results } = await healthService.getProcessingHealthForDatasets([{ dataset_id: "orders", type: "event" }], { concurrency: 1 });

        expect(_.find(results.orders.components, { type: "transformFailureCount" })).to.include({ status: "UnHealthy" });
        expect(_.find(results.orders.components, { type: "denormFailureCount" })).to.include({ status: "Healthy" });
    });

    it("starts no datasets once the signal is aborted", async () => {
        chai.spy.on(druidConnection, "executeNativeQuery", () => Promise.resolve({ data: [] }));
        const prometheus = nock(config.query_api.prometheus.url).get("/api/v1/query").query(true).reply(200, { data: { result: [] } });
        const controller = new AbortController();
        controller.abort();

        const result = await healthService.getProcessingHealthForDatasets([{ dataset_id: "orders", type: "event" }, { dataset_id: "users", type: "master" }], { concurrency: 1, signal: controller.signal });

        expect(result).to.deep.equal({ results: {}, complete: false });
        expect(prometheus.isDone()).to.be.false;
    });

    it("cancels a dataset's Prometheus calls on abort and leaves that dataset out instead of reporting it UnHealthy", async () => {
        chai.spy.on(druidConnection, "executeNativeQuery", () => Promise.resolve({ data: [] }));
        nock(config.query_api.prometheus.url).persist().get("/api/v1/query").query((query: any) => !/users/.test(query.query)).reply(200, { data: { result: [] } });
        nock(config.query_api.prometheus.url).persist().get("/api/v1/query").query((query: any) => /users/.test(query.query)).delay(5000).reply(200, { data: { result: [] } });
        const controller = new AbortController();
        setTimeout(() => controller.abort(), 100);

        const startedAt = Date.now();
        const result = await healthService.getProcessingHealthForDatasets([{ dataset_id: "orders", type: "event" }, { dataset_id: "users", type: "event" }], { concurrency: 1, signal: controller.signal });

        expect(Date.now() - startedAt).to.be.lessThan(1000);
        expect(_.keys(result.results)).to.deep.equal(["orders"]);
        expect(result.complete).to.be.false;
    });

    it("reports no processing health, rather than UnHealthy for every dataset, when the Druid stats query fails", async () => {
        chai.spy.on(druidConnection, "executeNativeQuery", () => Promise.reject(new Error("timeout of 10000ms exceeded")));
        const prometheus = nock(config.query_api.prometheus.url).get("/api/v1/query").query(true).reply(200, { data: { result: [] } });

        const result = await healthService.getProcessingHealthForDatasets([{ dataset_id: "orders", type: "event" }, { dataset_id: "users", type: "master" }], { concurrency: 1 });

        expect(result).to.deep.equal({ results: {}, complete: false });
        expect(prometheus.isDone()).to.be.false;
    });

    it("runs a dataset's four Prometheus queries in parallel", async () => {
        chai.spy.on(druidConnection, "executeNativeQuery", () => Promise.resolve({ data: [] }));
        nock(config.query_api.prometheus.url).persist().get("/api/v1/query").query(true).delay(150).reply(200, { data: { result: [] } });

        const startedAt = Date.now();
        const { results } = await healthService.getProcessingHealthForDatasets([{ dataset_id: "orders", type: "event" }], { concurrency: 1 });

        expect(Date.now() - startedAt).to.be.lessThan(450);
        expect(results.orders.components).to.have.length(6);
    });
});

describe("FAILED EVENTS COUNT", () => {
    afterEach(() => nock.cleanAll());

    it("sums every stage's failure counters over the day, without the router counter for master datasets", async () => {
        const queries: string[] = [];
        nock(config.query_api.prometheus.url).persist().get("/api/v1/query").query((query: any) => {
            queries.push(query.query);
            return query.time === "1765045799";
        }).reply(200, { data: { result: [{ metric: {}, value: [1765045799, "12"] }] } });

        const eventCount = await healthService.getFailedEventsCount("my-data.set", false, 1765045799);
        const masterCount = await healthService.getFailedEventsCount("my-master", true, 1765045799);

        expect(eventCount).to.equal(12);
        expect(masterCount).to.equal(12);
        // nock can't evaluate PromQL, so pin the shape that avoids Prometheus' duplicate-labelset error.
        const terms = (query: string) => query.slice("sum(".length, -1).split(" or ");
        expect(queries[0].startsWith("sum(label_replace(sum(sum_over_time(")).to.be.true;
        expect(queries[0]).to.not.contain("__name__");
        expect(terms(queries[0])).to.have.length(6);
        expect(terms(queries[0])).to.include('label_replace(sum(sum_over_time(flink_taskmanager_job_task_operator_PipelinePreprocessorJob_my_data_set_validator_failed_count[1d])), "counter", "PipelinePreprocessorJob_validator_failed_count", "", "")');
        expect(queries[0]).to.contain("DruidRouterJob_my_data_set_failed_event_count[1d]");
        expect(_.uniq(_.map(terms(queries[0]), (term) => term.match(/"counter", "([^"]+)"/)?.[1]))).to.have.length(6);
        expect(terms(queries[1])).to.have.length(5);
        expect(queries[1]).to.not.contain("DruidRouterJob");
    });

    it("returns null, not 0, when Prometheus has no series for the dataset or the query fails", async () => {
        nock(config.query_api.prometheus.url).get("/api/v1/query").query(true).reply(200, { data: { result: [] } });
        nock(config.query_api.prometheus.url).get("/api/v1/query").query(true).reply(500, {});

        expect(await healthService.getFailedEventsCount("orders", false, 1)).to.equal(null);
        expect(await healthService.getFailedEventsCount("orders", false, 1)).to.equal(null);
    });

    it("returns 0 when the counters exist and sum to zero", async () => {
        nock(config.query_api.prometheus.url).get("/api/v1/query").query(true).reply(200, { data: { result: [{ value: [1, "0"] }] } });

        expect(await healthService.getFailedEventsCount("orders", false, 1)).to.equal(0);
    });
});

describe("INFRA HEALTH", () => {
    const originalTimeout = config.health_check_timeout_ms;
    const flinkUrls = _.uniq([config.flink_job_configs.masterdata_processor_job_manager_url, config.flink_job_configs.pipeline_merged_job_manager_url]);
    const delayed = <T>(value: T, ms: number) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

    beforeEach(() => {
        config.health_check_timeout_ms = 300;
    });

    afterEach(() => {
        chai.spy.restore();
        nock.cleanAll();
        config.health_check_timeout_ms = originalTimeout;
    });

    const mockFlink = (delayMs: number) => _.forEach(flinkUrls, (url) =>
        nock(url).persist().get("/jobs").delay(delayMs).reply(200, { jobs: [{ status: "RUNNING" }] }));

    it("reports a hung Kafka check as unhealthy without dropping the other components", async () => {
        chai.spy.on(databaseConnection, "health", () => Promise.resolve([]));
        chai.spy.on(druidConnection.druidHttpService, "get", () => Promise.resolve({ data: true }));
        chai.spy.on(kafkaConnection, "isHealthy", () => new Promise(() => undefined));
        mockFlink(0);

        const startedAt = Date.now();
        const result = await healthService.getInfraHealth(false);

        expect(Date.now() - startedAt).to.be.lessThan(1000);
        expect(result.status).to.equal("UnHealthy");
        expect(_.find(result.components, { type: "kafka" })).to.include({ status: "UnHealthy" });
        expect(_.find(result.components, { type: "postgres" })).to.include({ status: "Healthy" });
        expect(_.find(result.components, { type: "druid" })).to.include({ status: "Healthy" });
        expect(_.find(result.components, { type: "flink" })).to.include({ status: "Healthy" });
    });

    it("runs the infra checks in parallel: every check starts before any finishes", async () => {
        let firstFinishedWithStarted = -1;
        const started: string[] = [];
        const tracked = <T>(name: string, value: T) => {
            started.push(name);
            return delayed(value, 50).then((result) => {
                if (firstFinishedWithStarted < 0) firstFinishedWithStarted = started.length;
                return result;
            });
        };
        chai.spy.on(databaseConnection, "health", () => tracked("postgres", []));
        chai.spy.on(druidConnection.druidHttpService, "get", () => tracked("druid", { data: true }));
        chai.spy.on(kafkaConnection, "isHealthy", () => tracked("kafka", true));
        mockFlink(0);

        await healthService.getInfraHealth(false);

        expect(firstFinishedWithStarted).to.equal(3);
    });

    it("reports a hung Redis check as unhealthy for master datasets", async () => {
        chai.spy.on(databaseConnection, "health", () => Promise.resolve([]));
        chai.spy.on(druidConnection.druidHttpService, "get", () => Promise.resolve({ data: true }));
        chai.spy.on(kafkaConnection, "isHealthy", () => Promise.resolve(true));
        mockFlink(0);
        const redisClient: any = { on: () => redisClient, connect: () => new Promise(() => undefined), isOpen: false };
        chai.spy.on(redis, "createClient", () => redisClient);

        const startedAt = Date.now();
        const result = await healthService.getInfraHealth(true);

        expect(Date.now() - startedAt).to.be.at.least(config.health_check_timeout_ms - 5).and.lessThan(2000);
        expect(_.find(result.components, { type: "redis" })).to.include({ status: "UnHealthy" });
        expect(_.find(result.components, { type: "kafka" })).to.include({ status: "Healthy" });
    });
});

describe("INT FROM ENV", () => {
    it("parses numbers and falls back to the default for missing or invalid values", () => {
        expect(intFromEnv("15000", 20000)).to.equal(15000);
        expect(intFromEnv(undefined, 20000)).to.equal(20000);
        expect(intFromEnv("", 20000)).to.equal(20000);
        expect(intFromEnv("abc", 20000)).to.equal(20000);
    });

    it("accepts 0 when the minimum is 0, so the cache TTL can be turned off", () => {
        expect(intFromEnv("0", 30000, 0)).to.equal(0);
        expect(intFromEnv("-1", 30000, 0)).to.equal(30000);
    });

    it("keeps dataset_list_max_metrics_ids at 20 or more, so the consoles' 20-id requests always fit", () => {
        const configPath = require.resolve("../../../configs/Config");
        const original = process.env.dataset_list_max_metrics_ids;
        const loadConfig = (value: string) => {
            process.env.dataset_list_max_metrics_ids = value;
            delete require.cache[configPath];
            return require(configPath).config.dataset_list_config.max_metrics_ids;
        };
        try {
            expect(loadConfig("10")).to.equal(50);
            expect(loadConfig("20")).to.equal(20);
        } finally {
            if (original === undefined) delete process.env.dataset_list_max_metrics_ids; else process.env.dataset_list_max_metrics_ids = original;
            delete require.cache[configPath];
        }
    });

    it("falls back to the default for values below the minimum", () => {
        expect(intFromEnv("0", 20000)).to.equal(20000);
        expect(intFromEnv("-5", 20000)).to.equal(20000);
        expect(intFromEnv("0", 1, 0)).to.equal(0);
        expect(intFromEnv("-1", 1, 0)).to.equal(1);
    });
});
