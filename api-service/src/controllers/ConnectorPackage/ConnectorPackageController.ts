import { Request, Response } from "express";
import { ResponseHandler } from "../../helpers/ResponseHandler";
import { config } from "../../configs/Config";
import { resolveConnectorPackage } from "./ConnectorPackageStore";

export const apiId = "api.connector.package";

// Serves a connector package stored by /connector/register, so command-api can download it.
// Answers only when connector_package_store is "local".
const connectorPackageController = (req: Request, res: Response) => {
    const fullPath = config.connector_package_store === "local" ? resolveConnectorPackage(req.params.file) : undefined;
    if (!fullPath) {
        return ResponseHandler.errorResponse({
            code: "CONNECTOR_PACKAGE_NOT_FOUND",
            message: "Connector package not found",
            statusCode: 404,
            errCode: "NOT_FOUND"
        }, req, res);
    }
    res.sendFile(fullPath);
};

export default connectorPackageController;
