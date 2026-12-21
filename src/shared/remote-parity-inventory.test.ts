import { deriveOperationRouteRows } from './annex-operation-binding';
/* structural ratchet must inspect the registered route table without starting Electron */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { readUnclassified, shrinkBaseline } from '../../scripts/update-remote-parity-baseline.cjs';
import baseline from './remote-parity-unclassified-baseline.json';
import { IPC } from './ipc-channels';
import { REMOTE_APP_SETTING_DEFINITIONS } from './remote-app-settings';
import { ATTR } from './telemetry/attributes';
import { MOBILE_COMMAND_TYPES } from './mobile-control';
import { REMOTE_APPROVAL_CLASSES, REMOTE_PARITY_INVENTORY, type ParityEntry } from './remote-parity-inventory';

const flatten = (value: unknown): string[] => typeof value === 'string' ? [value] : Object.values(value as Record<string, unknown>).flatMap(flatten);
const channels = new Set(flatten(IPC));
const parse = (file: string) => ts.createSourceFile(file, readFileSync(path.resolve(__dirname, file), 'utf8'), ts.ScriptTarget.Latest, true);
const server = parse('../main/services/annex-server.ts');
const routes: Array<{ method: string; pattern: RegExp }> = [];
function visit(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(server) === 'ANNEX_HTTP_ROUTE_TABLE' && node.initializer && ts.isArrayLiteralExpression(node.initializer)) {
    for (const row of node.initializer.elements) {
      if (ts.isSpreadElement(row) && ts.isCallExpression(row.expression)
        && row.expression.expression.getText(server) === 'deriveOperationRouteRows') {
        const [family, handler] = row.expression.arguments;
        if (!family || !ts.isStringLiteral(family) || !handler || !ts.isIdentifier(handler)
          || !server.statements.some(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === handler.text)) {
          throw new Error('Invalid derived operation route registration');
        }
        routes.push(...deriveOperationRouteRows(family.text, async () => {}));
        continue;
      }
      if (!ts.isObjectLiteralExpression(row)) continue;
      const properties = row.properties.filter(ts.isPropertyAssignment);
      const method = properties.find(p => p.name.getText(server) === 'method')?.initializer;
      const pattern = properties.find(p => p.name.getText(server) === 'pattern')?.initializer;
      if (method && ts.isStringLiteral(method) && pattern && ts.isRegularExpressionLiteral(pattern)) {
        const literal = pattern.getText(server), end = literal.lastIndexOf('/');
        routes.push({ method: method.text, pattern: new RegExp(literal.slice(1, end), literal.slice(end + 1)) });
      }
    }
  }
  ts.forEachChild(node, visit);
}
visit(server);
/** Message types handled by the /ws switch, and the fields of the /ws snapshot payload (spread helpers included). */
const socketTypes = new Set<string>();
const snapshotFields = new Set<string>();
const serverFunctions = new Map(server.statements.filter(ts.isFunctionDeclaration).map(node => [node.name?.getText(server), node]));
function each(node: ts.Node, visitor: (child: ts.Node) => void) {
  visitor(node);
  ts.forEachChild(node, child => each(child, visitor));
}
function fields(literal: ts.ObjectLiteralExpression) {
  for (const property of literal.properties) {
    if (!ts.isSpreadAssignment(property)) { if (property.name) snapshotFields.add(property.name.getText(server)); continue; }
    if (!ts.isCallExpression(property.expression)) continue;
    const helper = serverFunctions.get(property.expression.expression.getText(server));
    if (helper) each(helper, child => { if (ts.isReturnStatement(child) && child.expression && ts.isObjectLiteralExpression(child.expression)) fields(child.expression); });
  }
}
each(serverFunctions.get('handleWsMessage')!, node => {
  if (ts.isSwitchStatement(node) && node.expression.getText(server) === 'type') {
    for (const clause of node.caseBlock.clauses) if (ts.isCaseClause(clause) && ts.isStringLiteral(clause.expression)) socketTypes.add(clause.expression.text);
  }
});
each(serverFunctions.get('assembleSnapshot')!, node => {
  if (ts.isPropertyAssignment(node) && node.name.getText(server) === 'payload' && ts.isObjectLiteralExpression(node.initializer)) fields(node.initializer);
});
function problems(inventory: Readonly<Record<string, ParityEntry>>) {
  const issues: string[] = [];
  for (const channel of channels) if (!inventory[channel]) issues.push(`missing: ${channel}`);
  for (const [channel, row] of Object.entries(inventory)) {
    if (!channels.has(channel)) issues.push(`stale: ${channel}`);
    if (!row.reason.trim()) issues.push(`reason: ${channel}`);
    if (row.kind !== 'remote') continue;
    const equivalent = row.equivalent;
    if ('command' in equivalent) {
      if (!(MOBILE_COMMAND_TYPES as readonly string[]).includes(equivalent.command)) issues.push(`command: ${channel}`);
    } else if ('socket' in equivalent) {
      if (!socketTypes.has(equivalent.socket)) issues.push(`socket: ${channel}`);
    } else if ('snapshot' in equivalent) {
      if (!snapshotFields.has(equivalent.snapshot)) issues.push(`snapshot: ${channel}`);
    } else if (!routes.some(route => route.method === equivalent.route.method && route.pattern.test(equivalent.route.path))) issues.push(`route: ${channel}`);
  }
  return issues;
}
function unclassifiedProblems(inventory: Readonly<Record<string, ParityEntry>>, ceiling: readonly string[]) {
  const current = Object.entries(inventory).filter(([, row]) => row.kind === 'legacy-unclassified').map(([id]) => id);
  return current.filter(id => !ceiling.includes(id));
}

