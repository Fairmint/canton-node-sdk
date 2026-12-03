# Package boundary (production vs CI-only)

This document describes what `@fairmint/canton-node-sdk` publishes to npm versus what stays
repository / CI-only. Repeatable enforcement lives in `npm run check:package-artifacts`
(`.github/workflows/package-artifacts.yml`).

## Production (published)

| Surface | Path / field | Notes |
| --- | --- | --- |
| Runtime SDK | `build/src/**` | Ledger / Validator / Scan clients and helpers from `src/` |
| Root entry | `exports` `.` → `build/src/index.js` | The Node SDK; every symbol consumers use is exported here |
| Browser-safe wallets entry | `exports` `./wallets` → `build/src/wallets/index.js` | CIP-0103 token actions; requires only dependency-free SDK files (checked) |
| Browser-safe external-parties entry | `exports` `./external-parties` → `build/src/external-parties/index.js` | The party directory for a key; requires only its own SDK files and `@fairmint/canton-protocol/party` (checked) |
| No deep paths | none under `exports` `./build/...` | Consumers import only `.`, `./wallets` and `./external-parties`; a deep `build/` import fails with `ERR_PACKAGE_PATH_NOT_EXPORTED` (checked) |
| Package metadata | `package.json`, `LICENSE`, `README.md` | Always included by npm |

LocalNet CLI and shared integration-test helpers are **not** published here. They live in
[`@fairmint/canton-dev-tools`](https://www.npmjs.com/package/@fairmint/canton-dev-tools)
(`0.2.0+`), including `scripts/localnet-cloud.sh` and `@fairmint/canton-dev-tools/testing`.

## CI-only / must not publish

| Surface | Why |
| --- | --- |
| `libs/**` (splice submodule) | OpenAPI specs / DAR test fixtures; huge; not runtime |
| `*.dar` | DAML archives are not Node runtime artifacts |
| `fixtures/**` | Test fixtures (none shipped today; guarded) |
| `test/**`, `build/test/**` | Unit / LocalNet integration tests |
| `scripts/**` | Codegen, release, lint tooling (LocalNet engine removed) |
| `bin/**` | No published CLI; use `@fairmint/canton-dev-tools` |
| `examples/**`, `build/examples/**` | Demo sources (see wiki / repo tree) |
| `build/scripts/**` | Compiled lint/codegen helpers |
| `node_modules/**`, crash dumps (`core*`) | Accidental local artifacts |

The `exports` map is generated from `src/` by `npm run exports:sync` (one entry per directory with an
`index.ts`, since `exports` finds no `index.js` by itself); a unit test fails while it is out of step.

`artifacts/npm-manifest.txt` lists every packed file (`.js` / `.d.ts` pairs collapsed, maps dropped).
`npm run check:package-artifacts` fails while it differs from the package; `npm run artifacts:manifest`
runs the same clean prepack and rewrites it. Commit it with any change to what ships.

`prepack` runs `clean` + `build:core` so a normal publish only emits `build/src/**`. The `files`
field is narrowed to `build/src/**` so a dirty workspace that still contains `build/test` cannot
leak compiled tests into the tarball.

## Related packages

- Canonical LocalNet owner: [`@fairmint/canton-dev-tools`](https://github.com/Fairmint/canton-dev-tools)
  ([COMPATIBILITY.md](https://github.com/Fairmint/canton-dev-tools/blob/main/COMPATIBILITY.md))
