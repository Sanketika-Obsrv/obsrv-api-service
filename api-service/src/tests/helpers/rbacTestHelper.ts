import jwt from "jsonwebtoken";

// Token and role for RBAC-enabled specs. See docs/adr/0002-test-setup-rbac-off-kafka-stubbed.md.
export const buildRbacToken = (): string => jwt.sign({ sub: "rbac-test-user" }, "test-secret");

export const NO_ACCESS_ROLE = "no_access_role";
