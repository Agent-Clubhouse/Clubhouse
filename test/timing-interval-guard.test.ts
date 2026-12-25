import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';

// All seven telemetry sweeps from #5483 now use every(...).
// Only the separately tracked annex stale-eviction interval remains allowed.
/** Files that were part of annex-server.ts. */
const annexServerParts = [
  'advertise', 'agent-lookup', 'agent-observation', 'agent-routes', 'agent-start-stop', 'agent-status', 'app-events', 'app-routes',
  'chat-content-routes', 'cut-off', 'details-routes', 'file-routes', 'git-operation-routes', 'group-project-routes',
  'host-operation-routes', 'live-frames', 'network-routes', 'pairing-server', 'parked-sockets', 'peer-auth', 'phone-chat-routes',
  'phone-command-routes', 'phone-commands', 'phone-handoff-routes', 'phone-network', 'phone-network-push', 'phone-pairing-routes',
  'phone-settings-routes', 'phone-sync', 'quick-agents', 'route-sets', 'session-routes', 'snapshot', 'snapshot-assemble', 'snapshot-fields',
  'snapshot-sources', 'sockets', 'terminals', 'upload-routes', 'voice-calls',
];
const files: Record<string, string[]> = {
  ...Object.fromEntries(annexServerParts.map((name) => [`services/annex-${name}.ts`, [] as string[]])),
  'services/clubhouse-mcp/tools/message-file-store.ts': [],
  'services/handoff-host.ts': [],
  'services/auto-update-service.ts': [],
  'services/plugin-update-service.ts': [],
  'services/annex-server.ts': ['staleEvictionInterval'],
  'telemetry/bootstrap.ts': [],
  'telemetry/lifecycle.ts': [],
  'telemetry/health.ts': [],
  'telemetry/local-control.ts': [],
  'telemetry/chat-telemetry.ts': [],
  'telemetry/local-recorder.ts': [],
  'telemetry/workspace-gauges.ts': [],
};

describe('timing interval guard', () => {
  it.each(Object.entries(files))('%s introduces no bare interval beyond documented existing timers', (file, allowed) => {
    const source = ts.createSourceFile(file, readFileSync(resolve('src/main', file), 'utf8'), ts.ScriptTarget.Latest, true);
    const assignments: string[] = [];
    function visit(node: ts.Node): void {
      if (ts.isCallExpression(node) && node.expression.getText(source) === 'setInterval') {
        const parent = node.parent;
        assignments.push(ts.isBinaryExpression(parent) ? parent.left.getText(source)
          : ts.isVariableDeclaration(parent) ? parent.name.getText(source) : '<unguarded>');
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    expect(assignments.sort()).toEqual([...allowed].sort());
  });
  it('keeps the retired dispatcher lead outbox absent', () => {
    expect(existsSync(resolve('src/main/services/dispatcher-lead-outbox.ts'))).toBe(false);
  });
});
