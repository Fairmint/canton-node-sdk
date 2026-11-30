/**
 * Where the LocalNet certificate suite finds the equity certificate's DARs, which this repository does not ship, and
 * whether it may run without them.
 *
 * The DARs come from `FAIRMINT_DAML_DARS_DIR` (a directory with the `@fairmint/daml-dars` files: `manifest.json` and
 * `dars/`) or from that package when it is installed. Without them the suite is skipped, unless
 * `REQUIRE_CERTIFICATE_DARS=1` (the CI LocalNet job sets it), which turns the missing prerequisite into a failure.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

/** The DARs the certificate needs, in upload order (each DAR also carries its own dependencies). */
export const CERTIFICATE_DAR_PACKAGES = [
  'EquityCertificateShared',
  'fairmint-placeholder-splice-api-token-non-fungible-v1',
  'fairmint-placeholder-splice-api-credential-record-v1',
  'NftProfileUtils-v01',
  'EquityCertificateNft-v01',
] as const;

/** The `@fairmint/daml-dars` version whose files the suite was written against. */
export const CERTIFICATE_DARS_VERSION = '0.2.0';

interface DarManifest {
  readonly packages: ReadonlyArray<{ readonly name: string; readonly file: string }>;
}

/** What {@link certificateDars} reads; the defaults are the process environment and the file system. */
export interface CertificateDarsSources {
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** The installed package's `manifest.json` path, or undefined when the package is not installed. */
  readonly resolveManifest?: () => string | undefined;
  readonly exists?: (file: string) => boolean;
  readonly readText?: (file: string) => string;
}

export type CertificateDars = { readonly files: string[] } | { readonly missing: string };

function installedManifest(): string | undefined {
  try {
    return require.resolve('@fairmint/daml-dars/manifest.json');
  } catch {
    return undefined;
  }
}

/** The directory holding `manifest.json` and `dars/`, or undefined when neither the env var nor the package gives one. */
function darsDirectory(sources: Required<CertificateDarsSources>): string | undefined {
  const fromEnv = sources.env['FAIRMINT_DAML_DARS_DIR'];
  if (fromEnv !== undefined && fromEnv.length > 0) return fromEnv;
  const manifest = sources.resolveManifest();
  return manifest === undefined ? undefined : path.dirname(manifest);
}

function findDars(sources: Required<CertificateDarsSources>): CertificateDars {
  const dir = darsDirectory(sources);
  if (dir === undefined) {
    return { missing: `set FAIRMINT_DAML_DARS_DIR or install @fairmint/daml-dars >= ${CERTIFICATE_DARS_VERSION}` };
  }
  const manifestPath = path.join(dir, 'manifest.json');
  if (!sources.exists(manifestPath)) return { missing: `${manifestPath} does not exist` };
  const manifest = JSON.parse(sources.readText(manifestPath)) as DarManifest;
  const files: string[] = [];
  for (const name of CERTIFICATE_DAR_PACKAGES) {
    const entry = manifest.packages.find((candidate) => candidate.name === name);
    const file = entry === undefined ? undefined : path.join(dir, 'dars', entry.file);
    if (file === undefined || !sources.exists(file)) return { missing: `${name} is not in ${dir}` };
    files.push(file);
  }
  return { files };
}

/**
 * The DAR files of {@link CERTIFICATE_DAR_PACKAGES}, or why they cannot be used. Throws instead of answering `missing`
 * when `REQUIRE_CERTIFICATE_DARS` is `1` or `true`.
 */
export function certificateDars(sources: CertificateDarsSources = {}): CertificateDars {
  const resolved: Required<CertificateDarsSources> = {
    env: sources.env ?? process.env,
    resolveManifest: sources.resolveManifest ?? installedManifest,
    exists: sources.exists ?? existsSync,
    readText: sources.readText ?? ((file) => readFileSync(file, 'utf8')),
  };
  const found = findDars(resolved);
  const required = resolved.env['REQUIRE_CERTIFICATE_DARS'];
  if ('missing' in found && (required === '1' || required === 'true')) {
    throw new Error(`REQUIRE_CERTIFICATE_DARS is set, but the certificate DARs are missing: ${found.missing}`);
  }
  return found;
}

/**
 * Connects to LocalNet for a suite whose DARs are present. Their presence says the suite is meant to run, so an
 * unreachable LocalNet fails the suite (rethrown with the reason) instead of letting its tests pass without running.
 */
export async function connectOrFail<T>(connect: () => Promise<T>): Promise<T> {
  try {
    return await connect();
  } catch (error) {
    throw new Error(
      `The certificate DARs are present but LocalNet is not reachable (${error instanceof Error ? error.message : String(error)}). Start LocalNet (npm run localnet:start), or run without the certificate DARs to skip the suite.`
    );
  }
}
