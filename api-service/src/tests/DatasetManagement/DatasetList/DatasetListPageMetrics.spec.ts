import app from "../../../app";
import chai, { expect } from "chai";
import chaiHttp from "chai-http";
import spies from "chai-spies";
import httpStatus from "http-status";
import { describe, it } from "mocha";
import _ from "lodash";
import { Dataset } from "../../../models/Dataset";
import { DatasetDraft } from "../../../models/DatasetDraft";
import * as druidConnection from "../../../connections/druidConnection";
import * as healthService from "../../../services/DatasetHealthService";
import { resetDatasetListMetricsCache } from "../../../controllers/DatasetList/DatasetListMetrics";
import { userService } from "../../../services/UserService";
import { config } from "../../../configs/Config";
import { buildRbacToken, NO_ACCESS_ROLE } from "../../helpers/rbacTestHelper";
import { TestInputsForDatasetList } from "./Fixtures";

chai.use(spies);
chai.should();
chai.use(chaiHttp);

const msgid = "4a7f14c3-d61e-4d4f-be78-181834eeff6d";
const metricsRequest = (datasetIds: any) => ({
    id: "api.datasets.list.metrics",
    ver: "v2",
    ts: "2026-12-09T10:00:00+05:30",
    params: { msgid },
    request: { dataset_ids: datasetIds }
});
const liveRow = { dataset_id: "orders", type: "event", status: "Live", "datasources.datasource": "orders", "datasources.datasource_ref": "orders.1_day" };
const retiredRow = { dataset_id: "old-orders", type: "event", status: "Retired", "datasources.datasource": "old-orders", "datasources.datasource_ref": "old_orders" };

describe("DATASET LIST PAGE METRICS API", () => {
    let healthChecked: string[];

    beforeEach(() => {
        resetDatasetListMetricsCache();
        healthChecked = [];
        chai.spy.on(druidConnection, "executeNativeQuery", () => Promise.resolve({ data: [] }));
        chai.spy.on(druidConnection, "executeSqlQuery", () => Promise.resolve({ data: [] }));
        chai.spy.on(druidConnection, "getDatasourceListWithSizeFromDruid", () =>
            Promise.resolve({ data: [{ name: "orders.1_day", properties: { segments: { replicatedSize: 100 } } }, { name: "old_orders", properties: { segments: { replicatedSize: 7 } } }] }));
        chai.spy.on(healthService, "getInfraHealth", () => Promise.resolve(TestInputsForDatasetList.HEALTHY_INFRA));
        chai.spy.on(healthService, "getFailedEventsCount", () => Promise.resolve(0));
        chai.spy.on(healthService, "getProcessingHealthForDatasets", (datasets: any[]) => {
            healthChecked.push(..._.map(datasets, "dataset_id"));
            return Promise.resolve({ results: _.fromPairs(_.map(datasets, (dataset) => [dataset.dataset_id, { status: "Healthy", components: [] }])), complete: true });
        });
    });

    afterEach(() => {
        chai.spy.restore();
        config.is_RBAC_enabled = "false";
        config.dataset_list_config.max_metrics_ids = 50;
    });

    it("returns health and metrics for the requested datasets only", (done) => {
        const findAll = chai.spy.on(Dataset, "findAll", () => Promise.resolve([liveRow, retiredRow]));
        chai.request(app).post("/v2/datasets/list/metrics").send(metricsRequest(["orders", "old-orders", "orders"]))
            .end((err, res) => {
                res.should.have.status(httpStatus.OK);
                res.body.params.status.should.be.eq("SUCCESS");
                const where = (findAll as any).__spy.calls[0][0].where;
                expect(where.dataset_id).to.deep.equal(["orders", "old-orders"]);
                expect(where.status).to.deep.equal(["Live", "Retired", "Purged"]);
                const rows = _.keyBy(res.body.result.data, "dataset_id");
                expect(res.body.result.count).to.equal(2);
                expect(rows.orders).to.deep.include({ health: "Healthy", unhealthy_components: [] });
                expect(rows.orders.metrics).to.include({ storage_size_bytes: 100 });
                expect(rows["old-orders"]).to.deep.include({ health: null });
                expect(rows["old-orders"].metrics).to.include({ storage_size_bytes: 7 });
                expect(_.keys(rows.orders).sort()).to.deep.equal(["dataset_id", "datasource_ref", "health", "metrics", "unhealthy_components"]);
                expect(healthChecked).to.deep.equal(["orders"]);
                done();
            });
    });

    it("skips ids that do not exist", (done) => {
        chai.spy.on(Dataset, "findAll", () => Promise.resolve([liveRow]));
        chai.request(app).post("/v2/datasets/list/metrics").send(metricsRequest(["orders", "missing"]))
            .end((err, res) => {
                res.should.have.status(httpStatus.OK);
                expect(_.map(res.body.result.data, "dataset_id")).to.deep.equal(["orders"]);
                done();
            });
    });

    it("rejects an empty id list", (done) => {
        chai.request(app).post("/v2/datasets/list/metrics").send(metricsRequest([]))
            .end((err, res) => {
                res.should.have.status(httpStatus.BAD_REQUEST);
                res.body.error.code.should.be.eq("DATASET_LIST_METRICS_INPUT_INVALID");
                done();
            });
    });

    it("rejects more ids than the configured maximum", (done) => {
        config.dataset_list_config.max_metrics_ids = 2;
        chai.request(app).post("/v2/datasets/list/metrics").send(metricsRequest(["a", "b", "c"]))
            .end((err, res) => {
                res.should.have.status(httpStatus.BAD_REQUEST);
                res.body.error.code.should.be.eq("DATASET_LIST_METRICS_INPUT_INVALID");
                done();
            });
    });

    it("returns 403 when RBAC is enabled and the user lacks a valid role", (done) => {
        config.is_RBAC_enabled = "true";
        chai.spy.on(userService, "getUser", () => Promise.resolve({ roles: [NO_ACCESS_ROLE] }));
        chai.request(app).post("/v2/datasets/list/metrics").set("Authorization", `Bearer ${buildRbacToken()}`).send(metricsRequest(["orders"]))
            .end((err, res) => {
                res.should.have.status(httpStatus.FORBIDDEN);
                done();
            });
    });
});

