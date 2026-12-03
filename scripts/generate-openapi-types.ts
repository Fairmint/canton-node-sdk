#!/usr/bin/env tsx

import { execSync } from 'child_process';
import * as fs from 'fs';
import { glob } from 'glob';
import * as path from 'path';

function ensureDirectoryExists(filePath: string): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function generateForFile(yamlPath: string): void {
  const relativePath = yamlPath.replace(/^libs\/splice\//, '').replace(/\.yaml$/, '.ts');
  const outputPath = path.join('src/generated', relativePath);
  ensureDirectoryExists(outputPath);

  execSync(`npx openapi-typescript "${yamlPath}" -o "${outputPath}"`, {
    stdio: 'inherit',
  });
}

/**
 * The Ledger JSON API specs under `libs/splice/canton/` are not generated: the SDK takes the Ledger JSON API 3.7 types
 * from `@canton-network/core-ledger-client-types` (see `src/clients/ledger-json-api/openapi.ts`).
 */
const IGNORED_SPECS = ['libs/splice/canton/**'];

function main(): void {
  const openapiUnderDir = glob.sync('libs/splice/**/openapi/**/*.yaml', {
    nodir: true,
    ignore: IGNORED_SPECS,
  });
  const openapiRootFiles = glob.sync('libs/splice/**/openapi.yaml', {
    nodir: true,
    ignore: IGNORED_SPECS,
  });

  // Merge and de-duplicate
  const allFiles = Array.from(new Set([...openapiUnderDir, ...openapiRootFiles]));

  if (allFiles.length === 0) {
    return;
  }

  // Generate types sequentially for clearer logs
  for (const file of allFiles) {
    generateForFile(file);
  }
}

main();
