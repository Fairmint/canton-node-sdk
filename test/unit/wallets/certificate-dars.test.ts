/** The LocalNet certificate suite's gate: where its DARs come from, when it may skip, and when it must fail. */
import path from 'node:path';

import {
  CERTIFICATE_DAR_PACKAGES,
  certificateDars,
  connectOrFail,
} from '../../integration/localnet/wallets/certificate-dars';

const DIR = '/dars-dir';

/** A file system holding a manifest for `packages`, with every listed DAR file present. */
function fileSystem(packages: readonly string[]): { exists: (file: string) => boolean; readText: () => string } {
  const manifest = { packages: packages.map((name) => ({ name, file: `${name}-0.0.1.dar` })) };
  const files = new Set([
    path.join(DIR, 'manifest.json'),
    ...packages.map((name) => path.join(DIR, 'dars', `${name}-0.0.1.dar`)),
  ]);
  return { exists: (file) => files.has(file), readText: () => JSON.stringify(manifest) };
}

describe('certificateDars', () => {
  const noPackage = (): undefined => undefined;

  it('lists the DAR files in upload order from FAIRMINT_DAML_DARS_DIR', () => {
    const found = certificateDars({
      env: { FAIRMINT_DAML_DARS_DIR: DIR },
      resolveManifest: noPackage,
      ...fileSystem([...CERTIFICATE_DAR_PACKAGES].reverse()),
    });
    expect(found).toEqual({
      files: CERTIFICATE_DAR_PACKAGES.map((name) => path.join(DIR, 'dars', `${name}-0.0.1.dar`)),
    });
  });

  it('falls back to the installed package', () => {
    const found = certificateDars({
      env: {},
      resolveManifest: () => path.join(DIR, 'manifest.json'),
      ...fileSystem(CERTIFICATE_DAR_PACKAGES),
    });
    expect('files' in found && found.files).toHaveLength(CERTIFICATE_DAR_PACKAGES.length);
  });

  it('skips with the reason when the DARs are missing and not required', () => {
    expect(certificateDars({ env: {}, resolveManifest: noPackage })).toEqual({
      missing: expect.stringContaining('FAIRMINT_DAML_DARS_DIR'),
    });
    expect(
      certificateDars({
        env: { FAIRMINT_DAML_DARS_DIR: DIR },
        resolveManifest: noPackage,
        ...fileSystem(CERTIFICATE_DAR_PACKAGES.slice(1)),
      })
    ).toEqual({ missing: `${CERTIFICATE_DAR_PACKAGES[0]} is not in ${DIR}` });
  });

  it('fails instead of skipping when REQUIRE_CERTIFICATE_DARS is set', () => {
    for (const value of ['1', 'true']) {
      expect(() => certificateDars({ env: { REQUIRE_CERTIFICATE_DARS: value }, resolveManifest: noPackage })).toThrow(
        'REQUIRE_CERTIFICATE_DARS is set, but the certificate DARs are missing'
      );
      expect(() =>
        certificateDars({
          env: { REQUIRE_CERTIFICATE_DARS: value, FAIRMINT_DAML_DARS_DIR: DIR },
          resolveManifest: noPackage,
          ...fileSystem(CERTIFICATE_DAR_PACKAGES.slice(0, 2)),
        })
      ).toThrow('is not in');
    }
    // Present DARs pass whatever the flag says.
    expect(
      certificateDars({
        env: { REQUIRE_CERTIFICATE_DARS: '1', FAIRMINT_DAML_DARS_DIR: DIR },
        resolveManifest: noPackage,
        ...fileSystem(CERTIFICATE_DAR_PACKAGES),
      })
    ).toHaveProperty('files');
  });
});

describe('connectOrFail', () => {
  it('returns the connection', async () => {
    await expect(connectOrFail(async () => 'client')).resolves.toBe('client');
  });

  it('fails, with the reason, when LocalNet cannot be reached', async () => {
    const failure = connectOrFail(async () => Promise.reject(new Error('connect ECONNREFUSED')));
    await expect(failure).rejects.toThrow('LocalNet is not reachable (connect ECONNREFUSED)');
    await expect(connectOrFail(async () => Promise.reject('refused'))).rejects.toThrow('not reachable (refused)');
  });
});
