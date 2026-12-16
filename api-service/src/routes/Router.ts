import express from "express";
import dataIn from "../controllers/DataIngestion/DataIngestionController";
import DatasetCreate from "../controllers/DatasetCreate/DatasetCreate";
import dataOut from "../controllers/DataOut/DataOutController";
import DatasetUpdate from "../controllers/DatasetUpdate/DatasetUpdate";
import DatasetRead from "../controllers/DatasetRead/DatasetRead";
import denormPreview from "../controllers/DenormPreview/DenormPreviewController";
import DatasetList from "../controllers/DatasetList/DatasetList"
import DatasetListPageMetrics from "../controllers/DatasetList/DatasetListPageMetrics"
import { dataExhaust } from "../controllers/DataExhaust/DataExhaustController";
import { onRequest } from "../metrics/prometheus/helpers";
import { Entity } from "../types/MetricModel";
import { createQueryTemplate } from "../controllers/CreateQueryTemplate/CreateTemplateController";
import { setDataToRequestObject } from "../middlewares/setDataToRequestObject";
import { readQueryTemplate } from "../controllers/ReadQueryTemplate/ReadTemplateController";
import { deleteQueryTemplate } from "../controllers/DeleteQueryTemplate/DeleteTemplateController";
import { listQueryTemplates } from "../controllers/ListQueryTemplates/ListTemplatesController";
import { queryTemplate } from "../controllers/QueryTemplate/QueryTemplateController";
import { updateQueryTemplate } from "../controllers/UpdateQueryTemplate/UpdateTemplateController";
import { eventValidation } from "../controllers/EventValidation/EventValidation";
import GenerateSignedURL from "../controllers/GenerateSignedURL/GenerateSignedURL";
import { sqlQuery } from "../controllers/QueryWrapper/SqlQueryWrapper";
import DatasetStatusTansition from "../controllers/DatasetStatusTransition/DatasetStatusTransition";
import datasetHealth from "../controllers/DatasetHealth/DatasetHealth";
import DataSchemaGenerator from "../controllers/GenerateDataSchema/GenerateDataSchema";
import datasetReset from "../controllers/DatasetReset/DatasetReset";
import DatasetExport from "../controllers/DatasetExport/DatasetExport";
import DatasetCopy from "../controllers/DatasetCopy/DatasetCopy";
import ConnectorsList from "../controllers/ConnectorsList/ConnectorsList";
import ConnectorsRead from "../controllers/ConnectorsRead/ConnectorsRead";
import DatasetImport from "../controllers/DatasetImport/DatasetImport";
import { OperationType, telemetryAuditStart, telemetryLogStart } from "../services/telemetry";
import telemetryActions from "../telemetry/telemetryActions";
import checkRBAC from "../middlewares/RBAC_middleware";
import connectorRegisterController from "../controllers/ConnectorRegister/ConnectorRegisterController";
import connectorPackageController from "../controllers/ConnectorPackage/ConnectorPackageController";
import dataMetrics from "../controllers/DataMetrics/DataMetricsController";
import datasetMetrics from "../controllers/DatasetMetrics/DatasetMetricsController";
import { dataAnalyzePII } from "../controllers/DataAnalyzePII/DataAnalyzePIIController";
import datasetAlias from "../controllers/DatasetAlias/DatasetAlias";
import getDatasourceList from "../controllers/DatasourceList/DatasourceList";

export const router = express.Router();