describe('remote parity inventory ratchet', () => {
  it('updates the baseline mechanically downward and refuses additions or malformed evidence', () => {
    const source = readFileSync(path.resolve(__dirname, 'remote-parity-inventory.ts'), 'utf8');
    const current = readUnclassified(source);
    expect(readUnclassified(source.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n'))).toEqual(current);
    expect(current).toEqual(Object.entries(REMOTE_PARITY_INVENTORY).filter(([, row]) => row.kind === 'legacy-unclassified').map(([id]) => id).sort());
    expect(shrinkBaseline({ version: 1, unclassified: ['a', 'b'] }, ['a'])).toEqual({ version: 1, unclassified: ['a'] });
    expect(() => shrinkBaseline({ version: 1, unclassified: ['a'] }, ['a', 'new'])).toThrow('Cannot increase');
    expect(() => shrinkBaseline({ version: 1, unclassified: ['a', 'a'] }, ['a'])).toThrow('malformed');
    expect(() => readUnclassified('const REMOTE_PARITY_INVENTORY = { ...other };')).toThrow('explicit review');
    expect(() => readUnclassified('const REMOTE_PARITY_INVENTORY = { "x": unknown };')).toThrow('Unknown inventory initializer');
  });
  it('permits reductions but no new or regressed unclassified channels', () => {
    expect(baseline.version).toBe(1);
    expect(new Set(baseline.unclassified).size).toBe(baseline.unclassified.length);
    expect(unclassifiedProblems(REMOTE_PARITY_INVENTORY, baseline.unclassified)).toEqual([]);
    const remaining = Object.values(REMOTE_PARITY_INVENTORY).filter(row => row.kind === 'legacy-unclassified').length;
    expect(remaining).toBeLessThanOrEqual(baseline.unclassified.length);
  });
  it('backs all 7 #4675 project write channels with registered routes, telemetry templates, and zero remaining unclassified project:* channels', () => {
    const expected: ReadonlyArray<[string, string, string, string]> = [
      [IPC.PROJECT.WRITE_LAUNCH_WRAPPER, 'POST', '/api/v1/projects/project/launch-wrapper', 'POST /api/v1/projects/:id/launch-wrapper'],
      [IPC.PROJECT.WRITE_MCP_CATALOG, 'POST', '/api/v1/projects/project/mcp-catalog', 'POST /api/v1/projects/:id/mcp-catalog'],
      [IPC.PROJECT.WRITE_DEFAULT_MCPS, 'POST', '/api/v1/projects/project/default-mcps', 'POST /api/v1/projects/:id/default-mcps'],
      [IPC.PROJECT.LINKS_APPLY, 'POST', '/api/v1/projects/links', 'POST /api/v1/projects/links'],
      [IPC.PROJECT.RESET_PROJECT, 'POST', '/api/v1/projects/project/reset', 'POST /api/v1/projects/:id/reset'],
      [IPC.PROJECT.IMPORT_RETIRE_REVIEW, 'POST', '/api/v1/projects/imports/retire-review', 'POST /api/v1/projects/imports/retire-review'],
      [IPC.PROJECT.IMPORT_RETIRE, 'POST', '/api/v1/projects/imports/retire', 'POST /api/v1/projects/imports/retire'],
      [IPC.ANNEX_CLIENT.PROJECT_CLUBHOUSE_FILES, 'GET', '/api/v1/projects/project/clubhouse-files', 'GET /api/v1/projects/:id/clubhouse-files'],
      [IPC.ANNEX_CLIENT.PROJECT_WRITE_LAUNCH_WRAPPER, 'POST', '/api/v1/projects/project/launch-wrapper', 'POST /api/v1/projects/:id/launch-wrapper'],
      [IPC.ANNEX_CLIENT.PROJECT_WRITE_MCP_CATALOG, 'POST', '/api/v1/projects/project/mcp-catalog', 'POST /api/v1/projects/:id/mcp-catalog'],
      [IPC.ANNEX_CLIENT.PROJECT_WRITE_DEFAULT_MCPS, 'POST', '/api/v1/projects/project/default-mcps', 'POST /api/v1/projects/:id/default-mcps'],
      [IPC.ANNEX_CLIENT.PROJECT_LINKS_APPLY, 'POST', '/api/v1/projects/links', 'POST /api/v1/projects/links'],
      [IPC.ANNEX_CLIENT.PROJECT_RESET, 'POST', '/api/v1/projects/project/reset', 'POST /api/v1/projects/:id/reset'],
      [IPC.ANNEX_CLIENT.PROJECT_IMPORT_RETIRE_REVIEW, 'POST', '/api/v1/projects/imports/retire-review', 'POST /api/v1/projects/imports/retire-review'],
      [IPC.ANNEX_CLIENT.PROJECT_IMPORT_RETIRE, 'POST', '/api/v1/projects/imports/retire', 'POST /api/v1/projects/imports/retire'],
    ];
    for (const [channel, method, routePath, template] of expected) {
      expect(REMOTE_PARITY_INVENTORY[channel], channel).toMatchObject({ kind: 'remote', equivalent: { route: { method, path: routePath } } });
      expect(ATTR.annexRoute(template as Parameters<typeof ATTR.annexRoute>[0]).value).toBe(template);
    }
    const remainingProject = Object.entries(REMOTE_PARITY_INVENTORY)
      .filter(([id, row]) => id.startsWith('project:') && row.kind === 'legacy-unclassified')
      .map(([id]) => id);
    expect(remainingProject).toEqual([]);
  });
  it('keeps managed, Dispatcher, connection and telemetry channels reviewed, with every open gap tracked (#4086)', () => {
    const rows = Object.entries(REMOTE_PARITY_INVENTORY).filter(([id]) => /^(managed|dispatcher|mcp-binding|telemetry-settings):/.test(id));
    expect(rows.length).toBeGreaterThan(100);
    expect(rows.filter(([, row]) => row.kind === 'legacy-unclassified' && !/#\d+/.test(row.reason)).map(([id]) => id)).toEqual([]);
  });
  it('rejects replacement debt even when the total count stays flat, and accepts a backfill', () => {
    const legacy: ParityEntry = { kind: 'legacy-unclassified', reason: 'test' };
    const classified: ParityEntry = { kind: 'n/a', reason: 'test' };
    expect(unclassifiedProblems({ old: classified }, ['old'])).toEqual([]);
    expect(unclassifiedProblems({ old: classified, new: legacy }, ['old'])).toEqual(['new']);
    expect(unclassifiedProblems({ reviewed: legacy }, [])).toEqual(['reviewed']);
  });
  it('classifies every current IPC channel, has no stale entries, and names registered remote equivalents', () => {
    expect(routes.length).toBeGreaterThan(100);
    expect(problems(REMOTE_PARITY_INVENTORY)).toEqual([]);
  });
  it('keeps reviewed gaps specific rather than resetting them to generic debt', () => {
    const prefixes = ['app:', 'project:', 'group-project:', 'annex:', 'annex-client:', 'legacy-defaults:', 'plugin:', 'log:', 'process:', 'marketplace:', 'canvas-cmd:', 'feedback:', 'goobers:'];
    for (const [channel, row] of Object.entries(REMOTE_PARITY_INVENTORY)) {
      if (!prefixes.some(prefix => channel.startsWith(prefix))) continue;
      expect(row.reason, channel).not.toBe('Existing channel awaiting area-specific parity review.');
    }
  });
  it('rejects missing/stale entries and nonexistent routes or commands', () => {
    const inventory = { ...REMOTE_PARITY_INVENTORY };
    delete inventory[IPC.AGENT.ANSWER_GRANT_REQUEST];
    inventory['removed:channel'] = { kind: 'legacy-unclassified', reason: 'stale' };
    inventory[IPC.CHAT.RESPOND_PERMISSION] = { kind: 'remote', reason: 'bad route', equivalent: { route: { method: 'POST', path: '/does-not-exist' } } };
    inventory[IPC.CHAT.ANSWER_QUESTION] = { kind: 'remote', reason: 'bad command', equivalent: { command: 'does.not.exist' as typeof MOBILE_COMMAND_TYPES[number] } };
    expect(problems(inventory)).toEqual(expect.arrayContaining([`missing: ${IPC.AGENT.ANSWER_GRANT_REQUEST}`, 'stale: removed:channel', `route: ${IPC.CHAT.RESPOND_PERMISSION}`, `command: ${IPC.CHAT.ANSWER_QUESTION}`]));
  });
  it('names only socket messages and snapshot fields the Annex server really has', () => {
    expect([...socketTypes]).toEqual(expect.arrayContaining(['pty:input', 'canvas:mutation']));
    expect([...snapshotFields]).toEqual(expect.arrayContaining(['pendingPermissions', 'finishedQuickAgents']));
    const inventory = { ...REMOTE_PARITY_INVENTORY };
    inventory[IPC.PTY.WRITE] = { kind: 'remote', reason: 'bad socket', equivalent: { socket: 'pty:write-binary' } };
    inventory[IPC.AGENT.LIST_PENDING_PERMISSIONS] = { kind: 'remote', reason: 'bad field', equivalent: { snapshot: 'savedGrants' } };
    expect(problems(inventory)).toHaveLength(2);
    expect(problems(inventory)).toEqual(expect.arrayContaining([`socket: ${IPC.PTY.WRITE}`, `snapshot: ${IPC.AGENT.LIST_PENDING_PERMISSIONS}`]));
  });
  it('gives every grant/approval class a remote answer command and projects every structured review', () => {
    const projection = parse('../main/services/mobile-grant-requests.ts');
    const fields = new Set<string>();
    function projected(node: ts.Node) {
      if (ts.isFunctionDeclaration(node) && node.name?.text === 'toMobileGrantRequest') {
        function collect(child: ts.Node) {
          if (ts.isPropertyAssignment(child)) fields.add(child.name.getText(projection));
          ts.forEachChild(child, collect);
        }
        collect(node);
      }
      ts.forEachChild(node, projected);
    }
    projected(projection);
    for (const row of Object.values(REMOTE_APPROVAL_CLASSES)) {
      const entry = REMOTE_PARITY_INVENTORY[row.channel];
      expect(entry).toMatchObject({ kind: 'remote', equivalent: { command: row.command } });
      expect(MOBILE_COMMAND_TYPES).toContain(row.command);
      if (row.projection) expect(fields.has(row.projection), row.projection).toBe(true);
    }
    // The Record's ApprovalClass type also forces new GrantRequest *Review fields,
    // grant kinds and helper kinds to acquire an answer classification at typecheck.
    expect(Object.keys(REMOTE_APPROVAL_CLASSES)).toHaveLength(14);
  });
});

it('backs both update-settings parity claims with catalog controls and bounded telemetry routes (#4269)', () => {
  for (const key of ['update.autoUpdate', 'update.previewChannel']) expect(REMOTE_APP_SETTING_DEFINITIONS.find(row => row.key === key)?.kind).toBe('boolean');
  for (const [channel, method] of [['app:get-update-settings', 'GET'], ['app:save-update-settings', 'PATCH']]) {
    expect(REMOTE_PARITY_INVENTORY[channel]).toMatchObject({ kind: 'remote', equivalent: { route: { method, path: '/api/v1/app/settings' } } });
  }
  expect(ATTR.annexRoute('GET /api/v1/app/settings').value).toBe('GET /api/v1/app/settings');
  expect(ATTR.annexRoute('PATCH /api/v1/app/settings').value).toBe('PATCH /api/v1/app/settings');
});

it('backs the #4666 read channels with registered host routes and telemetry templates', () => {
  const expected: ReadonlyArray<[string, string, string]> = [
    [IPC.AGENT.LIST_HELPERS, '/api/v1/projects/project/agents/agent/helpers', 'GET /api/v1/projects/:id/agents/:id/helpers'],
    [IPC.AGENT.GET_DISPOSE_CHECKS, '/api/v1/projects/project/agents/agent/dispose-checks', 'GET /api/v1/projects/:id/agents/:id/dispose-checks'],
    [IPC.AGENT.RESOLVE_HELPERS_FOR_DELETE, '/api/v1/projects/project/agents/agent/delete-helpers-preview', 'GET /api/v1/projects/:id/agents/:id/delete-helpers-preview'],
    [IPC.AGENT.RESOLVE_HELPER_ACCESS, '/api/v1/projects/project/agents/agent/helper-access', 'GET /api/v1/projects/:id/agents/:id/helper-access'],
    [IPC.AGENT.GET_GRANTS, '/api/v1/projects/project/agents/agent/grants', 'GET /api/v1/projects/:id/agents/:id/grants'],
    [IPC.AGENT.GET_GRANT_TOOLS, '/api/v1/app/grant-tools', 'GET /api/v1/app/grant-tools'],
    [IPC.AGENT.GET_BACKUP_INFO, '/api/v1/projects/project/agent-backup', 'GET /api/v1/projects/:id/agent-backup'],
  ];
  for (const [channel, routePath, template] of expected) {
    expect(REMOTE_PARITY_INVENTORY[channel], channel).toMatchObject({ kind: 'remote', equivalent: { route: { method: 'GET', path: routePath } } });
    expect(ATTR.annexRoute(template as Parameters<typeof ATTR.annexRoute>[0]).value).toBe(template);
  }
});

it('backs the #4666 write channels with registered host routes and telemetry templates', () => {
  const expected: ReadonlyArray<[string, string, string]> = [
    [IPC.AGENT.REMOVE_DISPOSED, '/api/v1/projects/project/agents/agent/remove-disposed', 'POST /api/v1/projects/:id/agents/:id/remove-disposed'],
    [IPC.AGENT.REMOVE_DISPOSED_MANY, '/api/v1/agents/remove-disposed', 'POST /api/v1/agents/remove-disposed'],
    [IPC.AGENT.TURN_OFF_ORCHESTRATION, '/api/v1/projects/project/agents/agent/turn-off-orchestration', 'POST /api/v1/projects/:id/agents/:id/turn-off-orchestration'],
    [IPC.AGENT.UPDATE_SESSION_NAME, '/api/v1/agents/agent/sessions/session/name', 'POST /api/v1/agents/:id/sessions/:id/name'],
    [IPC.AGENT.SET_GRANT, '/api/v1/projects/project/agents/agent/grants', 'POST /api/v1/projects/:id/agents/:id/grants'],
    [IPC.AGENT.RESET_GRANTS, '/api/v1/projects/project/agents/agent/grants/reset', 'POST /api/v1/projects/:id/agents/:id/grants/reset'],
    [IPC.AGENT.UNDO_GRANT_CHANGE, '/api/v1/projects/project/agents/agent/grants/undo', 'POST /api/v1/projects/:id/agents/:id/grants/undo'],
    [IPC.AGENT.RESTORE_FROM_BACKUP, '/api/v1/projects/project/agent-backup/restore', 'POST /api/v1/projects/:id/agent-backup/restore'],
  ];
  for (const [channel, routePath, template] of expected) {
    expect(REMOTE_PARITY_INVENTORY[channel], channel).toMatchObject({ kind: 'remote', equivalent: { route: { method: 'POST', path: routePath } } });
    expect(ATTR.annexRoute(template as Parameters<typeof ATTR.annexRoute>[0]).value).toBe(template);
  }
});

it('backs the #4140/#4674 logging and read-only app settings channels with registered routes and telemetry templates', () => {
  const expected: ReadonlyArray<[string, string, string, string]> = [
    [IPC.LOG.GET_LOG_SETTINGS, 'GET', '/api/v1/app/logging/settings', 'GET /api/v1/app/logging/settings'],
    [IPC.LOG.SAVE_LOG_SETTINGS, 'PATCH', '/api/v1/app/logging/settings', 'PATCH /api/v1/app/logging/settings'],
    [IPC.LOG.GET_LOG_NAMESPACES, 'GET', '/api/v1/app/logging/namespaces', 'GET /api/v1/app/logging/namespaces'],
    [IPC.APP.GET_THEME, 'GET', '/api/v1/app/theme', 'GET /api/v1/app/theme'],
    [IPC.APP.GET_ORCHESTRATOR_SETTINGS, 'GET', '/api/v1/app/orchestrators', 'GET /api/v1/app/orchestrators'],
    [IPC.APP.GET_HEADLESS_SETTINGS, 'GET', '/api/v1/app/headless-settings', 'GET /api/v1/app/headless-settings'],
    [IPC.APP.GET_ORCHESTRATION_SETTINGS, 'GET', '/api/v1/app/orchestration-settings', 'GET /api/v1/app/orchestration-settings'],
    [IPC.APP.GET_SESSION_SETTINGS, 'GET', '/api/v1/app/session-settings', 'GET /api/v1/app/session-settings'],
    [IPC.APP.GET_EXPERIMENTAL_SETTINGS, 'GET', '/api/v1/app/experimental-settings', 'GET /api/v1/app/experimental-settings'],
    [IPC.APP.IS_EXPERIMENTAL_SETTINGS_UNREADABLE, 'GET', '/api/v1/app/experimental-settings', 'GET /api/v1/app/experimental-settings'],
    [IPC.APP.GET_HELPER_ROUTING, 'GET', '/api/v1/mobile/helper-routing', 'GET /api/v1/mobile/helper-routing'],
    [IPC.APP.GET_USAGE_SUMMARY, 'GET', '/api/v1/app/usage-summary', 'GET /api/v1/app/usage-summary'],
    [IPC.APP.GET_UPDATE_STATUS, 'GET', '/api/v1/app/update-status', 'GET /api/v1/app/update-status'],
  ];
  for (const [channel, method, routePath, template] of expected) {
    expect(REMOTE_PARITY_INVENTORY[channel], channel).toMatchObject({ kind: 'remote', equivalent: { route: { method, path: routePath } } });
    expect(ATTR.annexRoute(template as Parameters<typeof ATTR.annexRoute>[0]).value).toBe(template);
  }
  for (const hostOnlyChannel of [IPC.APP.APPLY_UPDATE, IPC.APP.GET_LIVE_AGENTS_FOR_UPDATE, IPC.APP.RESOLVE_WORKING_AGENT]) {
    expect(REMOTE_PARITY_INVENTORY[hostOnlyChannel].kind, hostOnlyChannel).toBe('host-only');
  }
});

it('backs the #4140/#4674 app settings write channels and leaves zero unclassified app:* or log:* channels', () => {
  const expected: ReadonlyArray<[string, string, string, string]> = [
    [IPC.APP.SAVE_THEME, 'POST', '/api/v1/app/theme', 'POST /api/v1/app/theme'],
    [IPC.APP.SAVE_ORCHESTRATOR_SETTINGS, 'PATCH', '/api/v1/app/orchestrators', 'PATCH /api/v1/app/orchestrators'],
    [IPC.APP.SET_ORCHESTRATOR_HOOK_SERVER, 'POST', '/api/v1/app/orchestrators/hook-server', 'POST /api/v1/app/orchestrators/hook-server'],
    [IPC.APP.SAVE_HEADLESS_SETTINGS, 'PATCH', '/api/v1/app/headless-settings', 'PATCH /api/v1/app/headless-settings'],
    [IPC.APP.SET_DEFAULT_ACCESS, 'POST', '/api/v1/app/default-access', 'POST /api/v1/app/default-access'],
    [IPC.APP.SAVE_ORCHESTRATION_SETTINGS, 'PATCH', '/api/v1/app/orchestration-settings', 'PATCH /api/v1/app/orchestration-settings'],
    [IPC.APP.SAVE_SESSION_SETTINGS, 'PATCH', '/api/v1/app/session-settings', 'PATCH /api/v1/app/session-settings'],
    [IPC.APP.SAVE_EXPERIMENTAL_SETTINGS, 'PATCH', '/api/v1/app/settings', 'PATCH /api/v1/app/settings'],
  ];
  for (const [channel, method, routePath, template] of expected) {
    expect(REMOTE_PARITY_INVENTORY[channel], channel).toMatchObject({ kind: 'remote', equivalent: { route: { method, path: routePath } } });
    expect(ATTR.annexRoute(template as Parameters<typeof ATTR.annexRoute>[0]).value).toBe(template);
  }
  expect(ATTR.annexRoute('GET /api/v1/app/default-access').value).toBe('GET /api/v1/app/default-access');
  for (const key of [
    'experimental.chat',
    'experimental.richChatContent',
    'experimental.themeGradients',
    'experimental.newChrome',
    'experimental.goobers',
    'experimental.dispatcherDebug',
    'experimental.antigravityProvider',
    'experimental.voiceDispatcher',
    'experimental.voiceRemoteCalls',
    'experimental.voiceGroupCalls',
  ]) {
    expect(REMOTE_APP_SETTING_DEFINITIONS.find((row) => row.key === key)?.kind, key).toBe('boolean');
  }
  const remainingAppOrLog = Object.entries(REMOTE_PARITY_INVENTORY)
    .filter(([id, row]) => (id.startsWith('app:') || id.startsWith('log:')) && row.kind === 'legacy-unclassified')
    .map(([id]) => id);
  expect(remainingAppOrLog).toEqual([]);
});

it('backs all 5 #4674 feedback parity channels and leaves zero unclassified feedback:* channels', () => {
  const expected: ReadonlyArray<[string, string, string, string]> = [
    [IPC.FEEDBACK.GET_STATUS, 'GET', '/api/v1/app/feedback/status', 'GET /api/v1/app/feedback/status'],
    [IPC.FEEDBACK.CONNECT, 'POST', '/api/v1/app/feedback/connect', 'POST /api/v1/app/feedback/connect'],
    [IPC.FEEDBACK.DISCONNECT, 'POST', '/api/v1/app/feedback/disconnect', 'POST /api/v1/app/feedback/disconnect'],
    [IPC.FEEDBACK.RELEASE_HELD, 'POST', '/api/v1/app/feedback/held/release', 'POST /api/v1/app/feedback/held/release'],
    [IPC.FEEDBACK.CLEAR_HELD, 'POST', '/api/v1/app/feedback/held/clear', 'POST /api/v1/app/feedback/held/clear'],
    [IPC.ANNEX_CLIENT.APP_GET_FEEDBACK_STATUS, 'GET', '/api/v1/app/feedback/status', 'GET /api/v1/app/feedback/status'],
    [IPC.ANNEX_CLIENT.APP_CONNECT_FEEDBACK, 'POST', '/api/v1/app/feedback/connect', 'POST /api/v1/app/feedback/connect'],
    [IPC.ANNEX_CLIENT.APP_DISCONNECT_FEEDBACK, 'POST', '/api/v1/app/feedback/disconnect', 'POST /api/v1/app/feedback/disconnect'],
    [IPC.ANNEX_CLIENT.APP_RELEASE_HELD_FEEDBACK, 'POST', '/api/v1/app/feedback/held/release', 'POST /api/v1/app/feedback/held/release'],
    [IPC.ANNEX_CLIENT.APP_CLEAR_HELD_FEEDBACK, 'POST', '/api/v1/app/feedback/held/clear', 'POST /api/v1/app/feedback/held/clear'],
  ];
  for (const [channel, method, routePath, template] of expected) {
    expect(REMOTE_PARITY_INVENTORY[channel], channel).toMatchObject({ kind: 'remote', equivalent: { route: { method, path: routePath } } });
    expect(ATTR.annexRoute(template as Parameters<typeof ATTR.annexRoute>[0]).value).toBe(template);
  }
  const remainingFeedback = Object.entries(REMOTE_PARITY_INVENTORY)
    .filter(([id, row]) => id.startsWith('feedback:') && row.kind === 'legacy-unclassified')
    .map(([id]) => id);
  expect(remainingFeedback).toEqual([]);
  // annex.on and annex.reset remain full remote catalog controls backing annex:purge-server-config (#4674)
  expect(REMOTE_APP_SETTING_DEFINITIONS.find((row) => row.key === 'annex.on')?.kind).toBe('boolean');
  expect(REMOTE_APP_SETTING_DEFINITIONS.find((row) => row.key === 'annex.reset')?.kind).toBe('action');
  expect(REMOTE_PARITY_INVENTORY[IPC.ANNEX.PURGE_SERVER_CONFIG]).toMatchObject({
    kind: 'remote',
    equivalent: { route: { method: 'PATCH', path: '/api/v1/app/settings' } },
  });
});

it('backs all 6 #4667 legacy-defaults channels with registered routes and telemetry templates and leaves zero unclassified legacy-defaults:* channels', () => {
  const expected: ReadonlyArray<[string, string, string, string]> = [
    [IPC.LEGACY_DEFAULTS.DESCRIBE, 'GET', '/api/v1/projects/project/legacy-defaults', 'GET /api/v1/projects/:id/legacy-defaults'],
    [IPC.LEGACY_DEFAULTS.PREVIEW_IMPORT, 'GET', '/api/v1/projects/project/legacy-defaults/import-preview', 'GET /api/v1/projects/:id/legacy-defaults/import-preview'],
    [IPC.LEGACY_DEFAULTS.IMPORT, 'POST', '/api/v1/projects/project/legacy-defaults/import', 'POST /api/v1/projects/:id/legacy-defaults/import'],
    [IPC.LEGACY_DEFAULTS.PREVIEW_COPY, 'GET', '/api/v1/projects/project/agents/agent/legacy-defaults/copy-preview', 'GET /api/v1/projects/:id/agents/:id/legacy-defaults/copy-preview'],
    [IPC.LEGACY_DEFAULTS.COPY, 'POST', '/api/v1/projects/project/agents/agent/legacy-defaults/copy', 'POST /api/v1/projects/:id/agents/:id/legacy-defaults/copy'],
    [IPC.LEGACY_DEFAULTS.PREVIEW_COPY_NEW, 'GET', '/api/v1/projects/project/legacy-defaults/new-agent-copy-preview', 'GET /api/v1/projects/:id/legacy-defaults/new-agent-copy-preview'],
  ];
  for (const [channel, method, routePath, template] of expected) {
    expect(REMOTE_PARITY_INVENTORY[channel], channel).toMatchObject({ kind: 'remote', equivalent: { route: { method, path: routePath } } });
    expect(ATTR.annexRoute(template as Parameters<typeof ATTR.annexRoute>[0]).value).toBe(template);
  }
  const remainingLegacy = Object.entries(REMOTE_PARITY_INVENTORY)
    .filter(([id, row]) => id.startsWith('legacy-defaults:') && row.kind === 'legacy-unclassified')
    .map(([id]) => id);
  expect(remainingLegacy).toEqual([]);
});

it('classifies all 13 #4676 annex:* channels (3 remote, 10 host-only) with registered routes and telemetry templates', () => {
  const remoteExpected: ReadonlyArray<[string, string, string, string]> = [
    [IPC.ANNEX.GET_SETTINGS, 'GET', '/api/v1/annex/settings', 'GET /api/v1/annex/settings'],
    [IPC.ANNEX.LIST_NETWORK_MEMBERS, 'GET', '/api/v1/annex/network-members', 'GET /api/v1/annex/network-members'],
    [IPC.ANNEX.RENAME_DEVICE, 'POST', '/api/v1/annex/devices/rename', 'POST /api/v1/annex/devices/rename'],
    [IPC.ANNEX_CLIENT.ANNEX_GET_SETTINGS, 'GET', '/api/v1/annex/settings', 'GET /api/v1/annex/settings'],
    [IPC.ANNEX_CLIENT.ANNEX_LIST_NETWORK_MEMBERS, 'GET', '/api/v1/annex/network-members', 'GET /api/v1/annex/network-members'],
    [IPC.ANNEX_CLIENT.ANNEX_RENAME_DEVICE, 'POST', '/api/v1/annex/devices/rename', 'POST /api/v1/annex/devices/rename'],
  ];
  for (const [channel, method, routePath, template] of remoteExpected) {
    expect(REMOTE_PARITY_INVENTORY[channel], channel).toMatchObject({ kind: 'remote', equivalent: { route: { method, path: routePath } } });
    expect(ATTR.annexRoute(template as Parameters<typeof ATTR.annexRoute>[0]).value).toBe(template);
  }
  const hostOnlyExpected = [
    IPC.ANNEX.SAVE_SETTINGS,
    IPC.ANNEX.GET_STATUS,
    IPC.ANNEX.LIST_PEERS,
    IPC.ANNEX.REMOVE_PEER,
    IPC.ANNEX.REMOVE_ALL_PEERS,
    IPC.ANNEX.LIST_DEVICES,
    IPC.ANNEX.REMOVE_DEVICE,
    IPC.ANNEX.NOTIFY_PAUSE,
    IPC.ANNEX.DISCONNECT_CONTROLLER,
    IPC.ANNEX.DISABLE_AND_DISCONNECT,
  ];
  for (const channel of hostOnlyExpected) {
    expect(REMOTE_PARITY_INVENTORY[channel].kind, channel).toBe('host-only');
  }
  const remainingAnnex = Object.entries(REMOTE_PARITY_INVENTORY)
    .filter(([id, row]) => id.startsWith('annex:') && row.kind === 'legacy-unclassified')
    .map(([id]) => id);
  expect(remainingAnnex).toEqual([]);
});

it('backs the #4662 read-only managed-library and project inventory channels with registered host routes and telemetry templates', () => {
  const expected: ReadonlyArray<[string, string, string, string]> = [
    [IPC.MANAGED.LIST_PARTS, 'GET', '/api/v1/app/managed-library/parts', 'GET /api/v1/app/managed-library/parts'],
    [IPC.MANAGED.GET_PART, 'GET', '/api/v1/app/managed-library/parts/part', 'GET /api/v1/app/managed-library/parts/:id'],
    [IPC.MANAGED.CONSUMERS, 'GET', '/api/v1/app/managed-library/parts/part/consumers', 'GET /api/v1/app/managed-library/parts/:id/consumers'],
    [IPC.MANAGED.MODEL_EFFORTS, 'GET', '/api/v1/app/managed-library/model-efforts', 'GET /api/v1/app/managed-library/model-efforts'],
    [IPC.MANAGED.PROJECT_TEMPLATES, 'GET', '/api/v1/app/managed-library/project-templates', 'GET /api/v1/app/managed-library/project-templates'],
    [IPC.MANAGED.PROJECT_GIT_EXCLUDES, 'GET', '/api/v1/projects/project/managed/git-excludes', 'GET /api/v1/projects/:id/managed/git-excludes'],
    [IPC.MANAGED.PROJECT_PARTS, 'GET', '/api/v1/projects/project/managed/parts', 'GET /api/v1/projects/:id/managed/parts'],
    [IPC.MANAGED.PREVIEW_DRAFT, 'POST', '/api/v1/projects/project/managed/preview-draft', 'POST /api/v1/projects/:id/managed/preview-draft'],
    [IPC.MANAGED.PREVIEW, 'POST', '/api/v1/projects/project/agents/agent/managed/preview', 'POST /api/v1/projects/:id/agents/:id/managed/preview'],
    [IPC.MANAGED.PREVIEW_UNMANAGE, 'GET', '/api/v1/projects/project/agents/agent/managed/preview-unmanage', 'GET /api/v1/projects/:id/agents/:id/managed/preview-unmanage'],
    [IPC.MANAGED.PREVIEW_CONVERT, 'GET', '/api/v1/projects/project/agents/agent/managed/preview-convert', 'GET /api/v1/projects/:id/agents/:id/managed/preview-convert'],
    [IPC.MANAGED.PERSONA_COPIES, 'GET', '/api/v1/projects/project/agents/agent/managed/persona-copies', 'GET /api/v1/projects/:id/agents/:id/managed/persona-copies'],
  ];
  for (const [channel, method, routePath, template] of expected) {
    expect(REMOTE_PARITY_INVENTORY[channel], channel).toMatchObject({ kind: 'remote', equivalent: { route: { method, path: routePath } } });
    expect(ATTR.annexRoute(template as Parameters<typeof ATTR.annexRoute>[0]).value).toBe(template);
  }
});

it('backs the #4662 managed-library and template write channels with registered host routes and telemetry templates', () => {
  const expected: ReadonlyArray<[string, string, string, string]> = [
    [IPC.MANAGED.CREATE_PART, 'POST', '/api/v1/app/managed-library/parts', 'POST /api/v1/app/managed-library/parts'],
    [IPC.MANAGED.UPDATE_PART, 'PATCH', '/api/v1/app/managed-library/parts/part', 'PATCH /api/v1/app/managed-library/parts/:id'],
    [IPC.MANAGED.FORK_PART, 'POST', '/api/v1/app/managed-library/parts/part/fork', 'POST /api/v1/app/managed-library/parts/:id/fork'],
    [IPC.MANAGED.DELETE_PART, 'POST', '/api/v1/app/managed-library/parts/part/delete', 'POST /api/v1/app/managed-library/parts/:id/delete'],
    [IPC.MANAGED.RESTORE_PART_REVISION, 'POST', '/api/v1/app/managed-library/parts/part/restore-revision', 'POST /api/v1/app/managed-library/parts/:id/restore-revision'],
    [IPC.MANAGED.DELETE_TEMPLATE, 'DELETE', '/api/v1/app/managed-library/templates/template', 'DELETE /api/v1/app/managed-library/templates/:id'],
    [IPC.MANAGED.TEMPLATE_FROM_AGENT, 'POST', '/api/v1/projects/project/agents/agent/managed/template-from-agent', 'POST /api/v1/projects/:id/agents/:id/managed/template-from-agent'],
  ];
  for (const [channel, method, routePath, template] of expected) {
    expect(REMOTE_PARITY_INVENTORY[channel], channel).toMatchObject({ kind: 'remote', equivalent: { route: { method, path: routePath } } });
    expect(ATTR.annexRoute(template as Parameters<typeof ATTR.annexRoute>[0]).value).toBe(template);
  }
});

it('backs the #4662 managed agent creation, switching and settings write channels with registered host routes and telemetry templates', () => {
  const expected: ReadonlyArray<[string, string, string, string]> = [
    [IPC.MANAGED.CREATE_AGENT, 'POST', '/api/v1/projects/project/managed/agents', 'POST /api/v1/projects/:id/managed/agents'],
    [IPC.MANAGED.CONVERT_AGENT, 'POST', '/api/v1/projects/project/agents/agent/managed/convert', 'POST /api/v1/projects/:id/agents/:id/managed/convert'],
    [IPC.MANAGED.UNMANAGE, 'POST', '/api/v1/projects/project/agents/agent/managed/unmanage', 'POST /api/v1/projects/:id/agents/:id/managed/unmanage'],
    [IPC.MANAGED.APPLY_SETTINGS, 'POST', '/api/v1/projects/project/agents/agent/managed/settings', 'POST /api/v1/projects/:id/agents/:id/managed/settings'],
    [IPC.MANAGED.SET_CLUBHOUSE_FEATURES, 'PATCH', '/api/v1/projects/project/agents/agent/managed/clubhouse-features', 'PATCH /api/v1/projects/:id/agents/:id/managed/clubhouse-features'],
    [IPC.MANAGED.REMOVE_PERSONA_COPIES, 'POST', '/api/v1/projects/project/agents/agent/managed/persona-copies/remove', 'POST /api/v1/projects/:id/agents/:id/managed/persona-copies/remove'],
  ];
  for (const [channel, method, routePath, template] of expected) {
    expect(REMOTE_PARITY_INVENTORY[channel], channel).toMatchObject({ kind: 'remote', equivalent: { route: { method, path: routePath } } });
    expect(ATTR.annexRoute(template as Parameters<typeof ATTR.annexRoute>[0]).value).toBe(template);
  }
});

it('backs the #4662 repository parts and templates review/import channels with registered host routes, telemetry templates, and zero remaining unclassified managed channels', () => {
  const expected: ReadonlyArray<[string, string, string, string]> = [
    [IPC.MANAGED.REVIEW_PROJECT_PART, 'POST', '/api/v1/projects/project/managed/parts/review', 'POST /api/v1/projects/:id/managed/parts/review'],
    [IPC.MANAGED.ADD_PROJECT_PART, 'POST', '/api/v1/projects/project/managed/parts/add', 'POST /api/v1/projects/:id/managed/parts/add'],
    [IPC.MANAGED.UPDATE_PROJECT_PART, 'POST', '/api/v1/projects/project/managed/parts/part/update', 'POST /api/v1/projects/:id/managed/parts/:id/update'],
    [IPC.MANAGED.KEEP_PROJECT_PART, 'POST', '/api/v1/projects/project/managed/parts/part/keep', 'POST /api/v1/projects/:id/managed/parts/:id/keep'],
    [IPC.MANAGED.REVIEW_PROJECT_TEMPLATE, 'POST', '/api/v1/projects/project/managed/templates/review', 'POST /api/v1/projects/:id/managed/templates/review'],
    [IPC.MANAGED.ADD_PROJECT_TEMPLATE, 'POST', '/api/v1/projects/project/managed/templates/add', 'POST /api/v1/projects/:id/managed/templates/add'],
    [IPC.MANAGED.UPDATE_PROJECT_TEMPLATE, 'POST', '/api/v1/projects/project/managed/templates/template/update', 'POST /api/v1/projects/:id/managed/templates/:id/update'],
    [IPC.MANAGED.KEEP_PROJECT_TEMPLATE, 'POST', '/api/v1/projects/project/managed/templates/template/keep', 'POST /api/v1/projects/:id/managed/templates/:id/keep'],
  ];
  for (const [channel, method, routePath, template] of expected) {
    expect(REMOTE_PARITY_INVENTORY[channel], channel).toMatchObject({ kind: 'remote', equivalent: { route: { method, path: routePath } } });
    expect(ATTR.annexRoute(template as Parameters<typeof ATTR.annexRoute>[0]).value).toBe(template);
  }
  const remainingManaged = Object.entries(REMOTE_PARITY_INVENTORY)
    .filter(([id, row]) => id.startsWith('managed:') && row.kind === 'legacy-unclassified')
    .map(([id]) => id);
  expect(remainingManaged).toEqual([]);
});

it('backs all 22 #4664 connection management and canvas navigation channels with registered routes and telemetry templates and leaves zero unclassified channels', () => {
  const expected: ReadonlyArray<[string, string, string, string]> = [
    [IPC.MCP_BINDING.GET_BINDINGS, 'GET', '/api/v1/connections/bindings', 'GET /api/v1/connections/bindings'],
    [IPC.MCP_BINDING.GET_TOOL_CONNECTIONS, 'GET', '/api/v1/connections/tool-connections', 'GET /api/v1/connections/tool-connections'],
    [IPC.MCP_BINDING.GET_DISPATCHER_LINKS, 'GET', '/api/v1/connections/dispatcher-links', 'GET /api/v1/connections/dispatcher-links'],
    [IPC.MCP_BINDING.GET_CONNECTION_SOURCES, 'GET', '/api/v1/connections/sources', 'GET /api/v1/connections/sources'],
    [IPC.MCP_BINDING.LIST_CARD_TARGETS, 'GET', '/api/v1/connections/card-targets', 'GET /api/v1/connections/card-targets'],
    [IPC.CANVAS_CMD.GET_TARGET_CANVASES, 'GET', '/api/v1/connections/canvas-targets', 'GET /api/v1/connections/canvas-targets'],
    [IPC.CANVAS_CMD.READ_FOR_NAVIGATION, 'GET', '/api/v1/connections/canvas-navigation', 'GET /api/v1/connections/canvas-navigation'],
    [IPC.CANVAS_CMD.RESOLVE_AGENT_TARGET, 'GET', '/api/v1/connections/agent-target', 'GET /api/v1/connections/agent-target'],
    [IPC.MCP_BINDING.GET_CONNECTION_GUIDANCE, 'GET', '/api/v1/connections/guidance', 'GET /api/v1/connections/guidance'],
    [IPC.MCP_BINDING.GET_CONNECTION_TOOL_CATALOG, 'GET', '/api/v1/connections/guidance/tool-catalog', 'GET /api/v1/connections/guidance/tool-catalog'],
    [IPC.MCP_BINDING.PREVIEW_CONNECTION_GUIDANCE, 'POST', '/api/v1/connections/guidance/preview', 'POST /api/v1/connections/guidance/preview'],
    [IPC.MCP_BINDING.SAVE_CONNECTION_GUIDANCE, 'POST', '/api/v1/connections/guidance', 'POST /api/v1/connections/guidance'],
    [IPC.MCP_BINDING.SET_INSTRUCTIONS, 'POST', '/api/v1/connections/instructions', 'POST /api/v1/connections/instructions'],
    [IPC.MCP_BINDING.ADD_CARD_CONNECTION, 'POST', '/api/v1/connections/card', 'POST /api/v1/connections/card'],
    [IPC.MCP_BINDING.MAKE_TWO_WAY, 'POST', '/api/v1/connections/make-two-way', 'POST /api/v1/connections/make-two-way'],
    [IPC.MCP_BINDING.SET_DISABLED_TOOLS, 'POST', '/api/v1/connections/disabled-tools', 'POST /api/v1/connections/disabled-tools'],
    [IPC.MCP_BINDING.SET_LOCAL_WAKE, 'POST', '/api/v1/connections/local-wake', 'POST /api/v1/connections/local-wake'],
    [IPC.MCP_BINDING.REMOVE_CONNECTION_SOURCE, 'POST', '/api/v1/connections/sources/remove', 'POST /api/v1/connections/sources/remove'],
    [IPC.MCP_BINDING.SET_TOOLS_ACROSS_MACHINES, 'POST', '/api/v1/connections/remote-tools', 'POST /api/v1/connections/remote-tools'],
    [IPC.MCP_BINDING.REMOVE_REMOTE_SOURCE, 'POST', '/api/v1/connections/remote-sources/remove', 'POST /api/v1/connections/remote-sources/remove'],
    [IPC.MCP_BINDING.BIND, 'POST', '/api/v1/connections/bind', 'POST /api/v1/connections/bind'],
    [IPC.MCP_BINDING.UNBIND, 'POST', '/api/v1/connections/unbind', 'POST /api/v1/connections/unbind'],
  ];
  for (const [channel, method, routePath, template] of expected) {
    expect(REMOTE_PARITY_INVENTORY[channel], channel).toMatchObject({ kind: 'remote', equivalent: { route: { method, path: routePath } } });
    expect(ATTR.annexRoute(template as Parameters<typeof ATTR.annexRoute>[0]).value).toBe(template);
  }
  const remainingConnections = Object.entries(REMOTE_PARITY_INVENTORY)
    .filter(([id, row]) => (id.startsWith('canvas-cmd:') || id.startsWith('mcp-binding:')) && row.kind === 'legacy-unclassified')
    .map(([id]) => id);
  expect(remainingConnections).toEqual([]);
});

it('backs the 8 remaining #4663 dispatcher parity channels with registered routes and telemetry templates and leaves zero unclassified dispatcher:* channels', () => {
  const expected: ReadonlyArray<[string, string, string, string]> = [
    [IPC.DISPATCHER.LIST_CONNECTABLE_AGENTS, 'GET', '/api/v1/dispatcher/connectable-agents', 'GET /api/v1/dispatcher/connectable-agents'],
    [IPC.DISPATCHER.GET_AGENT_CARD, 'GET', '/api/v1/dispatcher/agent-cards/agent', 'GET /api/v1/dispatcher/agent-cards/:id'],
    [IPC.DISPATCHER.SAVE_AGENT_CARD, 'PATCH', '/api/v1/dispatcher/agent-cards/agent', 'PATCH /api/v1/dispatcher/agent-cards/:id'],
    [IPC.DISPATCHER.GET_TEACHING, 'GET', '/api/v1/dispatcher/teaching', 'GET /api/v1/dispatcher/teaching'],
    [IPC.DISPATCHER.CHECK_BEHAVIOR, 'GET', '/api/v1/dispatcher/setup/check-behavior', 'GET /api/v1/dispatcher/setup/check-behavior'],
    [IPC.DISPATCHER.SET_SETUP_STATUS, 'POST', '/api/v1/dispatcher/setup/status', 'POST /api/v1/dispatcher/setup/status'],
    [IPC.DISPATCHER.COMPLETE_SETUP, 'POST', '/api/v1/dispatcher/setup/complete', 'POST /api/v1/dispatcher/setup/complete'],
    [IPC.DISPATCHER.TRY_PERSONALITY, 'POST', '/api/v1/dispatcher/setup/try-personality', 'POST /api/v1/dispatcher/setup/try-personality'],
  ];
  for (const [channel, method, routePath, template] of expected) {
    expect(REMOTE_PARITY_INVENTORY[channel], channel).toMatchObject({ kind: 'remote', equivalent: { route: { method, path: routePath } } });
    expect(ATTR.annexRoute(template as Parameters<typeof ATTR.annexRoute>[0]).value).toBe(template);
  }
  const remainingDispatcher = Object.entries(REMOTE_PARITY_INVENTORY)
    .filter(([id, row]) => id.startsWith('dispatcher:') && row.kind === 'legacy-unclassified')
    .map(([id]) => id);
  expect(remainingDispatcher).toEqual([]);
});

it('backs the #4677 read-only group-project parity channels with registered routes and telemetry templates', () => {
  const expected: ReadonlyArray<[string, string, string, string]> = [
    [IPC.GROUP_PROJECT.LIST, 'GET', '/api/v1/group-projects/host-views', 'GET /api/v1/group-projects/host-views'],
    [IPC.GROUP_PROJECT.GET, 'GET', '/api/v1/group-projects/gp/host-view', 'GET /api/v1/group-projects/:id/host-view'],
    [IPC.GROUP_PROJECT.SCOPE_OPTIONS, 'GET', '/api/v1/group-projects/scope-options', 'GET /api/v1/group-projects/scope-options'],
    [IPC.GROUP_PROJECT.GET_OPERATIONS, 'GET', '/api/v1/group-projects/gp/operations', 'GET /api/v1/group-projects/:id/operations'],
    [IPC.GROUP_PROJECT.GET_RETENTION_CONFIG, 'GET', '/api/v1/group-projects/gp/retention', 'GET /api/v1/group-projects/:id/retention'],
    [IPC.GROUP_PROJECT.ESTIMATE_TRIM, 'GET', '/api/v1/group-projects/gp/estimate-trim', 'GET /api/v1/group-projects/:id/estimate-trim'],
    [IPC.GROUP_PROJECT.LIST_MEMBERS, 'GET', '/api/v1/group-projects/gp/membership', 'GET /api/v1/group-projects/:id/membership'],
    [IPC.GROUP_PROJECT.PREVIEW_AUTO_JOIN, 'POST', '/api/v1/group-projects/preview-auto-join', 'POST /api/v1/group-projects/preview-auto-join'],
    [IPC.GROUP_PROJECT.GET_COVERAGE, 'GET', '/api/v1/group-projects/coverage', 'GET /api/v1/group-projects/coverage'],
    [IPC.GROUP_PROJECT.GET_ROSTER, 'GET', '/api/v1/group-projects/gp/roster', 'GET /api/v1/group-projects/:id/roster'],
  ];
  for (const [channel, method, routePath, template] of expected) {
    expect(REMOTE_PARITY_INVENTORY[channel], channel).toMatchObject({ kind: 'remote', equivalent: { route: { method, path: routePath } } });
    expect(ATTR.annexRoute(template as Parameters<typeof ATTR.annexRoute>[0]).value).toBe(template);
  }
});

it('backs all #4677 group-project write and create parity channels with registered routes and telemetry templates and leaves zero unclassified group-project:* channels', () => {
  const remoteWrites: ReadonlyArray<[string, string, string, string]> = [
    [IPC.GROUP_PROJECT.DISMISS_REFUSALS, 'POST', '/api/v1/group-projects/gp/dismiss-refusals', 'POST /api/v1/group-projects/:id/dismiss-refusals'],
    [IPC.GROUP_PROJECT.SAVE_RETENTION_CONFIG, 'POST', '/api/v1/group-projects/gp/retention', 'POST /api/v1/group-projects/:id/retention'],
    [IPC.GROUP_PROJECT.INJECT_MESSAGE, 'POST', '/api/v1/group-projects/inject-message', 'POST /api/v1/group-projects/inject-message'],
    [IPC.GROUP_PROJECT.ANSWER_AUTO_JOIN_OFFER, 'POST', '/api/v1/group-projects/gp/auto-join-offer', 'POST /api/v1/group-projects/:id/auto-join-offer'],
    [IPC.GROUP_PROJECT.SET_OWN_GRANT, 'POST', '/api/v1/group-projects/gp/own-grants', 'POST /api/v1/group-projects/:id/own-grants'],
    [IPC.GROUP_PROJECT.ADD_MEMBER, 'POST', '/api/v1/group-projects/gp/members/add', 'POST /api/v1/group-projects/:id/members/add'],
    [IPC.GROUP_PROJECT.EXCLUDE_MEMBER, 'POST', '/api/v1/group-projects/gp/members/exclude', 'POST /api/v1/group-projects/:id/members/exclude'],
    [IPC.GROUP_PROJECT.CONFIRM_UNLINKED_MEMBERS, 'POST', '/api/v1/group-projects/gp/members/confirm-unlinked', 'POST /api/v1/group-projects/:id/members/confirm-unlinked'],
    [IPC.GROUP_PROJECT.SET_AUTOMATIC_MEMBERSHIP, 'POST', '/api/v1/group-projects/gp/automatic-membership', 'POST /api/v1/group-projects/:id/automatic-membership'],
    [IPC.GROUP_PROJECT.CREATE_HOSTS, 'GET', '/api/v1/group-projects/create-hosts', 'GET /api/v1/group-projects/create-hosts'],
    [IPC.GROUP_PROJECT.CREATE_ON_HOST, 'POST', '/api/v1/group-projects/create-on-host', 'POST /api/v1/group-projects/create-on-host'],
    [IPC.ANNEX_CLIENT.GP_ADD_MEMBER, 'POST', '/api/v1/group-projects/gp/members/add', 'POST /api/v1/group-projects/:id/members/add'],
    [IPC.ANNEX_CLIENT.GP_EXCLUDE_MEMBER, 'POST', '/api/v1/group-projects/gp/members/exclude', 'POST /api/v1/group-projects/:id/members/exclude'],
    [IPC.ANNEX_CLIENT.GP_CONFIRM_UNLINKED_MEMBERS, 'POST', '/api/v1/group-projects/gp/members/confirm-unlinked', 'POST /api/v1/group-projects/:id/members/confirm-unlinked'],
    [IPC.ANNEX_CLIENT.GP_SET_AUTOMATIC_MEMBERSHIP, 'POST', '/api/v1/group-projects/gp/automatic-membership', 'POST /api/v1/group-projects/:id/automatic-membership'],
    [IPC.ANNEX_CLIENT.GP_CREATE_HOSTS, 'GET', '/api/v1/group-projects/create-hosts', 'GET /api/v1/group-projects/create-hosts'],
    [IPC.ANNEX_CLIENT.GP_CREATE_ON_HOST, 'POST', '/api/v1/group-projects/create-on-host', 'POST /api/v1/group-projects/create-on-host'],
  ];
  for (const [channel, method, routePath, template] of remoteWrites) {
    expect(REMOTE_PARITY_INVENTORY[channel], channel).toMatchObject({ kind: 'remote', equivalent: { route: { method, path: routePath } } });
    expect(ATTR.annexRoute(template as Parameters<typeof ATTR.annexRoute>[0]).value).toBe(template);
  }
  const remaining = Object.entries(REMOTE_PARITY_INVENTORY)
    .filter(([id, row]) => id.startsWith('group-project:') && row.kind === 'legacy-unclassified')
    .map(([id]) => id)
    .sort();
  expect(remaining).toEqual([]);
});

it('backs #4668 chat attachment staging, local image import and handshake retry with registered routes and telemetry templates, leaving zero unclassified #4668 channels', () => {
  const expected: ReadonlyArray<[string, string, string, string]> = [
    [IPC.CHAT.STAGE_ATTACHMENT, 'POST', '/api/v1/mobile/agents/agent/file-attachments', 'POST /api/v1/mobile/agents/:id/file-attachments'],
    [IPC.CHAT.IMPORT_LOCAL_IMAGE, 'POST', '/api/v1/mobile/agents/agent/import-local-image', 'POST /api/v1/mobile/agents/:id/import-local-image'],
    [IPC.CHAT.RETRY_HANDSHAKE, 'POST', '/api/v1/mobile/agents/agent/retry-handshake', 'POST /api/v1/mobile/agents/:id/retry-handshake'],
  ];
  for (const [channel, method, routePath, template] of expected) {
    expect(REMOTE_PARITY_INVENTORY[channel], channel).toMatchObject({ kind: 'remote', equivalent: { route: { method, path: routePath } } });
    expect(ATTR.annexRoute(template as Parameters<typeof ATTR.annexRoute>[0]).value).toBe(template);
  }
  const remaining4668 = Object.entries(REMOTE_PARITY_INVENTORY)
    .filter(([, row]) => row.kind === 'legacy-unclassified' && row.reason.includes('#4668'))
    .map(([id]) => id);
  expect(remaining4668).toEqual([]);
});

it('backs all 7 #4685 Goobers parity channels with registered routes and telemetry templates and leaves zero unclassified goobers:* channels', () => {
  const expected: ReadonlyArray<[string, string, string, string]> = [
    [IPC.GOOBERS.GET_STATE, 'GET', '/api/v1/goobers/state', 'GET /api/v1/goobers/state'],
    [IPC.GOOBERS.VALIDATE_ROOT, 'POST', '/api/v1/goobers/validate-root', 'POST /api/v1/goobers/validate-root'],
    [IPC.GOOBERS.LIST_RUNS, 'GET', '/api/v1/goobers/runs', 'GET /api/v1/goobers/runs'],
    [IPC.GOOBERS.CONNECT, 'POST', '/api/v1/goobers/connect', 'POST /api/v1/goobers/connect'],
    [IPC.GOOBERS.DISCONNECT, 'POST', '/api/v1/goobers/disconnect', 'POST /api/v1/goobers/disconnect'],
    [IPC.GOOBERS.DAEMON_START, 'POST', '/api/v1/goobers/daemon/start', 'POST /api/v1/goobers/daemon/start'],
    [IPC.GOOBERS.DAEMON_STOP, 'POST', '/api/v1/goobers/daemon/stop', 'POST /api/v1/goobers/daemon/stop'],
  ];
  for (const [channel, method, routePath, template] of expected) {
    expect(REMOTE_PARITY_INVENTORY[channel], channel).toMatchObject({ kind: 'remote', equivalent: { route: { method, path: routePath } } });
    expect(ATTR.annexRoute(template as Parameters<typeof ATTR.annexRoute>[0]).value).toBe(template);
  }
  const remainingGoobers = Object.entries(REMOTE_PARITY_INVENTORY)
    .filter(([id, row]) => id.startsWith('goobers:') && row.kind === 'legacy-unclassified')
    .map(([id]) => id);
  expect(remainingGoobers).toEqual([]);
});

it('backs #4013 cli-config-scopes read, marks process:exec host-only, and leaves only agent:get-summary-instruction unclassified under agent:/process:', () => {
  expect(REMOTE_PARITY_INVENTORY[IPC.AGENT.READ_CLI_CONFIG_SCOPES]).toMatchObject({
    kind: 'remote',
    equivalent: { route: { method: 'GET', path: '/api/v1/projects/project/agents/agent/cli-config-scopes' } },
  });
  expect(ATTR.annexRoute('GET /api/v1/projects/:id/agents/:id/cli-config-scopes').value)
    .toBe('GET /api/v1/projects/:id/agents/:id/cli-config-scopes');
  expect(REMOTE_PARITY_INVENTORY[IPC.PROCESS.EXEC].kind).toBe('host-only');
  const remainingAgentOrProcess = Object.entries(REMOTE_PARITY_INVENTORY)
    .filter(([id, row]) => (id.startsWith('agent:') || id.startsWith('process:')) && row.kind === 'legacy-unclassified')
    .map(([id]) => id);
  expect(remainingAgentOrProcess).toEqual([IPC.AGENT.GET_SUMMARY_INSTRUCTION]);
});

it('backs all 19 #4665 telemetry-settings channels and controller IPC channels with registered routes and templates and leaves zero unclassified telemetry-settings:* channels', () => {
  const expected: ReadonlyArray<[string, string, string, string]> = [
    [IPC.TELEMETRY_SETTINGS.GET_STATUS, 'GET', '/api/v1/app/telemetry/status', 'GET /api/v1/app/telemetry/status'],
    [IPC.TELEMETRY_SETTINGS.SAVE_AZURE, 'POST', '/api/v1/app/telemetry/azure', 'POST /api/v1/app/telemetry/azure'],
    [IPC.TELEMETRY_SETTINGS.CLEAR_AZURE, 'POST', '/api/v1/app/telemetry/azure/clear', 'POST /api/v1/app/telemetry/azure/clear'],
    [IPC.TELEMETRY_SETTINGS.SAVE_OTLP, 'POST', '/api/v1/app/telemetry/otlp', 'POST /api/v1/app/telemetry/otlp'],
    [IPC.TELEMETRY_SETTINGS.CLEAR_OTLP, 'POST', '/api/v1/app/telemetry/otlp/clear', 'POST /api/v1/app/telemetry/otlp/clear'],
    [IPC.TELEMETRY_SETTINGS.SET_ENABLED, 'PATCH', '/api/v1/app/settings', 'PATCH /api/v1/app/settings'],
    [IPC.TELEMETRY_SETTINGS.SET_FILTER, 'POST', '/api/v1/app/telemetry/filter', 'POST /api/v1/app/telemetry/filter'],
    [IPC.TELEMETRY_SETTINGS.SET_ADVANCED, 'POST', '/api/v1/app/telemetry/advanced', 'POST /api/v1/app/telemetry/advanced'],
    [IPC.TELEMETRY_SETTINGS.SEND_TEST, 'POST', '/api/v1/app/telemetry/test', 'POST /api/v1/app/telemetry/test'],
    [IPC.TELEMETRY_SETTINGS.GET_PREVIEW, 'GET', '/api/v1/app/telemetry/preview', 'GET /api/v1/app/telemetry/preview'],
    [IPC.TELEMETRY_SETTINGS.RESET_ID, 'POST', '/api/v1/app/telemetry/reset-id', 'POST /api/v1/app/telemetry/reset-id'],
    [IPC.TELEMETRY_SETTINGS.CLEAR_OFFLINE, 'POST', '/api/v1/app/telemetry/clear-offline', 'POST /api/v1/app/telemetry/clear-offline'],
    [IPC.TELEMETRY_SETTINGS.DELETE_LOCAL_DATA, 'POST', '/api/v1/app/telemetry/delete-local-data', 'POST /api/v1/app/telemetry/delete-local-data'],
    [IPC.TELEMETRY_SETTINGS.RESUME, 'POST', '/api/v1/app/telemetry/resume', 'POST /api/v1/app/telemetry/resume'],
    [IPC.TELEMETRY_SETTINGS.BACKFILL_OFFER, 'GET', '/api/v1/app/telemetry/destinations/azure/backfill/offer', 'GET /api/v1/app/telemetry/destinations/:id/backfill/offer'],
    [IPC.TELEMETRY_SETTINGS.BACKFILL_START, 'POST', '/api/v1/app/telemetry/destinations/azure/backfill/start', 'POST /api/v1/app/telemetry/destinations/:id/backfill/start'],
    [IPC.TELEMETRY_SETTINGS.BACKFILL_CANCEL, 'POST', '/api/v1/app/telemetry/destinations/azure/backfill/cancel', 'POST /api/v1/app/telemetry/destinations/:id/backfill/cancel'],
    [IPC.TELEMETRY_SETTINGS.BACKFILL_STATUS, 'GET', '/api/v1/app/telemetry/destinations/azure/backfill/status', 'GET /api/v1/app/telemetry/destinations/:id/backfill/status'],
    [IPC.TELEMETRY_SETTINGS.BACKFILL_DISMISS, 'POST', '/api/v1/app/telemetry/destinations/azure/backfill/dismiss', 'POST /api/v1/app/telemetry/destinations/:id/backfill/dismiss'],
    [IPC.ANNEX_CLIENT.APP_GET_TELEMETRY_STATUS, 'GET', '/api/v1/app/telemetry/status', 'GET /api/v1/app/telemetry/status'],
    [IPC.ANNEX_CLIENT.APP_SAVE_TELEMETRY_AZURE, 'POST', '/api/v1/app/telemetry/azure', 'POST /api/v1/app/telemetry/azure'],
    [IPC.ANNEX_CLIENT.APP_CLEAR_TELEMETRY_AZURE, 'POST', '/api/v1/app/telemetry/azure/clear', 'POST /api/v1/app/telemetry/azure/clear'],
    [IPC.ANNEX_CLIENT.APP_SAVE_TELEMETRY_OTLP, 'POST', '/api/v1/app/telemetry/otlp', 'POST /api/v1/app/telemetry/otlp'],
    [IPC.ANNEX_CLIENT.APP_CLEAR_TELEMETRY_OTLP, 'POST', '/api/v1/app/telemetry/otlp/clear', 'POST /api/v1/app/telemetry/otlp/clear'],
    [IPC.ANNEX_CLIENT.APP_GET_TELEMETRY_BACKFILL_OFFER, 'GET', '/api/v1/app/telemetry/destinations/azure/backfill/offer', 'GET /api/v1/app/telemetry/destinations/:id/backfill/offer'],
    [IPC.ANNEX_CLIENT.APP_GET_TELEMETRY_BACKFILL_STATUS, 'GET', '/api/v1/app/telemetry/destinations/azure/backfill/status', 'GET /api/v1/app/telemetry/destinations/:id/backfill/status'],
    [IPC.ANNEX_CLIENT.APP_START_TELEMETRY_BACKFILL, 'POST', '/api/v1/app/telemetry/destinations/azure/backfill/start', 'POST /api/v1/app/telemetry/destinations/:id/backfill/start'],
    [IPC.ANNEX_CLIENT.APP_CANCEL_TELEMETRY_BACKFILL, 'POST', '/api/v1/app/telemetry/destinations/azure/backfill/cancel', 'POST /api/v1/app/telemetry/destinations/:id/backfill/cancel'],
    [IPC.ANNEX_CLIENT.APP_DISMISS_TELEMETRY_BACKFILL, 'POST', '/api/v1/app/telemetry/destinations/azure/backfill/dismiss', 'POST /api/v1/app/telemetry/destinations/:id/backfill/dismiss'],
  ];
  for (const [channel, method, routePath, template] of expected) {
    expect(REMOTE_PARITY_INVENTORY[channel], channel).toMatchObject({ kind: 'remote', equivalent: { route: { method, path: routePath } } });
    expect(ATTR.annexRoute(template as Parameters<typeof ATTR.annexRoute>[0]).value).toBe(template);
  }
  const remainingTelemetry = Object.entries(REMOTE_PARITY_INVENTORY)
    .filter(([id, row]) => id.startsWith('telemetry-settings:') && row.kind === 'legacy-unclassified')
    .map(([id]) => id);
  expect(remainingTelemetry).toEqual([]);
});
