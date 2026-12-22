#!/usr/bin/env ts-node

import * as fs from 'fs';
import * as path from 'path';
import ts from 'typescript';

interface ClientConfig {
  name: string;
  clientFile: string;
  operationsDir: string;
  baseClass: string;
}

const CLIENTS: ClientConfig[] = [
  {
    name: 'ValidatorApiClient',
    clientFile: path.join(__dirname, '../src/clients/validator-api/ValidatorApiClient.generated.ts'),
    operationsDir: path.join(__dirname, '../src/clients/validator-api/operations/v0'),
    baseClass: 'BaseClient',
  },
  {
    name: 'LedgerJsonApiClient',
    clientFile: path.join(__dirname, '../src/clients/ledger-json-api/LedgerJsonApiClient.generated.ts'),
    operationsDir: path.join(__dirname, '../src/clients/ledger-json-api/operations/v2'),
    baseClass: 'BaseClient',
  },
  {
    name: 'ScanApiClient',
    clientFile: path.join(__dirname, '../src/clients/scan-api/ScanApiClient.generated.ts'),
    operationsDir: path.join(__dirname, '../src/clients/scan-api/operations/v0'),
    baseClass: 'BaseClient',
  },
];

function getAllTsFiles(dir: string): string[] {
  let results: string[] = [];
  const list = fs.readdirSync(dir);
  list.forEach((file) => {
    const filePath = path.join(dir, file);
    const stat = fs.statSync(filePath);
    if (stat.isDirectory()) {
      results = results.concat(getAllTsFiles(filePath));
    } else if (file.endsWith('.ts')) {
      results.push(filePath);
    }
  });
  return results;
}

type OperationInfo =
  | {
      kind: 'api';
      operationName: string;
      paramsType: string;
      responseType: string;
      methodName?: string | undefined;
      paramsOptional?: boolean | undefined;
      jsdoc?: string | undefined;
    }
  | {
      kind: 'ws';
      operationName: string;
      paramsType: string;
      requestType: string;
      messageType: string;
      jsdoc?: string | undefined;
    };

/** Extracts the JSDoc comment directly before an export declaration (only whitespace between them). */
function extractJsDoc(fileContent: string, operationName: string): string | undefined {
  const jsdocRegex = new RegExp(`(/\\*\\*(?:(?!\\*/).)*.?\\*/)\\s*\\nexport (?:const|class) ${operationName}\\b`, 's');
  const match = jsdocRegex.exec(fileContent);
  const jsdoc = match?.[1];

  if (jsdoc && jsdoc.startsWith('/**') && jsdoc.includes('*/')) {
    // The match must not have swallowed code.
    if (jsdoc.includes('z.string()') || jsdoc.includes('z.object(')) {
      return undefined;
    }
    return jsdoc;
  }
  return undefined;
}

function generateDescriptionFromName(operationName: string): string {
  const words = operationName
    .replace(/([A-Z])/g, ' $1')
    .trim()
    .toLowerCase()
    .split(' ');

  const prefix = words[0];
  const rest = words.slice(1).join(' ');

  if (prefix === 'get') return `Gets ${rest}`;
  if (prefix === 'list') return `Lists ${rest}`;
  if (prefix === 'create') return `Creates ${rest}`;
  if (prefix === 'delete') return `Deletes ${rest}`;
  if (prefix === 'update') return `Updates ${rest}`;
  if (prefix === 'submit') return `Submits ${rest}`;
  if (prefix === 'subscribe') return `Subscribes to ${rest}`;
  if (prefix === 'allocate') return `Allocates ${rest}`;
  if (prefix === 'lookup') return `Looks up ${rest}`;
  if (prefix === 'revoke') return `Revokes ${rest}`;
  if (prefix === 'grant') return `Grants ${rest}`;

  return (
    operationName.charAt(0).toUpperCase() +
    operationName
      .slice(1)
      .replace(/([A-Z])/g, ' $1')
      .trim()
  );
}

// Supports REST, WebSocket, and class-based operations.
function extractOperationInfos(fileContent: string): OperationInfo[] {
  const results: OperationInfo[] = [];

  const apiRegex = /export const (\w+)\s*=\s*create(?:Simple)?ApiOperation<\s*([^,]+),\s*([^>]+)\s*>/gs;
  for (const match of fileContent.matchAll(apiRegex)) {
    const operationName = match[1];
    const paramsType = match[2];
    const responseType = match[3];
    if (operationName && paramsType && responseType) {
      results.push({
        kind: 'api',
        operationName,
        paramsType: paramsType.trim(),
        responseType: responseType.trim(),
        jsdoc: extractJsDoc(fileContent, operationName),
      });
    }
  }

  results.push(...extractClassOperationInfos(fileContent));

  // WebSocket operations: generic arguments can nest angle brackets (e.g. z.infer<...>), which a regex cannot parse
  // reliably, so match only the operation name.
  const wsNameRegex = /export const (\w+)\s*=\s*createWebSocketOperation</s;
  const wsNameMatch = wsNameRegex.exec(fileContent);
  if (wsNameMatch?.[1]) {
    results.push({
      kind: 'ws',
      operationName: wsNameMatch[1],
      paramsType: 'unknown',
      requestType: 'unknown',
      messageType: 'unknown',
      jsdoc: extractJsDoc(fileContent, wsNameMatch[1]),
    });
  }

  return results;
}

