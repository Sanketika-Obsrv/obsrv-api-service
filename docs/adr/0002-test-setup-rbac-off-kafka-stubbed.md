# 0002: Test setup: RBAC off and Kafka stubbed for the whole suite

- Status: Accepted
- Date: 2026-12-14
- Issue: Sanketika-Obsrv/issue-tracker#277

## Context

The api-service specs stub Sequelize models directly and call routes with chai-http. On `release-2.1.x` they returned 401 because RBAC defaults to on, and specs failed intermittently because of real Kafka connection attempts.

## Decision

### Load order
`.mocharc.js` requires `ts-node/register` and then `src/tests/testSetup.ts` before any spec. The setup can therefore import the real `.ts` modules and patch them before `app.ts` and `Config.ts` are first imported by a spec.

### RBAC off by default
Specs never send auth tokens, so `testSetup.ts` sets `is_rbac_enabled=false`. Production still defaults it to `"true"` in `Config.ts`.

Specs that test RBAC turn it on and use `src/tests/helpers/rbacTestHelper.ts`:
- `buildRbacToken()` signs a JWT with only a `sub` claim. Without a `roles` claim, `RBAC_middleware` sends it through `keycloakTokenVerify`, which looks the user up with `userService.getUser`. Mocking that call is enough: the token is decoded (`jwt.decode`), never verified, so the signing secret does not matter.
- `NO_ACCESS_ROLE` is a role name that does not exist in `userPermissions.json`, so it is denied every action, whichever API group the route belongs to. A real role such as `viewer` has `general_access` and would pass on list and read routes.

### Kafka stubbed for the whole suite
`kafkaConnection.send()` calls `connect()` lazily, and most callers (telemetry and audit dispatch) do not await it. With no broker, every test started a real connection attempt in the background. Its rejection could land at any later point and, because chai-http shares one HTTP agent across the suite, occasionally broke an unrelated test's response socket (`res` undefined in a `.end((err, res) => ...)` that never checks `err`).

`testSetup.ts` replaces `connect`, `send` and `isHealthy` with no-ops for the whole suite. Individual specs can still stub them further for their own assertions.

## Consequences
- Specs run without a broker and without tokens; RBAC behaviour is tested only where a spec opts in.
- A spec that needs real Kafka behaviour must stub or restore it itself.
