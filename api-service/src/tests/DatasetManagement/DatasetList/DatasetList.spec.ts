import app from "../../../app";
import chai, { expect } from "chai";
import chaiHttp from "chai-http";
import spies from "chai-spies";
import httpStatus from "http-status";
import { describe, it } from "mocha";
import _ from "lodash";
import { apiId } from "../../../controllers/DatasetList/DatasetList";
import { TestInputsForDatasetList } from "./Fixtures";
import { Dataset } from "../../../models/Dataset";
import { DatasetDraft } from "../../../models/DatasetDraft";
import * as druidConnection from "../../../connections/druidConnection";
import * as DatasetHealthService from "../../../services/DatasetHealthService";
import { userService } from "../../../services/UserService";
import { config } from "../../../configs/Config";
import { buildRbacToken, NO_ACCESS_ROLE } from "../../helpers/rbacTestHelper";

chai.use(spies);
chai.should();
chai.use(chaiHttp);

const msgid = "4a7f14c3-d61e-4d4f-be78-181834eeff6d"

// Stub the network-bound metrics/health enrichment calls made by enrichDatasetsWithMetrics
// so tests resolve deterministically without hitting Druid/health-check services.
const stubMetricsEnrichmentDeps = () => {
    chai.spy.on(druidConnection, "executeNativeQuery", () => {
        return Promise.resolve({ data: [] })
    })
    chai.spy.on(druidConnection, "getDatasourceListWithSizeFromDruid", () => {
        return Promise.resolve({ data: [] })
    })
    chai.spy.on(DatasetHealthService, "getDatasetHealth", () => {
        return Promise.resolve({ status: "Healthy", details: [] })
    })
}