/** Extract class operations with the TypeScript AST so generic/optional method signatures remain intact. */
function extractClassOperationInfos(fileContent: string): OperationInfo[] {
  const sourceFile = ts.createSourceFile('operation.ts', fileContent, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const results: OperationInfo[] = [];

  for (const statement of sourceFile.statements) {
    if (!ts.isClassDeclaration(statement) || !statement.name || !hasModifier(statement, ts.SyntaxKind.ExportKeyword)) {
      continue;
    }

    const method = statement.members.find(
      (member): member is ts.MethodDeclaration =>
        ts.isMethodDeclaration(member) &&
        ts.isIdentifier(member.name) &&
        (member.name.text === 'execute' || member.name.text === 'connect')
    );
    if (!method || !ts.isIdentifier(method.name)) continue;

    const apiOperationHeritage = statement.heritageClauses
      ?.flatMap((clause) => [...clause.types])
      .find((heritageType) => {
        const expressionParts = heritageType.expression.getText(sourceFile).split('.');
        return expressionParts[expressionParts.length - 1] === 'ApiOperation';
      });
    const [paramsTypeNode, responseTypeNode] = apiOperationHeritage?.typeArguments ?? [];
    const firstParameter = method.parameters[0];

    results.push({
      kind: 'api',
      operationName: statement.name.text,
      paramsType: paramsTypeNode?.getText(sourceFile) ?? 'unknown',
      responseType: responseTypeNode?.getText(sourceFile) ?? 'unknown',
      methodName: method.name.text,
      ...(firstParameter?.questionToken !== undefined || firstParameter?.initializer !== undefined
        ? { paramsOptional: true }
        : {}),
      jsdoc: extractJsDoc(fileContent, statement.name.text),
    });
  }

  return results;
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((modifier) => modifier.kind === kind) ?? false);
}

function relativeImportPath(from: string, to: string): string {
  let rel = path.relative(path.dirname(from), to).replace(/\\/g, '/');
  if (!rel.startsWith('.')) rel = `./${rel}`;
  return rel.replace(/\.ts$/, '');
}

function extractJsDocDescription(jsdoc: string | undefined): string | undefined {
  if (!jsdoc) return undefined;

  const content = jsdoc
    .replace(/^\/\*\*\s*/s, '')
    .replace(/\s*\*\/$/s, '')
    .split('\n')
    .map((line) => line.replace(/^\s*\*\s?/, ''))
    .join('\n')
    .trim();

  const firstParagraph = content.split(/\n\s*\n|\n\s*@/)[0];
  return firstParagraph?.trim();
}

/** Extract the text of a JSDoc `@deprecated` tag, collapsed to one line, so generated client methods carry it too. */
function extractJsDocDeprecation(jsdoc: string | undefined): string | undefined {
  if (!jsdoc) return undefined;
  const content = jsdoc
    .replace(/^\/\*\*\s*/s, '')
    .replace(/\s*\*\/$/s, '')
    .split('\n')
    .map((line) => line.replace(/^\s*\*\s?/, ''))
    .join('\n');
  const match = /@deprecated\b([\s\S]*?)(?=\n\s*@\w|$)/.exec(content);
  if (!match) return undefined;
  return match[1]?.replace(/\s+/g, ' ').trim() ?? '';
}

