import _ from "lodash";
import { createClient } from "redis";
import { config } from "../configs/Config";
import { DatasetType } from "../types/DatasetModels";
import logger from "../logger";

const SAMPLE_SIZE = 50;
const CONNECT_TIMEOUT_MS = 5000;

type RedisSizeClient = {
    select: (db: number) => Promise<unknown>;
    dbSize: () => Promise<number>;
    scan: (cursor: number, options: { COUNT: number }) => Promise<{ cursor: number; keys: string[] }>;
    memoryUsage: (key: string) => Promise<number | null>;
};

const getRedisDb = (dataset: Record<string, any>): number | undefined => {
    const redisDb = _.get(dataset, "dataset_config.cache_config.redis_db") ?? _.get(dataset, "dataset_config.redis_db");
    const db = Number(redisDb);
    return _.isNil(redisDb) || !Number.isInteger(db) ? undefined : db;
};

// Average memory of a sample of keys times the key count.
const estimateDbSize = async (client: RedisSizeClient, db: number): Promise<number> => {
    await client.select(db);
    const keyCount = await client.dbSize();
    if (!keyCount) return 0;
    const { keys } = await client.scan(0, { COUNT: SAMPLE_SIZE });
    const sample = _.take(keys, SAMPLE_SIZE);
    if (_.isEmpty(sample)) return 0;
    const usages = await Promise.all(_.map(sample, (key) => client.memoryUsage(key)));
    const sampledBytes = _.sum(_.map(usages, (usage) => usage || 0));
    return Math.round((sampledBytes / sample.length) * keyCount);
};

const createRedisClient = () => createClient({
    url: `redis://${config.redis_config.denorm_redis_host}:${config.redis_config.denorm_redis_port}`,
    socket: { connectTimeout: CONNECT_TIMEOUT_MS, reconnectStrategy: false }
});

const getMasterDatasetSizes = async (datasets: Record<string, any>[]): Promise<Record<string, number>> => {
    const masters = _.filter(datasets, (dataset) => dataset.type === DatasetType.master && getRedisDb(dataset) !== undefined);
    if (_.isEmpty(masters)) return {};

    const client = masterDatasetSizeService.createRedisClient();
    client.on("error", (err: any) => logger.warn({ message: "Denorm Redis error while reading master dataset sizes", err }));
    try {
        await client.connect();
        const sizes: Record<string, number> = {};
        // One connection and SELECT per dataset, so the datasets are read one after another.
        for (const dataset of masters) {
            try {
                sizes[dataset.dataset_id] = await estimateDbSize(client as unknown as RedisSizeClient, getRedisDb(dataset) as number);
            } catch (err) {
                logger.warn({ message: `Failed to read Redis size for master dataset ${dataset.dataset_id}`, err });
            }
        }
        return sizes;
    } catch (err) {
        logger.warn({ message: "Failed to connect to denorm Redis for master dataset sizes", err });
        return {};
    } finally {
        if (client.isOpen) await client.quit().catch(() => undefined);
    }
};

export const masterDatasetSizeService = { getRedisDb, estimateDbSize, createRedisClient, getMasterDatasetSizes };
