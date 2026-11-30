# LocalNet testing

Read the public [LocalNet guide](https://github.com/Fairmint/canton-node-sdk/wiki/LocalNet-testing)
first.

**ENG-1635:** `@fairmint/canton-dev-tools@0.2.0+` owns LocalNet lifecycle, pins, and shared test
helpers. This repository does not ship LocalNet scripts or a `canton-localnet` binary.

- Commands: `npm run localnet:*` (wired to `canton-dev-tools`) or
  `npx @fairmint/canton-dev-tools <command>`
- Helpers: `@fairmint/canton-dev-tools/testing`
- Pins: `npx canton-dev-tools pins` or `LOCALNET_PINS` from `@fairmint/canton-dev-tools/localnet`
  (see [COMPATIBILITY.md](https://github.com/Fairmint/canton-dev-tools/blob/main/COMPATIBILITY.md)).
  Do not set `CANTON_LOCALNET_*` version overrides in this repo.

Domain integration tests under `test/integration/localnet/**` remain in this repo; only their
imports come from Dev Tools.
