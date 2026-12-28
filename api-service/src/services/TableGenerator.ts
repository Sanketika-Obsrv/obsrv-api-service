import _ from "lodash";
import { rawIngestionSpecDefaults } from "../configs/IngestionConfig";
import { datasetService } from "./DatasetService";

class BaseTableGenerator {

    /**
     * Method to flatten a json schema - extract all properties using jsonpath notation
     * 
     * @param dataSchema 
     * @returns properties Record<string, any>[]
     */
    flattenSchema = (dataSchema: Record<string, any>, type: string): Record<string, any>[] => {

        const properties: Record<string, any>[] = []
        const flatten = (schema: Record<string, any>, prev: string | undefined, prevExpr: string | undefined) => {
            _.mapKeys(schema, function (value, parentKey) {
                const newKey = (prev) ? type === "druid" ? _.join([prev, parentKey], ".") : _.replace(_.join([prev, parentKey], "_"), /\./g, "_") : parentKey;
                const newExpr = (prevExpr) ? _.join([prevExpr, ".['", parentKey, "']"], "") : _.join(["$.['", parentKey, "']"], "");
                switch (value["type"]) {
                    case "object":
                        flatten(_.get(value, "properties"), newKey, newExpr);
                        break;
                    case "array":
                        if (type === "druid" && _.get(value, "items.type") == "object" && _.get(value, "items.properties")) {
                            _.mapKeys(_.get(value, "items.properties"), function (value, childKey) {
                                const objChildKey = type === "druid" ? _.join([newKey, childKey], ".") : _.replace(_.join([prev, childKey], "_"), /\./g, "_")
                                properties.push(_.merge(_.pick(value, ["type", "arrival_format", "is_deleted"]), { expr: _.join([newExpr, "[*].['", childKey, "']"], ""), name: objChildKey, data_type: "array" }))
                            })
                        } else {
                            properties.push(_.merge(_.pick(value, ["arrival_format", "data_type", "is_deleted"]), { expr: newExpr + "[*]", name: newKey, type: _.get(value, "items.type") }))
                        }
                        break;
                    default:
                        properties.push(_.merge(_.pick(value, ["type", "arrival_format", "data_type", "is_deleted"]), { expr: newExpr, name: newKey }))
                }
            });
        }
        flatten(_.get(dataSchema, "properties"), undefined, undefined)
        return properties
    }

    /**
     * Get all fields of a dataset merging schema fields, transformations and denorm fields
     * 
     * @param data_schema 
     * @param transformations_config 
     * @param denorm_config 
     * @returns Promise<Record<string, any>[]>
     */
    getAllFields = async (dataset: Record<string, any>, type: string): Promise<Record<string, any>[]> => {

        const { data_schema, denorm_config, transformations_config } = dataset
        let dataFields = this.flattenSchema(data_schema, type);
        if (!_.isEmpty(denorm_config.denorm_fields)) {
            for (const denormField of denorm_config.denorm_fields) {
                const denormDataset: any = await datasetService.getDataset(denormField.dataset_id, ["data_schema"], true);
                const properties = this.flattenSchema(denormDataset.data_schema, type);
                const transformProps = _.map(properties, (prop) => {
                    _.set(prop, "name", _.join([denormField.denorm_out_field, prop.name], "."));
                    _.set(prop, "expr", _.replace(prop.expr, "$", "$." + `['${denormField.denorm_out_field}']`));
                    return prop;
                });
                dataFields.push(...transformProps);
            }
        }
        if (!_.isEmpty(transformations_config)) {
            const transformationFields = _.map(transformations_config, (tf) => ({
                expr: "$." + tf.field_key.split(".").map((fieldpart: string) => `['${fieldpart}']`).join("."),
                name: tf.field_key,
                data_type: tf.transformation_function.datatype,
                arrival_format: tf.transformation_function.datatype,
                type: tf.transformation_function.datatype
            }))
            const originalFields = _.differenceBy(dataFields, transformationFields, "name")
            dataFields = _.concat(originalFields, transformationFields)
        }
        dataFields.push(rawIngestionSpecDefaults.synctsField)
        _.remove(dataFields, { is_deleted: true }) // Delete all the excluded fields
        return dataFields;
    }

