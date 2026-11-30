import _ from "lodash";
import { datasetService } from "./DatasetService";
import { flattenEvent } from "../utils/flattenEvent";
import { obsrvError } from "../types/ObsrvError";
import { DatasetStatus, DatasetType } from "../types/DatasetModels";

// An empty sample or a $schema placeholder (uploaded schema, no real data) is not a sample.
const hasRealSample = (event: any): boolean => !_.isEmpty(event) && !_.has(event, "$schema");

// What is joined and what is reported unavailable: docs/adr/0004-denorm-preview-for-pii.md
class DenormPreviewService {

    getDenormPreviewEvent = async (datasetId: string, mode?: string): Promise<{ event: Record<string, any>; unavailable_denorm_fields: string[] }> => {

        const dataset = (mode === "edit")
            ? await datasetService.getDraftDataset(datasetId, ["sample_data", "denorm_config"])
            : await datasetService.getDataset(datasetId, ["sample_data", "denorm_config"], true);

        if (!dataset) {
            throw obsrvError(datasetId, "DATASET_NOT_FOUND", `Dataset with the given dataset_id:${datasetId} not found`, "NOT_FOUND", 404);
        }

        const ownSample = _.get(dataset, "sample_data.mergedEvent");
        const denormFields: Array<Record<string, any>> = _.get(dataset, "denorm_config.denorm_fields") || [];

        if (!hasRealSample(ownSample)) {
            return { event: {}, unavailable_denorm_fields: _.uniq(_.compact(_.map(denormFields, "denorm_out_field"))) };
        }

        const baseEvent = flattenEvent(ownSample);
        if (_.isEmpty(denormFields)) {
            return { event: baseEvent, unavailable_denorm_fields: [] };
        }

        const masters = await datasetService.findDatasets(
            { type: DatasetType.master, status: DatasetStatus.Live },
            ["dataset_id", "sample_data", "dataset_config"]
        );
        const findMaster = (field: Record<string, any>) => {
            const masterId = _.get(field, "dataset_id");
            if (masterId) {
                return _.find(masters, (master) => _.get(master, "dataset_id") === masterId);
            }
            const redisDb = _.get(field, "redis_db");
            return _.isNil(redisDb) ? undefined : _.find(masters, (master) => _.get(master, "dataset_config.cache_config.redis_db") === redisDb);
        };

        const mergedEvent: Record<string, any> = { ...baseEvent };
        const unavailableDenormFields: string[] = [];
        for (const field of denormFields) {
            const outField = _.get(field, "denorm_out_field");
            if (!outField) {
                continue;
            }
            const masterEvent = _.get(findMaster(field), "sample_data.mergedEvent");
            if (!hasRealSample(masterEvent)) {
                unavailableDenormFields.push(outField);
                continue;
            }
            const flattenedMasterEvent = flattenEvent(masterEvent);
            for (const key in flattenedMasterEvent) {
                mergedEvent[`${outField}.${key}`] = flattenedMasterEvent[key];
            }
        }

        return { event: mergedEvent, unavailable_denorm_fields: _.uniq(unavailableDenormFields) };
    }
}

export const denormPreviewService = new DenormPreviewService();
