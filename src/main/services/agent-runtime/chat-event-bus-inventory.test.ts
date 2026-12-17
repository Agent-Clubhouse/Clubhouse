import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

// One entry per call in source order. An opt-in must name its reviewed capture.
// Keep this independent of line numbers so unrelated edits don't move the boundary.
const excluded = 'EXCLUDED';
const classified = {
  'main/ipc/chat-handlers.ts': ['OPT-IN captureDesktopChat, captureDesktopTerminal'],
  'main/services/agent-runtime/usage-attribution-log.ts': [excluded],
  'main/services/annex-server.ts': ['OPT-IN captureInstallationChat'],
  'main/services/app-event-sources.ts': [excluded],
  'main/services/dispatcher-federation-context.ts': [excluded],
  'main/services/dispatcher/dispatcher-call-summary-helper.ts': [excluded],
  'main/services/dispatcher/dispatcher-request-outcomes.ts': [excluded],
  'main/services/dispatcher/dispatcher-usage.ts': [excluded],
  'main/services/dispatcher/dispatcher-work-health.ts': [excluded],
  'main/services/durable-agent-auto-failover.ts': [excluded],
  'main/services/git-watcher.ts': [excluded],
  'main/services/helper-ownership/helper-tap-watcher.ts': [excluded],
  'main/services/person-asks.ts': [excluded],
  'main/services/provider-quota.ts': [excluded],
  'main/services/remote-turn-provenance.ts': [excluded],
  'main/services/scribe/event-collector.ts': [excluded],
  'main/services/scribe/inactivity-alerts.ts': [excluded],
  'main/services/scribe/scribe-judge.ts': [excluded, excluded],
  'main/services/scribe/scribe-runtime.ts': [excluded, excluded],
  'main/services/voice-approval-gate.ts': [excluded, excluded],
  'main/services/voice/dispatcher-port.ts': [excluded],
  'main/telemetry/chat-telemetry.ts': [excluded],
  'main/telemetry/helper-usage.ts': [excluded],
};

const src = path.resolve(__dirname, '../../..');
function sources(dir = ''): string[] {
  return readdirSync(path.join(src, dir), { withFileTypes: true }).flatMap(entry => {
    const file = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return sources(file);
    return /\.[cm]?[jt]sx?$/.test(file) && !/\.(test|qa)\./.test(file) ? [file] : [];
  });
}

it('classifies every production chat subscription and its installation capture', () => {
  const actual: Record<string, string[]> = {};
  for (const file of sources()) {
    const text = readFileSync(path.join(src, file), 'utf8');
    if (!text.includes('onChatEvent')) continue;
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    function visit(node: ts.Node): void {
      if ((ts.isIdentifier(node) || ts.isStringLiteral(node)) && node.text === 'onChatEvent') {
        const parent = node.parent;
        if ((ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) && !parent.propertyName) return;
        if (ts.isFunctionDeclaration(parent) || ts.isMethodSignature(parent) || ts.isPropertySignature(parent)) return;
        // Scribe passes the bus through its dependency objects. Classify the calls on those objects below.
        if (ts.isShorthandPropertyAssignment(parent) && file.startsWith('main/services/scribe/')) return;
        const callee = ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent) ? parent : node;
        const call = callee.parent;
        // Aliasing or forwarding the subscription would hide call sites. Require explicit review.
        if (!ts.isCallExpression(call) || call.expression !== callee || call.arguments.some(ts.isSpreadElement)) {
          throw new Error(`Unclassified onChatEvent reference in ${file}: ${parent.getText(source)}`);
        }
        const captures = call.arguments.slice(1).map(arg => arg.getText(source));
        (actual[file] ??= []).push(captures.length ? `OPT-IN ${captures.join(', ')}` : excluded);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  expect(actual).toEqual(classified);
});