    getAllFieldsHudi = async (dataset: Record<string, any>, type: string): Promise<Record<string, any>[]> => {

        const { data_schema, denorm_config, transformations_config } = dataset
        let dataFields = this.flattenSchema(data_schema, type);
        if (!_.isEmpty(denorm_config.denorm_fields)) {
            for (const denormField of denorm_config.denorm_fields) {
                const denormDataset: any = await datasetService.getDataset(denormField.dataset_id, ["data_schema"], true);
                const properties = this.flattenSchema(denormDataset.data_schema, type);
                const transformProps = _.map(properties, (prop) => {
                    _.set(prop, "name", _.join([_.replace(denormField.denorm_out_field, /\./g, "_"), prop.name], "_"));
                    _.set(prop, "expr", _.replace(prop.expr, "$", "$." + denormField.denorm_out_field));
                    return prop;
                });
                dataFields.push(...transformProps);
            }
        }
        if (!_.isEmpty(transformations_config)) {
            const transformationFields = _.map(transformations_config, (tf) => ({
                expr: "$." + tf.field_key,
                name: _.replace(tf.field_key, /\./g, "_"),
                data_type: tf.transformation_function.datatype,
                arrival_format: tf.transformation_function.datatype,
                type: tf.transformation_function.datatype
            }))
            const originalFields = _.differenceBy(dataFields, transformationFields, "name")
            dataFields = _.concat(originalFields, transformationFields)
        }
        dataFields.push(rawIngestionSpecDefaults.hudiSynctsField)
        _.remove(dataFields, { is_deleted: true }) // Delete all the excluded fields
        return dataFields;
    }
}

class TableGenerator extends BaseTableGenerator {

    getDruidIngestionSpec = (dataset: Record<string, any>, allFields: Record<string, any>[], datasourceRef: string) => {

        const { dataset_config, router_config } = dataset
        const ingestionSpecDefaults = _.cloneDeep(rawIngestionSpecDefaults)
        return {
            "type": "kafka",
            "spec": {
                "dataSchema": {
                    "dataSource": datasourceRef,
                    "dimensionsSpec": { "dimensions": this.getDruidDimensions(allFields, this.getTimestampKey(dataset, "druid"), dataset_config.keys_config.partition_key) },
                    "timestampSpec": { "column": this.getTimestampKey(dataset, "druid"), "format": "auto" },
                    "metricsSpec": [],
                    "granularitySpec": ingestionSpecDefaults.granularitySpec
                },
                "tuningConfig": ingestionSpecDefaults.tuningConfig,
                "ioConfig": _.merge(ingestionSpecDefaults.ioConfig, {
                    "topic": router_config.topic,
                    "inputFormat": {
                        "flattenSpec": {
                            "fields": this.getDruidFlattenSpec(allFields)
                        }
                    }
                })
            }
        }
    }

    private getDruidDimensions = (allFields: Record<string, any>[], timestampKey: string, partitionKey: string | undefined) => {

        const dataFields = _.cloneDeep(allFields);
        if (partitionKey) { // Move the partition column to the top of the dimensions
            const partitionCol = _.remove(dataFields, { name: partitionKey })
            if (partitionCol && _.size(partitionCol) > 0) {
                dataFields.unshift(partitionCol[0])
            }
        }
        _.remove(dataFields, { name: timestampKey })
        return _.union(
            _.map(dataFields, (field) => {
                return {
                    "type": this.getDruidDimensionType(field.data_type),
                    "name": field.name
                }
            }),
            rawIngestionSpecDefaults.dimensions
        )
    }

    private getDruidDimensionType = (data_type: string): string => {
        switch (data_type) {
            case "number": return "double";
            case "integer": return "long";
            case "object": return "json";
            case "boolean": return "string";
            case "array": return "json";
            case "string": return "string";
            case "double": return "double";
            default: return "auto";
        }
    }

