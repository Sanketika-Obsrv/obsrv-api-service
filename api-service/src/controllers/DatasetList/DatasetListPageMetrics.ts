import _ from "lodash";
import httpStatus from "http-status";
import { Request, Response } from "express";
import logger from "../../logger";
import { schemaValidation } from "../../services/ValidationService";
import DatasetListPageMetricsSchema from "./DatasetListPageMetricsValidationSchema.json";
import { ResponseHandler } from "../../helpers/ResponseHandler";
import { datasetService } from "../../services/DatasetService";
import { obsrvError } from "../../types/ObsrvError";
import { config } from "../../configs/Config";
import { enrichDatasetsWithMetrics } from "./DatasetListMetrics";

export const apiId = "api.datasets.list.metrics";
const metricsRowStatuses = ["Live", "Retired", "Purged"];
const responseFields = ["dataset_id", "datasource_ref", "health", "unhealthy_components", "metrics"];

const datasetListPageMetrics = async (req: Request, res: Response) => {
    const isRequestValid: Record<string, any> = schemaValidation(req.body, DatasetListPageMetricsSchema);
    if (!isRequestValid.isValid) {
        throw obsrvError("", "DATASET_LIST_METRICS_INPUT_INVALID", isRequestValid.message, "BAD_REQUEST", 400);
    }
    const datasetIds: string[] = _.uniq(_.get(req.body, "request.dataset_ids", []));
    const maxIds = config.dataset_list_config.max_metrics_ids;
    if (datasetIds.length > maxIds) {
        throw obsrvError("", "DATASET_LIST_METRICS_INPUT_INVALID", `A maximum of ${maxIds} dataset_ids can be requested at a time`, "BAD_REQUEST", 400);
    }

    const datasets = await datasetService.getLiveDatasets({ dataset_id: datasetIds, status: metricsRowStatuses }, ["dataset_id", "type", "status"]);
    const enriched = await enrichDatasetsWithMetrics(datasets);
    const data = _.map(enriched, (dataset) => _.pick(dataset, responseFields));
    logger.info({ resmsgid: _.get(res, "resmsgid"), message: `Dataset list metrics returned for ${data.length} of ${datasetIds.length} requested datasets` });
    ResponseHandler.successResponse(req, res, { status: httpStatus.OK, data: { data, count: data.length } });
};

export default datasetListPageMetrics;
