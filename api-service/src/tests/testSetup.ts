// Mocha --require hook: RBAC off and Kafka stubbed for the whole suite. See docs/adr/0002-test-setup-rbac-off-kafka-stubbed.md.
process.env.is_rbac_enabled = "false";

import * as kafkaConnection from "../connections/kafkaConnection";
(kafkaConnection as any).connect = async () => true;
(kafkaConnection as any).send = async () => ({});
(kafkaConnection as any).isHealthy = async () => true;
