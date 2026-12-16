import app from "../../../app";
import chai from "chai";
import chaiHttp from "chai-http";
import spies from "chai-spies";
import fs from "fs";
import os from "os";
import path from "path";
import httpStatus from "http-status";
import { describe, it } from "mocha";
import { config } from "../../../configs/Config";
import * as commandService from "../../../connections/commandServiceConnection";

chai.use(spies);
chai.should();
chai.use(chaiHttp);

const packageDir = path.join(os.tmpdir(), "connector-packages-test");

describe("Connector package store (no cloud storage)", () => {
    const original = { store: config.connector_package_store, dir: config.connector_package_dir, url: config.dataset_api_internal_url };

    beforeEach(() => {
        fs.rmSync(packageDir, { recursive: true, force: true });
        config.connector_package_store = "local";
        config.connector_package_dir = packageDir;
        config.dataset_api_internal_url = "http://dataset-api:3000";
        config.is_RBAC_enabled = "false";
    });

    afterEach(() => {
        chai.spy.restore();
        config.connector_package_store = original.store;
        config.connector_package_dir = original.dir;
        config.dataset_api_internal_url = original.url;
        fs.rmSync(packageDir, { recursive: true, force: true });
    });

    it("register stores the package locally and gives command-api a dataset-api URL", (done) => {
        let sent: any;
        chai.spy.on(commandService, "registerConnector", (payload: any) => {
            sent = payload;
            return Promise.resolve({ data: { message: "connector registered" } });
        });
        chai
            .request(app)
            .post("/v2/connector/register")
            .attach("file", Buffer.from("package-bytes"), "kafka-connector-2.0.0.tar.gz")
            .end((err, res) => {
                res.should.have.status(httpStatus.OK);
                sent.file_name.should.match(/-kafka-connector-2\.0\.0\.tar\.gz$/);
                sent.download_url.should.be.eq(`http://dataset-api:3000/v2/connector/package/${encodeURIComponent(sent.file_name)}`);
                fs.readFileSync(path.join(packageDir, sent.file_name), "utf8").should.be.eq("package-bytes");
                done();
            });
    });

    it("package route serves a stored package", (done) => {
        fs.mkdirSync(packageDir, { recursive: true });
        fs.writeFileSync(path.join(packageDir, "abc-kafka.tar.gz"), "package-bytes");
        chai
            .request(app)
            .get("/v2/connector/package/abc-kafka.tar.gz")
            .buffer(true)
            .parse((res, cb) => { let data = ""; res.on("data", (c: any) => data += c); res.on("end", () => cb(null, data)); })
            .end((err, res) => {
                res.should.have.status(httpStatus.OK);
                (res.body as any).should.be.eq("package-bytes");
                done();
            });
    });

    it("package route answers 404 when the store is cloud", (done) => {
        fs.mkdirSync(packageDir, { recursive: true });
        fs.writeFileSync(path.join(packageDir, "abc-kafka.tar.gz"), "package-bytes");
        config.connector_package_store = "cloud";
        chai
            .request(app)
            .get("/v2/connector/package/abc-kafka.tar.gz")
            .end((err, res) => {
                res.should.have.status(httpStatus.NOT_FOUND);
                done();
            });
    });

    it("package route refuses names outside the package folder", (done) => {
        chai
            .request(app)
            .get(`/v2/connector/package/${encodeURIComponent("../secret.txt")}`)
            .end((err, res) => {
                res.should.have.status(httpStatus.NOT_FOUND);
                done();
            });
    });
});
