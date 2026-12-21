import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';

// The telemetry sweeps were listed by #5483 but have not migrated on this base.
// Pin their existing assignments until that separately reviewed migration lands.
const files: Record<string, string[]> = {
  'services/clubhouse-mcp/tools/message-file-store.ts': [],
  'services/handoff-host.ts': [],
  'services/auto-update-service.ts': [],
  'services/plugin-update-service.ts': [],
  'services/annex-server.ts': ['staleEvictionInterval'],
  'telemetry/bootstrap.ts': ['pruneTimer'],
  'telemetry/lifecycle.ts': ['snapshotTimer'],
  'telemetry/health.ts': ['sampleTimer'],
  'telemetry/local-control.ts': ['retentionTimer'],
  'telemetry/chat-telemetry.ts': ['stallTimer'],
  'telemetry/local-recorder.ts': ['timer'],
  'telemetry/workspace-gauges.ts': ['timer'],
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
