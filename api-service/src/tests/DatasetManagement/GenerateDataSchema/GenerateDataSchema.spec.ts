import app from "../../../app";
import chai from "chai";
import chaiHttp from "chai-http";
import spies from "chai-spies";
import httpStatus from "http-status";
import { describe, it } from "mocha";
import { TestInputsForGenerateDataSchema } from "./Fixtures";

chai.use(spies);
chai.should();
chai.use(chaiHttp);

describe("GENERATE DATA SCHEMA API", () => {

    afterEach(() => {
        chai.spy.restore();
    });

    it("should generate a schema instead of failing when a sample field value is null", (done) => {
        chai
            .request(app)
            .post("/v2/datasets/dataschema")
            .send(TestInputsForGenerateDataSchema.SAMPLE_WITH_NULL_FIELD)
            .end((err, res) => {
                res.should.have.status(httpStatus.OK);
                const schema = res.body.result.schema;
                schema.properties.should.have.property("promo_code");
                schema.properties.promo_code.type.should.be.eq("null");
                schema.properties.promo_code.suggestions.should.be.an("array").that.is.not.empty;
                schema.properties.promo_code.suggestions[0].resolutionType.should.be.eq("NULL_FIELD");
                // non-null fields should still resolve normally
                schema.properties.amount.data_type.should.be.eq("integer");
                done();
            });
    });

    it("should resolve to the typed majority when a field is null in some records", (done) => {
        chai
            .request(app)
            .post("/v2/datasets/dataschema")
            .send(TestInputsForGenerateDataSchema.SAMPLE_WITH_MIXED_NULL_AND_TYPED_FIELD)
            .end((err, res) => {
                res.should.have.status(httpStatus.OK);
                const schema = res.body.result.schema;
                const discountCode = schema.properties.discount_code;
                // majority type still wins for the actual resolution
                discountCode.type.should.be.eq("string");
                discountCode.data_type.should.be.eq("string");
                // "null" is not offered as a type the console could switch the field to
                discountCode.oneof.map((entry: any) => entry.type).should.not.include("null");
                // fields without a conflict are unaffected
                schema.properties.amount.data_type.should.be.eq("integer");
                done();
            });
    });

    const sampleWith = (records: Record<string, any>[]) => ({
        id: "api.datasets.dataschema",
        ver: "v2",
        ts: "2024-04-10T16:10:50+05:30",
        params: { msgid: "6c9f36e5-f83f-4f6f-a0a1-3a3a56a1b2c3" },
        request: { data: records, config: { dataset: "test_dataset" } }
    });

    it("should keep the date-time data type of a field that is null in some records", (done) => {
        chai
            .request(app)
            .post("/v2/datasets/dataschema")
            .send(sampleWith([{ c: "2024-01-01T00:00:00Z" }, { c: null }, { c: "2024-02-01T00:00:00Z" }]))
            .end((err, res) => {
                res.should.have.status(httpStatus.OK);
                const field = res.body.result.schema.properties.c;
                field.type.should.be.eq("string");
                field.data_type.should.be.eq("date-time");
                done();
            });
    });

    const conflictCases: Array<[string, Record<string, any>[], string, string]> = [
        ["an integer majority over a date-time string", [{ c: "2024-01-01T00:00:00Z" }, { c: 5 }, { c: 7 }], "integer", "integer"],
        ["an integer majority over a date string", [{ c: "2024-01-01" }, { c: 5 }, { c: 7 }], "integer", "integer"],
        ["a string majority over an epoch number", [{ c: 1700000000000 }, { c: "x" }, { c: "y" }], "string", "string"],
        ["an integer majority over a string", [{ c: "x" }, { c: 5 }, { c: 7 }], "integer", "integer"],
        ["an epoch majority over a string", [{ c: "x" }, { c: 1700000000000 }, { c: 1700000000001 }], "integer", "epoch"],
        ["mostly text with one date-time value", [{ c: "abc" }, { c: null }, { c: "xyz" }, { c: "2024-01-01T00:00:00Z" }], "string", "string"]
    ];

    conflictCases.forEach(([name, records, type, dataType]) => {
        it(`should not take the losing type's format for ${name}`, (done) => {
            chai
                .request(app)
                .post("/v2/datasets/dataschema")
                .send(sampleWith(records))
                .end((err, res) => {
                    res.should.have.status(httpStatus.OK);
                    const field = res.body.result.schema.properties.c;
                    field.type.should.be.eq(type);
                    field.data_type.should.be.eq(dataType);
                    done();
                });
        });
    });

    it("should keep the epoch data type of a field that is null in some records", (done) => {
        chai
            .request(app)
            .post("/v2/datasets/dataschema")
            .send(sampleWith([{ c: 1700000000000 }, { c: null }, { c: 1700000000001 }]))
            .end((err, res) => {
                res.should.have.status(httpStatus.OK);
                const field = res.body.result.schema.properties.c;
                field.type.should.be.eq("integer");
                field.data_type.should.be.eq("epoch");
                done();
            });
    });

    const arrayItemCases: Array<[string, Record<string, any>[]]> = [
        ["with a conflict across records", [{ a: [{ c: "x" }, { c: null }] }, { a: [{ c: "y" }] }]],
        ["in a single record", [{ a: [{ c: "x" }, { c: null }] }]]
    ];

    arrayItemCases.forEach(([name, records]) => {
        it(`should type a nullable field inside an array of objects ${name}`, (done) => {
            chai
                .request(app)
                .post("/v2/datasets/dataschema")
                .send(sampleWith(records))
                .end((err, res) => {
                    res.should.have.status(httpStatus.OK);
                    const field = res.body.result.schema.properties.a.items.properties.c;
                    field.type.should.be.eq("string");
                    field.data_type.should.be.eq("string");
                    (field.oneof || []).should.not.deep.include({});
                    done();
                });
        });
    });

    it("should not take the losing type's format for a nested field", (done) => {
        chai
            .request(app)
            .post("/v2/datasets/dataschema")
            .send(sampleWith([{ o: { c: "2024-01-01T00:00:00Z" } }, { o: { c: 5 } }, { o: { c: 7 } }]))
            .end((err, res) => {
                res.should.have.status(httpStatus.OK);
                res.body.result.schema.properties.o.properties.c.data_type.should.be.eq("integer");
                done();
            });
    });

    it("should keep the nested fields of an object that is null in some records", (done) => {
        chai
            .request(app)
            .post("/v2/datasets/dataschema")
            .send(sampleWith([{ o: { x: 1, y: "a" } }, { o: null }, { o: { x: 2, y: "b" } }]))
            .end((err, res) => {
                res.should.have.status(httpStatus.OK);
                const field = res.body.result.schema.properties.o;
                field.type.should.be.eq("object");
                field.properties.x.data_type.should.be.eq("integer");
                field.properties.y.data_type.should.be.eq("string");
                done();
            });
    });

    it("should keep the items of an array that is null in some records", (done) => {
        chai
            .request(app)
            .post("/v2/datasets/dataschema")
            .send(sampleWith([{ a: [1, 2] }, { a: null }, { a: [3] }]))
            .end((err, res) => {
                res.should.have.status(httpStatus.OK);
                const field = res.body.result.schema.properties.a;
                field.type.should.be.eq("array");
                field.items.type.should.be.eq("integer");
                done();
            });
    });

    const nullParentCases: Array<[string, Record<string, any>[]]> = [
        ["a nested object", [{ o: { p: { q: 1 } } }, { o: null }, { o: { p: { q: 2 } } }]],
        ["a nested array of objects", [{ o: { a: [{ x: 1 }] } }, { o: null }, { o: { a: null } }, { o: { a: [{ x: null }] } }]]
    ];

    nullParentCases.forEach(([name, records]) => {
        it(`should not fail when a record has null where others have ${name}`, (done) => {
            chai
                .request(app)
                .post("/v2/datasets/dataschema")
                .send(sampleWith(records))
                .end((err, res) => {
                    res.should.have.status(httpStatus.OK);
                    res.body.result.schema.properties.o.type.should.be.eq("object");
                    done();
                });
        });
    });

    it("should not keep object properties on a field that resolves to a string", (done) => {
        chai
            .request(app)
            .post("/v2/datasets/dataschema")
            .send(sampleWith([{ o: "a" }, { o: "b" }, { o: { x: 1 } }]))
            .end((err, res) => {
                res.should.have.status(httpStatus.OK);
                const field = res.body.result.schema.properties.o;
                field.type.should.be.eq("string");
                field.should.not.have.property("properties");
                done();
            });
    });

    it("should not keep array items left by a child path on a field that resolves to an object", (done) => {
        chai
            .request(app)
            .post("/v2/datasets/dataschema")
            .send(sampleWith([{ a: [{ z: 1 }, { z: null }] }, { a: { x: 1 } }, { a: { x: 2 } }]))
            .end((err, res) => {
                res.should.have.status(httpStatus.OK);
                const field = res.body.result.schema.properties.a;
                field.type.should.be.eq("object");
                field.should.not.have.property("items");
                done();
            });
    });

    it("should type a nullable field inside an array of objects in batch mode", (done) => {
        const body = {
            ...sampleWith([{ events: [{ a: [{ c: "x" }, { c: null }] }] }, { events: [{ a: [{ c: "y" }] }] }]),
        };
        body.request.config = { dataset: "test_dataset", isBatch: true, extractionKey: "events" } as any;
        chai
            .request(app)
            .post("/v2/datasets/dataschema")
            .send(body)
            .end((err, res) => {
                res.should.have.status(httpStatus.OK);
                const field = res.body.result.schema.properties.a.items.properties.c;
                field.type.should.be.eq("string");
                field.data_type.should.be.eq("string");
                done();
            });
    });

    it("should not keep array items on a field that resolves to an object", (done) => {
        chai
            .request(app)
            .post("/v2/datasets/dataschema")
            .send(sampleWith([{ c: [1, 2] }, { c: { x: 1 } }, { c: { x: 2 } }]))
            .end((err, res) => {
                res.should.have.status(httpStatus.OK);
                const field = res.body.result.schema.properties.c;
                field.type.should.be.eq("object");
                field.should.not.have.property("items");
                done();
            });
    });

    const cases: Array<[string, Record<string, any>[]]> = [
        ["a null/string tie with null first", [{ c: null }, { c: "a" }]],
        ["a null/string tie with string first", [{ c: "a" }, { c: null }]],
        ["a null majority", [{ c: null }, { c: null }, { c: "a" }]],
        ["a string majority", [{ c: "a" }, { c: null }, { c: "b" }]]
    ];

    cases.forEach(([name, records]) => {
        it(`should resolve a field to its non-null type for ${name}`, (done) => {
            chai
                .request(app)
                .post("/v2/datasets/dataschema")
                .send(sampleWith(records))
                .end((err, res) => {
                    res.should.have.status(httpStatus.OK);
                    const field = res.body.result.schema.properties.c;
                    field.type.should.be.eq("string");
                    field.data_type.should.be.eq("string");
                    (field.oneof || []).map((entry: any) => entry.type).should.not.include("null");
                    done();
                });
        });
    });
});
