#!/usr/bin/env node
// Fails if any package.json under the workspace root pins a dependency with a ^ or ~ prefix.
// Dependency-free (Node built-ins only), so it can run before `install`.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
const UNPINNED_PATTERN = /^[\^~]/;
const SKIPPED_DIRS = new Set(['node_modules', 'dist', '.tmp', '.git']);

/** Nearest ancestor whose package.json has a `workspaces` field, else the start directory. */
function findWorkspaceRoot(startDir) {
  let current = resolve(startDir);
  for (;;) {
    const manifest = join(current, 'package.json');
    if (existsSync(manifest) && JSON.parse(readFileSync(manifest, 'utf-8')).workspaces !== undefined) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) return resolve(startDir);
    current = parent;
  }
}

function findPackageJsonFiles(dir, files = []) {
  for (const entry of readdirSync(dir)) {
    if (SKIPPED_DIRS.has(entry)) continue;
    const fullPath = join(dir, entry);
    if (statSync(fullPath).isDirectory()) findPackageJsonFiles(fullPath, files);
    else if (entry === 'package.json') files.push(fullPath);
  }
  return files;
}

function checkPackageJson(filePath) {
  const pkg = JSON.parse(readFileSync(filePath, 'utf-8'));
  const issues = [];
  for (const field of DEPENDENCY_FIELDS) {
    for (const [name, version] of Object.entries(pkg[field] ?? {})) {
      if (UNPINNED_PATTERN.test(version)) issues.push({ file: filePath, field, name, version });
    }
  }
  return issues;
}

try {
  const rootDir = findWorkspaceRoot(process.cwd());
  const files = findPackageJsonFiles(rootDir);
  const issues = files.flatMap(checkPackageJson);
  if (issues.length > 0) {
    const lines = ['Found unpinned dependencies:', ''];
    for (const i of issues) lines.push(`  ${i.file}`, `    ${i.field}.${i.name}: "${i.version}"`, '');
    lines.push('All dependencies must use exact versions (no ^ or ~ prefixes).');
    lines.push('Fix by removing the ^ or ~ prefix from each version.');
    console.error(lines.join('\n'));
    process.exitCode = 1;
  } else {
    console.log(`Checked ${files.length} package.json file(s) under ${rootDir} - all dependencies are pinned.`);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
