import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import ts from 'typescript';
import { bindDashboardService } from '../../../src/business/stable-service-settings';

const parse = (url: URL) => ts.createSourceFile(url.pathname, readFileSync(url, 'utf8'), ts.ScriptTarget.Latest, true);
const compile = (code: string) => new Script(ts.transpileModule(code, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText).runInThisContext();

function namedFunction(source: ts.SourceFile, name: string) {
  const node = source.statements.find(item => ts.isFunctionDeclaration(item) && item.name?.text === name);
  if (!node) throw Error('function_not_found: ' + name);
  return node.getText(source).replace(/^export /u, '');
}

export type EditableService = { name: string; durationMinutes: number; price: number | null; currency: string; active: boolean };

/** Exercises the actual closure inside the checked-in settings route, without booting the server. */
export function currentSettingsNormalizer(root = new URL('../../../server.ts', import.meta.url)) {
  const source = parse(root);
  let declaration: ts.VariableDeclaration | undefined;
  function find(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'setServices') declaration = node;
    ts.forEachChild(node, find);
  }
  find(source);
  if (!declaration) throw Error('settings_normalizer_not_found');
  return compile(`(body: Record<string, unknown>) => {
    const has = (key: string) => Object.prototype.hasOwnProperty.call(body, key);
    const payload: Record<string, unknown> = {};
    const ${declaration.getText(source)};
    setServices(['services'], 'services');
    return payload.services;
  }`) as (body: { services: unknown }) => EditableService[];
}

/** Exercises the exact dashboard services projection in normalizeBusiness. */
export function currentDashboardServices() {
  const source = parse(new URL('../../../src/services/api.ts', import.meta.url));
  let projection: ts.Expression | undefined;
  function find(node: ts.Node) {
    if (ts.isPropertyAssignment(node) && node.name.getText(source) === 'services' &&
        node.initializer.getText(source).startsWith('Array.isArray(item.services)')) projection = node.initializer;
    ts.forEachChild(node, find);
  }
  find(source);
  if (!projection) throw Error('dashboard_projection_not_found');
  return compile(`(bindDashboardService) => (item) => { ${namedFunction(source, 'stringValue')}; return ${projection.getText(source)}; }`)(bindDashboardService) as (item: { services: unknown }) => (EditableService & { id?: string; legacyName?: string })[];
}

/** Run the checked-in booking identity lookup with a scoped fixture config. */
export function bookingServiceIdentity() {
  const source = parse(new URL('../../../server.ts', import.meta.url));
  return compile(`(() => {
    const getBusinessIdFromConfig = config => config.businessId;
    ${namedFunction(source, 'getEligibleConfiguredBookingServices')}
    ${namedFunction(source, 'findCatalogServiceByIdentity')}
    ${namedFunction(source, 'sameCatalogService')}
    return { findCatalogServiceByIdentity, sameCatalogService };
  })()`) as {
    findCatalogServiceByIdentity(config: { businessId: number; services: readonly unknown[] },
      name: string, id?: string): { id: string | null; name: string; aliases: string[] } | null;
    sameCatalogService(a: object, b: object): boolean;
  };
}
