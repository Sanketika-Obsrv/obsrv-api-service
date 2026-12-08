import chai, { expect } from "chai";
import spies from "chai-spies";
import { describe, it } from "mocha";
import { masterDatasetSizeService } from "../../../services/MasterDatasetSizeService";

chai.use(spies);

type FakeDb = { keys: string[]; bytesPerKey: number; fail?: boolean };

const fakeRedisClient = (dbs: Record<number, FakeDb>, options: { failConnect?: boolean } = {}) => {
    let current = 0;
    const client: any = {
        isOpen: false,
        on: () => client,
        connect: async () => {
            if (options.failConnect) throw new Error("connection refused");
            client.isOpen = true;
        },
        quit: async () => { client.isOpen = false; },
        select: async (db: number) => {
            if (dbs[db]?.fail) throw new Error("select failed");
            current = db;
        },
        dbSize: async () => dbs[current]?.keys.length || 0,
        scan: async () => ({ cursor: 0, keys: dbs[current]?.keys || [] }),
        memoryUsage: async () => dbs[current]?.bytesPerKey ?? null
    };
    return client;
};

const master = (dataset_id: string, redis_db?: number) => ({ dataset_id, type: "master", dataset_config: { cache_config: { redis_db } } });

describe("MASTER DATASET SIZE (Redis)", () => {

    afterEach(() => {
        chai.spy.restore();
    });

    it("Estimates the size as average sampled key memory times the key count", async () => {
        const client = fakeRedisClient({ 3: { keys: ["a", "b", "c", "d"], bytesPerKey: 100 } });
        const size = await masterDatasetSizeService.estimateDbSize(client, 3);
        expect(size).to.equal(400);
    });

    it("Returns 0 for an empty Redis database", async () => {
        const client = fakeRedisClient({ 5: { keys: [], bytesPerKey: 100 } });
        const size = await masterDatasetSizeService.estimateDbSize(client, 5);
        expect(size).to.equal(0);
    });

    it("Sizes only master datasets that have a redis_db and closes the connection", async () => {
        const client = fakeRedisClient({ 3: { keys: ["a", "b"], bytesPerKey: 50 }, 4: { keys: ["x"], bytesPerKey: 70 } });
        chai.spy.on(masterDatasetSizeService, "createRedisClient", () => client);
        const sizes = await masterDatasetSizeService.getMasterDatasetSizes([
            master("users", 3),
            master("roles", 4),
            master("no-db"),
            { dataset_id: "events", type: "event", dataset_config: {} }
        ]);
        expect(sizes).to.deep.equal({ users: 100, roles: 70 });
        expect(client.isOpen).to.equal(false);
    });

    it("Reads the older dataset_config.redis_db location", async () => {
        const client = fakeRedisClient({ 2: { keys: ["a"], bytesPerKey: 30 } });
        chai.spy.on(masterDatasetSizeService, "createRedisClient", () => client);
        const sizes = await masterDatasetSizeService.getMasterDatasetSizes([{ dataset_id: "old", type: "master", dataset_config: { redis_db: 2 } }]);
        expect(sizes).to.deep.equal({ old: 30 });
    });

    it("Skips a dataset whose Redis read fails and keeps the others", async () => {
        const client = fakeRedisClient({ 3: { keys: ["a"], bytesPerKey: 10, fail: true }, 4: { keys: ["x"], bytesPerKey: 20 } });
        chai.spy.on(masterDatasetSizeService, "createRedisClient", () => client);
        const sizes = await masterDatasetSizeService.getMasterDatasetSizes([master("broken", 3), master("ok", 4)]);
        expect(sizes).to.deep.equal({ ok: 20 });
    });

    it("Returns an empty map when Redis is not reachable", async () => {
        chai.spy.on(masterDatasetSizeService, "createRedisClient", () => fakeRedisClient({}, { failConnect: true }));
        const sizes = await masterDatasetSizeService.getMasterDatasetSizes([master("users", 3)]);
        expect(sizes).to.deep.equal({});
    });

    it("Does not connect when there are no master datasets", async () => {
        const createSpy = chai.spy.on(masterDatasetSizeService, "createRedisClient", () => fakeRedisClient({}));
        const sizes = await masterDatasetSizeService.getMasterDatasetSizes([{ dataset_id: "events", type: "event", dataset_config: {} }]);
        expect(sizes).to.deep.equal({});
        expect(createSpy).to.not.have.been.called();
    });
});
