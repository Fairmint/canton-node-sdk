# canton-node-sdk

See [CLAUDE.md](CLAUDE.md), [README.md](README.md), and `.cursor/skills/localnet-testing/SKILL.md`.
`package.json` (`localnet:*` scripts) is the source of truth for LocalNet commands in this repo;
lifecycle is owned by `@fairmint/canton-dev-tools@0.2.0+`.

Run `npm run verify` before leaving draft; it runs what required CI runs (everything except LocalNet
integration tests and publishing).

## LocalNet ownership (ENG-1635)

**`@fairmint/canton-dev-tools` owns LocalNet** (CLI, pins, and shared test helpers). This SDK does
not ship a LocalNet engine or `canton-localnet` binary.

- Install pin: `devDependency` `@fairmint/canton-dev-tools@0.2.0` (exact).
- Repo scripts: `npm run localnet:*` → `canton-dev-tools <command>`.
- Integration helpers: import from `@fairmint/canton-dev-tools/testing`.
- Pins / auth defaults: `npx canton-dev-tools pins` (or `LOCALNET_PINS` from
  `@fairmint/canton-dev-tools/localnet`) and Dev Tools
  [COMPATIBILITY.md](https://github.com/Fairmint/canton-dev-tools/blob/main/COMPATIBILITY.md). Do
  not set `CANTON_LOCALNET_*` version overrides (Splice, PQS, protocol, cn-quickstart ref) here.
- Workspace TypeScript/Jest map `@fairmint/canton-node-sdk` to local `src/` so Dev Tools peer types
  match this checkout (`tsconfig.lint.json` paths, `jest.config.js` `moduleNameMapper`).

## Cursor Cloud specific instructions

Repo checks (`npm install`, `npm run fix`, `npm test`, `npm run build`) need no dashboard secrets.
`npm install` does not require `NPM_TOKEN` here (dependencies are public).

### Canton LocalNet on a cloud VM

LocalNet runs Canton Network Quickstart in Docker via `@fairmint/canton-dev-tools`.
`npm run localnet:start` (= `canton-dev-tools start`, infra-only + OAuth2 by default) is
self-provisioning on the cloud image: it `apt`-installs Docker, starts a `dockerd` (vfs storage
driver, iptables-legacy) via passwordless `sudo`, adds
`scan.localhost`/`sv.localhost`/`wallet.localhost` to `/etc/hosts`, writes cn-quickstart's
`.env.local` itself (no `make setup`, so no Java or Gradle) in the cn-quickstart checkout it fetches
at the pinned ref into `~/.cache/fairmint/canton-localnet/cn-quickstart-<ref>/quickstart`, brings up
the compose stack, and waits for the Validator, Scan, and Ledger JSON APIs.

Prerequisites (on demand — heavy, not in the dashboard update script):

```bash
git submodule update --init --depth 1 libs/splice   # OpenAPI specs + DAR test fixtures
npm install
npm run localnet:start       # first run ~10-15 min: image pulls + Splice DSO bootstrap
npm run localnet:readiness   # Keycloak/Validator/Scan/Ledger reachability (alias: smoke)
npm run localnet:teardown    # alias: stop
```

Verified ready endpoints: Ledger JSON API `http://localhost:3975/v2/version` (returned `3.5.4`),
Scan `http://scan.localhost:4000/api/scan/v0/dso-party-id` (returns the DSO party id), Validator
`http://localhost:3903/...` (200/401).

Known gotchas:

- **`nginx` left network-less after a failed start.** If `nginx`'s first start fails (e.g. a host
  port bind error), the container is created but never attached to the `quickstart` Docker network,
  then crash-loops with `host not found in upstream "splice"`. Fix: `sudo docker rm -f nginx` and
  re-run `npm run localnet:start` so it is recreated and attached.
- **Splice force-recreate can stall Scan readiness.** The SDK patches the Splice config
  (`enable-forced-acs-snapshots`) and force-recreates the running Splice, which disrupts `nginx`'s
  static upstream resolution and can make the Scan API miss its readiness window. Once the config is
  applied, set `CANTON_NODE_SDK_SPLICE_CONFIG_PENDING=false` in that cached quickstart's
  `.env.local` to skip the recreate on the next start.
- **Postgres 18 since Dev Tools `0.2.0`.** A machine that ran an older LocalNet must remove the old
  volumes once after teardown: `docker volume rm localnet_postgres localnet_domain-upgrade-dump`.

Do not commit the `libs/splice` submodule pointer changes produced by `submodule update`.