    private getDruidFlattenSpec = (fields: Record<string, any>) => {
        const allfields = _.map(fields, (field) => {
            return {
                type: "path",
                expr: field.expr,
                name: field.name
            }
        });
        return _.uniqBy([...allfields, ...rawIngestionSpecDefaults.flattenSpec], "name")
    }

    getHudiIngestionSpecForCreate = (dataset: Record<string, any>, allFields: Record<string, any>[], datasourceRef: string) => {

        const primaryKey = this.getPrimaryKey(dataset);
        const partitionKey = this.getHudiPartitionKey(dataset);
        const timestampKey = this.getTimestampKey(dataset, "datalake");
        return {
            dataset: dataset.dataset_id,
            schema: {
                table: _.includes(datasourceRef, "-")
                    ? _.replace(datasourceRef, /-/g, "_")
                    : datasourceRef,
                partitionColumn: partitionKey,
                timestampColumn: timestampKey,
                primaryKey: primaryKey,
                columnSpec: this.getHudiColumnSpec(allFields, primaryKey, partitionKey, timestampKey)
            },
            inputFormat: {
                type: "json",
                flattenSpec: {
                    fields: this.getHudiFields(allFields)
                }
            }
        }
    }

    getIcebergIngestionSpec = (dataset: Record<string, any>, allFields: Record<string, any>[], datasourceRef: string) => {

        // The business key is the console's Primary Key, not dedup_config.dedup_key:
        // the wizard writes keys_config.data_key and leaves dedup_key at its default,
        // so trusting dedup_key makes the writer reject every record.
        const businessKey = _.replace(_.get(dataset, "dataset_config.keys_config.data_key", ""), /\./g, "_");
        const keyIsAField = _.some(allFields, (field) => field.name === businessKey);
        const requested = _.get(dataset, "dataset_config.indexing_config.lakehouse_write_mode", "append");
        // Upsert needs a key that exists; without one the table would reject rows.
        const writeMode = requested === "upsert" && keyIsAField ? "upsert" : "append";
        return {
            table: _.replace(datasourceRef, /-/g, "_"),
            write_mode: writeMode,
            business_key: keyIsAField ? businessKey : "",
            accept_updates: keyIsAField,
            schema: {
                type: "struct",
                fields: this.getIcebergFields(allFields)
            }
        }
    }

    private getIcebergFields = (allFields: Record<string, any>[]): Record<string, any>[] => {

        // The writer owns the envelope and bookkeeping columns -- obsrv_syncts,
        // obsrv_sync_date, obsrv_business_key and the Kafka coordinates -- and
        // rejects a schema that declares them. obsrv_meta.* is read off the
        // envelope rather than stored, so drop both groups here.
        const reserved = ["obsrv_syncts", "obsrv_sync_date", "obsrv_business_key",
                          "obsrv_kafka_partition", "obsrv_kafka_offset"];
        const business = _.reject(_.cloneDeep(allFields), (field) =>
            _.startsWith(field.name, "obsrv_meta") || _.includes(reserved, field.name));

        // Iceberg requires every id in the schema to be unique, nested element ids
        // included, so both come from one counter rather than from the field name.
        const nextId = (() => { let id = 0; return () => ++id })();
        const columns = _.map(business, (field) => ({
            id: nextId(),
            name: field.name,
            required: false,
            type: null as any
        }));
        // Element ids come after the column ids. Adding a column shifts them, which is
        // harmless: these ids only build the schema the writer parses, and the writer
        // matches an existing table's columns by name, not by id.
        _.forEach(columns, (column, index) => {
            column.type = this.getIcebergColumnType(business[index], nextId);
        });
        // Every business column is optional. A missing value then lands as null
        // rather than rejecting the record, and a later column addition stays a
        // compatible change. Obsrv validates required-ness upstream.
        return columns;
    }

    private getIcebergColumnType = (field: Record<string, any>, nextId: () => number): any => {
        if (field.data_type === "array") {
            return { type: "list", "element-id": nextId(), element: "string", "element-required": false };
        }
        switch (field.arrival_format) {
            case "text":
                return "string";
            case "boolean":
                return "boolean";
            case "integer":
                return "int";
            case "number":
                switch (field.data_type) {
                    case "integer": return "int";
                    case "long":
                    case "epoch": return "long";
                    case "float": return "float";
                    case "bigdecimal": return "double";
                    default: return "double";
                }
            case "date":
                return "date";
            case "date-time":
                return "timestamptz";
            default:
                return "string";
        }
    }

