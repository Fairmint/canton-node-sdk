/**
 * Ledger JSON API OpenAPI types (Canton 3.7), from Digital Asset's `@canton-network/core-ledger-client-types`.
 *
 * Type-only: nothing here loads the package at runtime. The package is ESM, so the import carries `resolution-mode:
 * 'import'`; without it, CommonJS consumers on `node16`/`nodenext` resolution get TS1541 when they check this package's
 * declarations.
 */
/* eslint-disable @typescript-eslint/naming-convention -- the openapi-typescript names (`paths`, `components`, `operations`) the SDK's operations import */
import type { v3_7 } from '@canton-network/core-ledger-client-types' with { 'resolution-mode': 'import' };

/** Ledger JSON API 3.7 paths. */
export type paths = v3_7.paths;
/** Ledger JSON API 3.7 components (schemas, responses, parameters). */
export type components = v3_7.components;
/** Ledger JSON API 3.7 operations. */
export type operations = v3_7.operations;