router.post("/data/in/:dataset_id", setDataToRequestObject("api.data.in"), onRequest({ entity: Entity.Data_in }), telemetryAuditStart({action: telemetryActions.ingestEvents, operationType: OperationType.CREATE}), checkRBAC.handler(), dataIn);
router.post("/data/query{/:dataset_id}", setDataToRequestObject("api.data.out"), onRequest({ entity: Entity.Data_out }), checkRBAC.handler(), telemetryLogStart({action: telemetryActions.sqlQuery, operationType: OperationType.CREATE}), checkRBAC.handler(), dataOut);
router.post("/datasets/create", setDataToRequestObject("api.datasets.create"), onRequest({ entity: Entity.Management }),telemetryAuditStart({action: telemetryActions.createDataset, operationType: OperationType.CREATE}), checkRBAC.handler(),DatasetCreate)
router.patch("/datasets/update", setDataToRequestObject("api.datasets.update"), onRequest({ entity: Entity.Management }),telemetryAuditStart({action: telemetryActions.updateDataset, operationType: OperationType.UPDATE}), checkRBAC.handler(), DatasetUpdate)
router.get("/datasets/read/:dataset_id", setDataToRequestObject("api.datasets.read"), onRequest({ entity: Entity.Management }), telemetryAuditStart({action: telemetryActions.readDataset, operationType: OperationType.GET}), checkRBAC.handler(), DatasetRead)
router.get("/datasets/denorm-preview/:dataset_id", setDataToRequestObject("api.datasets.denorm-preview"), onRequest({ entity: Entity.Management }), telemetryAuditStart({action: telemetryActions.denormPreviewDataset, operationType: OperationType.GET}), checkRBAC.handler(), denormPreview)
router.post("/datasets/list", setDataToRequestObject("api.datasets.list"), onRequest({ entity: Entity.Management }), telemetryAuditStart({action: telemetryActions.listDatasets, operationType: OperationType.LIST}), checkRBAC.handler(), DatasetList)
router.post("/datasets/list/metrics", setDataToRequestObject("api.datasets.list.metrics"), onRequest({ entity: Entity.Management }), telemetryAuditStart({action: telemetryActions.listDatasetMetrics, operationType: OperationType.LIST}), checkRBAC.handler(), DatasetListPageMetrics)
router.get("/data/exhaust/:dataset_id", setDataToRequestObject("api.data.exhaust"), onRequest({ entity: Entity.Management }), telemetryAuditStart({action: telemetryActions.datasetExhaust, operationType: OperationType.GET}), checkRBAC.handler(), dataExhaust);
router.post("/template/create", setDataToRequestObject("api.query.template.create"), checkRBAC.handler(), createQueryTemplate);
router.get("/template/read/:templateId", setDataToRequestObject("api.query.template.read"), checkRBAC.handler(), readQueryTemplate);
router.delete("/template/delete/:templateId", setDataToRequestObject("api.query.template.delete"), checkRBAC.handler(), deleteQueryTemplate);
router.post("/template/list", setDataToRequestObject("api.query.template.list"), checkRBAC.handler(), listQueryTemplates);
router.patch("/template/update/:templateId", setDataToRequestObject("api.query.template.update"), checkRBAC.handler(), updateQueryTemplate);
router.post("/schema/validate", setDataToRequestObject("api.schema.validator"),telemetryAuditStart({action: telemetryActions.schemaValidate, operationType: OperationType.LIST}), checkRBAC.handler(), eventValidation); 
router.post("/template/query/:templateId", setDataToRequestObject("api.query.template.query"), checkRBAC.handler(), queryTemplate);
router.post("/files/generate-url", setDataToRequestObject("api.files.generate-url"), onRequest({ entity: Entity.Management }), telemetryAuditStart({action: telemetryActions.generateURL, operationType: OperationType.GET}), checkRBAC.handler(), GenerateSignedURL);
router.post("/datasets/status-transition", setDataToRequestObject("api.datasets.status-transition"), onRequest({ entity: Entity.Management }), telemetryAuditStart({action: telemetryActions.createTransformation, operationType: OperationType.CREATE}), checkRBAC.handler(), DatasetStatusTansition);
router.post("/datasets/health", setDataToRequestObject("api.dataset.health"), onRequest({ entity: Entity.Management }),telemetryAuditStart({action: telemetryActions.datasetHealth, operationType: OperationType.CREATE}) ,checkRBAC.handler(), datasetHealth);
router.post("/datasets/reset/:dataset_id", setDataToRequestObject("api.datasets.reset"), onRequest({ entity: Entity.Management }),telemetryAuditStart({action: telemetryActions.datasetReset, operationType: OperationType.CREATE}), checkRBAC.handler(), datasetReset);
router.post("/datasets/dataschema", setDataToRequestObject("api.datasets.dataschema"), onRequest({ entity: Entity.Management }), telemetryAuditStart({action: telemetryActions.createDataschema, operationType: OperationType.CREATE}), checkRBAC.handler(), DataSchemaGenerator);
router.get("/datasets/export/:dataset_id", setDataToRequestObject("api.datasets.export"), onRequest({ entity: Entity.Management }), telemetryAuditStart({action: telemetryActions.exportDataset, operationType: OperationType.GET}),checkRBAC.handler(), DatasetExport);
router.post("/datasets/copy", setDataToRequestObject("api.datasets.copy"), onRequest({ entity: Entity.Management }), telemetryAuditStart({action: telemetryActions.copyDataset, operationType: OperationType.CREATE}), checkRBAC.handler(), DatasetCopy);
router.post("/connectors/list", setDataToRequestObject("api.connectors.list"), onRequest({ entity: Entity.Management }), telemetryAuditStart({action: telemetryActions.listConnectors, operationType: OperationType.GET}), checkRBAC.handler(), ConnectorsList);
router.get("/connectors/read/:id", setDataToRequestObject("api.connectors.read"), onRequest({entity: Entity.Management }), telemetryAuditStart({action: telemetryActions.readConnectors, operationType: OperationType.GET}), checkRBAC.handler(), ConnectorsRead);
router.post("/datasets/import", setDataToRequestObject("api.datasets.import"), onRequest({ entity: Entity.Management }), telemetryAuditStart({action: telemetryActions.importDataset, operationType: OperationType.CREATE}), checkRBAC.handler(), DatasetImport);
router.post("/connector/register", setDataToRequestObject("api.connector.register"), onRequest({ entity: Entity.Management }), telemetryAuditStart({action: telemetryActions.registerConnector, operationType: OperationType.CREATE}),checkRBAC.handler(), connectorRegisterController);
router.get("/connector/package/:file", setDataToRequestObject("api.connector.package"), connectorPackageController);
router.post("/datasets/alias", setDataToRequestObject("api.datasets.alias"), onRequest({ entity: Entity.Management }),telemetryAuditStart({action: telemetryActions.datasetAlias, operationType: OperationType.CREATE}), checkRBAC.handler(), datasetAlias);
router.post("/datasources/list", setDataToRequestObject("api.datasources.list"), onRequest({ entity: Entity.Management }),  telemetryAuditStart({action: telemetryActions.listDatasource, operationType: OperationType.CREATE}), checkRBAC.handler(), getDatasourceList);
router.post("/data/analyze/pii", setDataToRequestObject("api.data.analyze.pii"), onRequest({ entity: Entity.Management }), telemetryAuditStart({action: telemetryActions.dataAnalyzePii, operationType: OperationType.CREATE}), checkRBAC.handler(), dataAnalyzePII);
//Wrapper Service
router.post("/obsrv/data/sql-query", setDataToRequestObject("api.obsrv.data.sql-query"), onRequest({ entity: Entity.Data_out }), telemetryLogStart({action: telemetryActions.dataQuery, operationType: OperationType.CREATE}), checkRBAC.handler(), sqlQuery);
router.post("/data/metrics", setDataToRequestObject("api.data.metrics"), onRequest({ entity: Entity.Data_out }), telemetryAuditStart({action: telemetryActions.dataAnalyzePii, operationType: OperationType.CREATE}), checkRBAC.handler(), dataMetrics)
router.post("/dataset/metrics", setDataToRequestObject("api.dataset.metrics"), onRequest({ entity: Entity.Management }), telemetryAuditStart({action: telemetryActions.datasetMetrix, operationType: OperationType.CREATE}), checkRBAC.handler(), datasetMetrics);
//System API
router.post("/files/url-access",  setDataToRequestObject("api.files.generate.url"), onRequest({ entity: Entity.Management }), telemetryAuditStart({action: telemetryActions.generateURL, operationType: OperationType.GET}), GenerateSignedURL);