describe("DATASET LIST API", () => {

    afterEach(() => {
        chai.spy.restore();
        config.is_RBAC_enabled = "false";
    });

    it("Dataset list success: When no filters are provided", (done) => {
        stubMetricsEnrichmentDeps();
        chai.spy.on(Dataset, "findAll", () => {
            return Promise.resolve([TestInputsForDatasetList.VALID_LIVE_DATASET_SCHEMA])
        })
        chai.spy.on(DatasetDraft, "findAll", () => {
            return Promise.resolve([TestInputsForDatasetList.VALID_DRAFT_DATASET_SCHEMA])
        })
        chai
            .request(app)
            .post("/v2/datasets/list")
            .send(TestInputsForDatasetList.REQUEST_WITHOUT_FILTERS)
            .end((err, res) => {
                res.should.have.status(httpStatus.OK);
                res.body.should.be.a("object")
                res.body.id.should.be.eq(apiId);
                res.body.params.status.should.be.eq("SUCCESS")
                res.body.result.should.be.a("object")
                res.body.result.count.should.be.eq(2)
                res.body.params.msgid.should.be.eq(msgid)
                const result = JSON.stringify(res.body.result.data)
                const expectedResult = JSON.stringify(TestInputsForDatasetList.VALID_RESPONSE)
                result.should.be.eq(expectedResult)
                done();
            });
    });

    it("Dataset list success: When status filter provided in request payload", (done) => {
        chai.spy.on(DatasetDraft, "findAll", () => {
            return Promise.resolve([TestInputsForDatasetList.VALID_DRAFT_DATASET_SCHEMA])
        })
        chai.spy.on(Dataset, "findAll", () => {
            return Promise.resolve([])
        })
        chai
            .request(app)
            .post("/v2/datasets/list")
            .send(TestInputsForDatasetList.REQUEST_WITH_STATUS_FILTERS)
            .end((err, res) => {
                res.should.have.status(httpStatus.OK);
                res.body.should.be.a("object")
                res.body.id.should.be.eq(apiId);
                res.body.params.status.should.be.eq("SUCCESS")
                res.body.result.should.be.a("object")
                res.body.result.count.should.be.eq(1)
                res.body.params.msgid.should.be.eq(msgid)
                const result = JSON.stringify(res.body.result.data)
                const expectedResult = JSON.stringify([{ ...TestInputsForDatasetList.VALID_DRAFT_DATASET_SCHEMA }])
                result.should.be.eq(expectedResult)
                done();
            });
    });

    it("Dataset list success: When type filter provided in request payload", (done) => {
        stubMetricsEnrichmentDeps();
        chai.spy.on(Dataset, "findAll", () => {
            return Promise.resolve([TestInputsForDatasetList.VALID_LIVE_DATASET_SCHEMA])
        })
        chai.spy.on(DatasetDraft, "findAll", () => {
            return Promise.resolve([])
        })
        chai
            .request(app)
            .post("/v2/datasets/list")
            .send(TestInputsForDatasetList.REQUEST_WITH_TYPE_FILTERS)
            .end((err, res) => {
                res.should.have.status(httpStatus.OK);
                res.body.should.be.a("object")
                res.body.id.should.be.eq(apiId);
                res.body.params.status.should.be.eq("SUCCESS")
                res.body.result.should.be.a("object")
                res.body.result.count.should.be.eq(1)
                res.body.params.msgid.should.be.eq(msgid)
                const result = JSON.stringify(res.body.result.data)
                const expectedResult = JSON.stringify([{ ...TestInputsForDatasetList.VALID_LIVE_DATASET_SCHEMA, health: "Healthy", unhealthy_components: [], metrics: { total_events: 0, events_today: 0, events_yesterday: 0, failed_today: 0, storage_size_bytes: 0 } }])
                result.should.be.eq(expectedResult)
                done();
            });
    });

    it("Dataset list failure: Invalid request payload provided", (done) => {
        chai
            .request(app)
            .post("/v2/datasets/list")
            .send(TestInputsForDatasetList.INVALID_REQUEST)
            .end((err, res) => {
                res.should.have.status(httpStatus.BAD_REQUEST);
                res.body.should.be.a("object")
                res.body.id.should.be.eq(apiId);
                res.body.params.status.should.be.eq("FAILED")
                res.body.error.code.should.be.eq("DATASET_LIST_INPUT_INVALID")
                expect(res.body.error.message).to.match(/^(.+) must be equal to one of the allowed values$/)
                done();
            });
    });

    it("Dataset list failure: RBAC enabled and user lacks a valid role", (done) => {
        config.is_RBAC_enabled = "true";
        chai.spy.on(userService, "getUser", () => {
            return Promise.resolve({ roles: [NO_ACCESS_ROLE] })
        })
        chai
            .request(app)
            .post("/v2/datasets/list")
            .set("Authorization", `Bearer ${buildRbacToken()}`)
            .send(TestInputsForDatasetList.REQUEST_WITHOUT_FILTERS)
            .end((err, res) => {
                res.should.have.status(httpStatus.FORBIDDEN);
                done();
            });
    });

    it("Dataset list success: Live dataset carries the health and Druid metrics returned by the enrichment calls", (done) => {
        chai.spy.on(druidConnection, "executeNativeQuery", (payload: any) => {
            const isFailedQuery = _.some(_.get(payload, "filter.fields", []), { column: "ctx_pdata_pid" })
            return Promise.resolve({ data: [{ event: { ctx_dataset: "sb-telemetry", total_events_count: 42, failed_events_count: isFailedQuery ? 3 : 0 } }] })
        })
        chai.spy.on(druidConnection, "getDatasourceListWithSizeFromDruid", () => {
            return Promise.resolve({ data: [{ name: "sb-telemetry.1_day", properties: { segments: { replicatedSize: 2048 } } }] })
        })
        chai.spy.on(DatasetHealthService, "getDatasetHealth", () => {
            return Promise.resolve({ status: "UnHealthy", details: [{ category: "infra", components: [{ type: "kafka", status: "UnHealthy" }] }] })
        })
        chai.spy.on(Dataset, "findAll", () => {
            return Promise.resolve([{ ...TestInputsForDatasetList.VALID_LIVE_DATASET_SCHEMA, "datasources.datasource": "sb-telemetry", "datasources.datasource_ref": "sb-telemetry.1_day" }])
        })
        chai.spy.on(DatasetDraft, "findAll", () => {
            return Promise.resolve([])
        })
        chai
            .request(app)
            .post("/v2/datasets/list")
            .send(TestInputsForDatasetList.REQUEST_WITHOUT_FILTERS)
            .end((err, res) => {
                res.should.have.status(httpStatus.OK);
                const live = res.body.result.data[0]
                live.health.should.be.eq("UnHealthy")
                live.unhealthy_components.should.deep.eq(["kafka"])
                live.metrics.total_events.should.be.eq(42)
                live.metrics.events_today.should.be.eq(42)
                live.metrics.failed_today.should.be.eq(3)
                live.metrics.storage_size_bytes.should.be.eq(2048)
                done();
            });
    });

})
