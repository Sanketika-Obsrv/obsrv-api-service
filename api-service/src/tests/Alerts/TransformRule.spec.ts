import { expect } from "chai";
import { describe, it } from "mocha";
import { transformRule } from "../../services/managers/grafana/alert/helpers";

const query = [{ refId: "A", model: { expr: "druid_ingest_events_unparseable_total{dataSource=\"orders_events\"}" } }];
const rule = (metadata: Record<string, any> = {}) => ({
    name: "[DATASET][Orders]: Detected higher amount of unparseable data.",
    id: "alert-1",
    interval: "5m",
    category: "Querying",
    frequency: "5m",
    severity: "critical",
    description: "Unparseable data detected",
    metadata: { query, ...metadata }
});

describe("Grafana alert rule no-data and error states", () => {
    it("defaults no_data_state to OK so a metric that doesn't exist yet doesn't raise DatasourceNoData", async () => {
        const payload: any = await transformRule({ value: rule(), condition: "C", metadata: query, isGroup: false });
        expect(payload.grafana_alert.no_data_state).to.equal("OK");
    });

    it("keeps exec_err_state at Error so query failures still alert", async () => {
        const payload: any = await transformRule({ value: rule(), condition: "C", metadata: query, isGroup: false });
        expect(payload.grafana_alert.exec_err_state).to.equal("Error");
    });

    it("uses the states set on the rule's metadata", async () => {
        const payload: any = await transformRule({ value: rule({ no_data_state: "NoData", exec_err_state: "Alerting" }), condition: "C", metadata: query, isGroup: true });
        expect(payload.rules[0].grafana_alert.no_data_state).to.equal("NoData");
        expect(payload.rules[0].grafana_alert.exec_err_state).to.equal("Alerting");
    });
});