    getHudiIngestionSpecForUpdate = (dataset: Record<string, any>, existingHudiSpec: Record<string, any>, allFields: Record<string, any>[], datasourceRef: string) => {

        const newHudiSpec = this.getHudiIngestionSpecForCreate(dataset, allFields, datasourceRef)

        const newColumnSpec = newHudiSpec.schema.columnSpec;
        const oldColumnSpec = existingHudiSpec.schema.columnSpec;
        let currIndex = _.get(_.maxBy(oldColumnSpec, "index"), "index") as unknown as number
        const newColumns = _.differenceBy(newColumnSpec, oldColumnSpec, "name");
        if (_.size(newColumns) > 0) {
            _.each(newColumns, (col) => {
                oldColumnSpec.push({
                    "type": col.type,
                    "name": col.name,
                    "index": ++currIndex
                })
            })
        }
        _.set(newHudiSpec, "schema.columnSpec", oldColumnSpec)
        return newHudiSpec;
    }

    // eslint-disable-next-line
    private getHudiColumnSpec = (allFields: Record<string, any>[], primaryKey: string, partitionKey: string, timestampKey: string): Record<string, any>[] => {

        const dataFields = _.cloneDeep(allFields);
        let index = 1;
        const transformFields = _.map(dataFields, (field) => {
            return {
                "type": this.getHudiColumnType(field),
                "name": field.name,
                "index": index++
            }
        })
        _.each(rawIngestionSpecDefaults.hudi_dimensions, (field) => {
            transformFields.push({
                "type": field.type,
                "name": field.name,
                "index": index++
            })
        })
        return transformFields;
    }

    private getHudiColumnType = (field: Record<string, any>): string => {
        if (field.data_type === "array" && field.arrival_format !== "array") {
            return "array";
        }
        if (field.data_type === "array" && field.arrival_format === "array") {
            switch (field.type) {
                case "string":
                    return "array<string>"
                case "number":
                    return "array<double>"
                case "integer":
                    return "array<int>"
                case "boolean":
                    return "array<boolean>"
                default:
                    return "array<object>"
            }
        }
        switch (field.arrival_format) {
            case "text":
                return "string"
            case "number":
                switch (field.data_type) {
                    case "integer":
                        return "int"
                    case "epoch":
                        return "epoch"
                    case "bigdecimal":
                        return "bigdecimal"
                    case "float":
                        return "float"
                    case "long":
                        return "long"
                    default:
                        return "double"
                }
            case "integer":
                return "int"
            case "boolean":
                return "boolean"
            default:
                return "string"
        }
    }

    private getHudiFields = (allFields: Record<string, any>[]): Record<string, any>[] => {

        const regexString = "[\\[\\]'\\*]";
        const regex = new RegExp(regexString, "g");
        return _.union(
            _.map(allFields, (field) => {
                return {
                    type: "path",
                    expr: _.replace(field.expr, regex, ""),
                    name: field.name
                }
            }),
            rawIngestionSpecDefaults.hudi_flattenSpec
        )
    }

    private getPrimaryKey = (dataset: Record<string, any>): string => {
        return _.replace(dataset.dataset_config.keys_config.data_key, /\./g, "_");
    }

    private getHudiPartitionKey = (dataset: Record<string, any>): string => {
        const partitionKey = dataset.dataset_config.keys_config.partition_key || dataset.dataset_config.keys_config.timestamp_key;
        return _.replace(partitionKey, /\./g, "_")
    }

    private getTimestampKey = (dataset: Record<string, any>, type: string): string => {
        const timestamp = dataset.dataset_config.keys_config.timestamp_key;
        if (type === "druid") {
            return timestamp;
        }
        return _.replace(timestamp, /\./g, "_");
    }
}

export const tableGenerator = new TableGenerator();