function generateMethodDeclarations(ops: Array<OperationInfo & { importPath: string }>): string {
  return ops
    .map((op) => {
      const methodName = operationNameToMethodName(op.operationName);
      const description = extractJsDocDescription(op.jsdoc) ?? generateDescriptionFromName(op.operationName);

      const deprecation = extractJsDocDeprecation(op.jsdoc);
      const jsdocComment =
        deprecation === undefined
          ? `  /** ${description} */`
          : `  /**\n   * ${description}\n   *\n   * @deprecated ${deprecation}\n   */`;

      if (op.kind === 'api') {
        const opMethodName = op.methodName ?? 'execute';
        const methodParamsType = `Parameters<InstanceType<typeof ${op.operationName}>['${opMethodName}']>[0]`;
        const methodOptionsType = `Parameters<InstanceType<typeof ${op.operationName}>['${opMethodName}']>[1]`;
        const methodReturnType = `ReturnType<InstanceType<typeof ${op.operationName}>['${opMethodName}']>`;
        if (op.paramsType === 'void') {
          return `${jsdocComment}\n  public ${methodName}!: (options?: ${methodOptionsType}) => ${methodReturnType};`;
        }
        if (op.paramsType !== 'unknown' && opMethodName === 'execute') {
          const optionalMarker = op.paramsOptional ? '?' : '';
          return `${jsdocComment}\n  public ${methodName}!: (params${optionalMarker}: ${methodParamsType}, options?: ${methodOptionsType}) => ${methodReturnType};`;
        }
        return `${jsdocComment}\n  public ${methodName}!: (params: ${methodParamsType}) => ${methodReturnType};`;
      }
      const paramsType = `Parameters<InstanceType<typeof ${op.operationName}>['subscribe']>[0]`;
      const messageType = `Parameters<Parameters<InstanceType<typeof ${op.operationName}>['subscribe']>[1]['onMessage']>[0]`;
      return `${jsdocComment}\n  public ${methodName}!: (params: ${paramsType}, handlers: WebSocketHandlers<${messageType}>) => Promise<WebSocketSubscription>;`;
    })
    .join('\n');
}

function generateMethodImplementations(ops: Array<OperationInfo & { importPath: string }>): string {
  return ops
    .map((op) => {
      const methodName = operationNameToMethodName(op.operationName);
      if (op.kind === 'api') {
        const opMethodName = op.methodName ?? 'execute';
        if (op.paramsType === 'void') {
          return `    this.${methodName} = (options) => new ${op.operationName}(this).${opMethodName}(undefined, options);`;
        }
        if (op.paramsType !== 'unknown' && opMethodName === 'execute') {
          return `    this.${methodName} = (params, options) => new ${op.operationName}(this).${opMethodName}(params, options);`;
        }
        return `    this.${methodName} = (params) => new ${op.operationName}(this).${opMethodName}(params);`;
      }
      return `    this.${methodName} = (params, handlers) => new ${op.operationName}(this).subscribe(params, handlers);`;
    })
    .join('\n');
}

function generateOperationImports(opFiles: Array<{ operationName: string; importPath: string }>): string {
  return opFiles.map((op) => `import { ${op.operationName} } from '${op.importPath}';`).join('\n');
}

function operationNameToMethodName(operationName: string): string {
  return operationName.charAt(0).toLowerCase() + operationName.slice(1);
}

function generateClientFile(clientConfig: ClientConfig): void {
  const { name, clientFile, operationsDir, baseClass } = clientConfig;

  const files = getAllTsFiles(operationsDir);

  const allOps = files
    .map((file) => {
      const content = fs.readFileSync(file, 'utf8');
      return {
        infos: extractOperationInfos(content),
        importPath: relativeImportPath(clientFile, file),
      };
    })
    .flatMap((item) => item.infos.map((info) => ({ ...info, importPath: item.importPath })));

  if (allOps.length === 0) {
    return;
  }

  const methodDecls = generateMethodDeclarations(allOps);
  const methodImpls = generateMethodImplementations(allOps);
  const opImports = generateOperationImports(allOps);

  const baseClassImport = baseClass === 'SimpleBaseClient' ? 'SimpleBaseClient' : 'BaseClient';
  const baseClassPath = baseClass === 'SimpleBaseClient' ? '../../core' : '../../core';

  const apiType =
    name === 'LedgerJsonApiClient'
      ? 'LEDGER_JSON_API'
      : name === 'ValidatorApiClient'
        ? 'VALIDATOR_API'
        : name === 'ScanApiClient'
          ? 'SCAN_API'
          : undefined;

  const needsWsImports = allOps.some((op) => op.kind === 'ws');
  const wsImports = needsWsImports ? `\nimport { WebSocketHandlers, WebSocketSubscription } from '../../core/ws';` : '';

  const content = `import { ${baseClassImport}, CantonRuntime } from '${baseClassPath}';
${opImports}
${wsImports}

/** Client for interacting with Canton's ${name.replace('Client', '')} */
export class ${name} extends ${baseClass} {
${methodDecls}

  constructor(runtime: CantonRuntime) {
    super('${apiType}', runtime);
    this.initializeMethods();
  }

  private initializeMethods(): void {
${methodImpls}
  }
}
`;

  fs.writeFileSync(clientFile, content);
}

function generateAllClients(): void {
  console.log('Generating all client files...');

  CLIENTS.forEach((clientConfig) => {
    try {
      generateClientFile(clientConfig);
    } catch (_error) {
      console.error(`Error generating ${clientConfig.name}:`, _error);
    }
  });

  console.log('Client generation complete');
}

if (require.main === module) {
  generateAllClients();
}