describe("DATASET LIST API: include_metrics", () => {
    afterEach(() => {
        chai.spy.restore();
    });

    it("returns DB rows only, with no Druid or health calls, when include_metrics is false", (done) => {
        resetDatasetListMetricsCache();
        const druid = chai.spy.on(druidConnection, "executeNativeQuery", () => Promise.resolve({ data: [] }));
        const sizes = chai.spy.on(druidConnection, "getDatasourceListWithSizeFromDruid", () => Promise.resolve({ data: [] }));
        const infra = chai.spy.on(healthService, "getInfraHealth", () => Promise.resolve(TestInputsForDatasetList.HEALTHY_INFRA));
        chai.spy.on(Dataset, "findAll", () => Promise.resolve([TestInputsForDatasetList.VALID_LIVE_DATASET_SCHEMA]));
        chai.spy.on(DatasetDraft, "findAll", () => Promise.resolve([TestInputsForDatasetList.VALID_DRAFT_DATASET_SCHEMA]));
        chai.request(app).post("/v2/datasets/list").send({ ...TestInputsForDatasetList.REQUEST_WITHOUT_FILTERS, request: { include_metrics: false } })
            .end((err, res) => {
                res.should.have.status(httpStatus.OK);
                expect(res.body.result.count).to.equal(2);
                expect(res.body.result.data[0]).to.not.have.any.keys("health", "metrics", "unhealthy_components");
                expect(druid).to.not.have.been.called();
                expect(sizes).to.not.have.been.called();
                expect(infra).to.not.have.been.called();
                done();
            });
    });

    it("rejects a non-boolean include_metrics", (done) => {
        chai.request(app).post("/v2/datasets/list").send({ ...TestInputsForDatasetList.REQUEST_WITHOUT_FILTERS, request: { include_metrics: "no" } })
            .end((err, res) => {
                res.should.have.status(httpStatus.BAD_REQUEST);
                res.body.error.code.should.be.eq("DATASET_LIST_INPUT_INVALID");
                done();
            });
    });

    it("returns one row for a dataset with two primary Druid datasources, with the latest datasource's volume and size", (done) => {
        chai.spy.on(Dataset, "findAll", () => Promise.resolve([
            { ...liveRow, "datasources.datasource": "orders-old", "datasources.datasource_ref": "orders.1_day", "datasources.updated_date": "2024-01-01T00:00:00.000Z" },
            { ...liveRow, "datasources.datasource": "orders", "datasources.datasource_ref": "orders_events", "datasources.updated_date": "2024-06-01T00:00:00.000Z" }
        ]));
        chai.spy.restore(druidConnection, "executeSqlQuery");
        chai.spy.on(druidConnection, "executeSqlQuery", () => Promise.resolve({ data: [{ datasource: "orders.1_day", event_count: 5 }, { datasource: "orders_events", event_count: 42 }] }));
        chai.spy.restore(druidConnection, "getDatasourceListWithSizeFromDruid");
        chai.spy.on(druidConnection, "getDatasourceListWithSizeFromDruid", () =>
            Promise.resolve({ data: [{ name: "orders.1_day", properties: { segments: { replicatedSize: 100 } } }, { name: "orders_events", properties: { segments: { replicatedSize: 2048 } } }] }));
        chai.request(app).post("/v2/datasets/list/metrics").send(metricsRequest(["orders"]))
            .end((err, res) => {
                res.should.have.status(httpStatus.OK);
                expect(res.body.result.count).to.equal(1);
                const row = res.body.result.data[0];
                expect(row.datasource_ref).to.equal("orders_events");
                expect(row.metrics).to.include({ total_events: 42, storage_size_bytes: 2048 });
                done();
            });
    });
});
