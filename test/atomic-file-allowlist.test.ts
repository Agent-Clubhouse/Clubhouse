/**
 * #4401 source ratchet. Structural repository scans live in test/, outside the
 * production-adjacent behavioral suites. Counts prevent an allowed file from
 * silently acquiring another publication; reasons explain each retained site.
 * The separate vendored .mjs adapter src/main/vendor/framebriar/adapters/node/files.mjs
 * retains upstream durable-file publication/move, tree set-aside and stale-lock
 * recovery operations (four rename calls). It is outside this TypeScript scan.
 */
import { readFileSync, readdirSync } from 'node:fs';
import * as path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '..');
const PRIMITIVE = 'src/main/util/atomic-file.ts';
const ALLOWLIST: Record<string, { calls: number; reason: string }> = {
  'src/main/ipc/file-handlers.ts': { calls: 1, reason: 'File-explorer rename request delegates to file-service; no saved-state replacement.' },
  'src/main/orchestrators/antigravity/workspace-json.ts': { calls: 1, reason: 'Moves externally edited workspace bytes aside, then compares and links with conflict recovery.' },
  'src/main/orchestrators/copilot-hooks-config.ts': { calls: 1, reason: 'Preserves legacy permissions in a uniquely named backup; the simple repair uses replaceFile.' },
  'src/main/orchestrators/instruction-file-replace.ts': { calls: 1, reason: 'Provider-owned instruction transaction with verified original bytes and commit/rollback observations.' },
  'src/main/services/agent-artifact/snapshot-store.ts': { calls: 1, reason: 'Seals a witnessed immutable artifact snapshot before its directory publication.' },
  'src/main/services/agent-provider-mcp-files.ts': { calls: 1, reason: 'Witnessed provider-config transaction; chooses replacement or exclusive hard-link publication.' },
  'src/main/services/agent-provider-skills-files.ts': { calls: 1, reason: 'Witnessed skills-file edits retain original-byte and directory identity checks.' },
  'src/main/services/agent-runtime/chat-attachments.ts': { calls: 1, reason: 'Publishes binary attachments behind a staged-file commit fence; replaceFile accepts text.' },
  'src/main/services/agent-runtime/chat-media.ts': { calls: 1, reason: 'Publishes content-addressed binary images with reuse/pruning and commit-fence accounting.' },
  'src/main/services/agent-runtime/chat-transcript.ts': { calls: 1, reason: 'Publishes a complete staged transcript directory.' },
  'src/main/services/agent-runtime/delivery-unknown-ledger.ts': { calls: 2, reason: 'Injected durable-ledger IO and publication distinguish write/rename/directory-flush failures for replay claims.' },
  'src/main/services/agent-settings-service.ts': { calls: 1, reason: '#5485: provider-owned leaf replacement checks ancestor and leaf witnesses; not a simple .bak-store write.' },
  'src/main/services/annex-staged-file-saves.ts': { calls: 4, reason: 'Async/sync adapters and witnessed remote staged-file/metadata publications with explicit commit receipts.' },
  'src/main/services/clubhouse-mcp/tools/device-tools.ts': { calls: 1, reason: 'Renames a paired device display name through the host API; no filesystem move.' },
  'src/main/services/delete-patch-artifacts.ts': { calls: 1, reason: 'Transactional patch artifact manifest publication with explicit ownership and recovery.' },
  'src/main/services/delete-patch-membership-storage.ts': { calls: 1, reason: 'Witnessed membership publication records the native rename disposition.' },
  'src/main/services/dispatcher-connections.ts': { calls: 1, reason: 'Moves unreadable connection state aside for recovery.' },
  'src/main/services/dispatcher/dispatcher-memory-migration.ts': { calls: 1, reason: 'Migrates existing memory files/directories while retaining conflict evidence.' },
  'src/main/services/dispatcher/dispatcher-memory.ts': { calls: 1, reason: 'Moves existing memory files between agent namespaces.' },
  'src/main/services/file-service.ts': { calls: 1, reason: 'User-requested file-explorer move/rename.' },
  'src/main/services/group-project-notification-store.ts': { calls: 1, reason: 'Quarantines corrupt notification state; ordinary writes already use replaceFile.' },
  'src/main/services/handoff-artifact-save.ts': { calls: 1, reason: 'Witnessed binary artifact publication uses replacement only when the target existed.' },
  'src/main/services/handoff-git-bundle.ts': { calls: 1, reason: 'Git bundle transaction publishes its manifest after bundle verification.' },
  'src/main/services/helper-evals-store.ts': { calls: 2, reason: 'Ledger/closeout writes verify directory and file witnesses before publication and cleanup.' },
  'src/main/services/local-codex-mcp.ts': { calls: 1, reason: 'Provider-file transaction records attempted/committed publication with rollback proof.' },
  'src/main/services/managed-agents/antigravity-instructions.ts': { calls: 1, reason: 'External instruction bytes (Buffer) compare-and-replace under a file lock; preserves exact prior bytes/mode.' },
  'src/main/services/managed-agents/delivery.ts': { calls: 1, reason: 'Skills-manifest publication validates descriptor, staging inode, ancestor chain and unchanged target.' },
  'src/main/services/marketplace-service.ts': { calls: 7, reason: 'Moves extracted plugin directories and retains/restores prior plugin directories during installation.' },
  'src/main/services/mcp-installations/vault-slot-store.ts': { calls: 1, reason: 'Security vault slot transaction verifies private directory/file witnesses and durable publication.' },
  'src/main/services/orchestrator-connections.ts': { calls: 1, reason: 'Sets unreadable connection state aside without overwriting its recovery copy.' },
  'src/main/services/plugin-broker-data.ts': { calls: 1, reason: 'Plugin file-explorer move delegates to file-service.' },
  'src/main/services/plugin-storage.ts': { calls: 1, reason: '#5485: quarantines malformed primary state; ordered primary/.bak double-writes have no simple temp replacement.' },
  'src/main/services/project-import/store.ts': { calls: 1, reason: 'Witnessed import journal transaction preserves exclusive locking and publication disposition.' },
  'src/main/services/project-store.ts': { calls: 1, reason: 'Preserves unreadable project state in a numbered recovery file.' },
  'src/main/services/provider-move-bootstrap.ts': { calls: 1, reason: 'Private bootstrap publication verifies owner, descriptor, staging inode and parent chain, then syncs that witnessed directory.' },
  'src/main/services/provider-move-handoff.ts': { calls: 1, reason: 'Private handoff publication verifies owner, descriptor, staging inode and parent chain, then syncs that witnessed directory.' },
  'src/main/services/retired-dispatcher-lead.ts': { calls: 1, reason: 'Moves retired dispatcher data into retained migration storage.' },
  'src/main/services/sound-pack-import-storage.ts': { calls: 4, reason: 'Sound import journal plus retained-original publication and rollback transaction.' },
  'src/main/services/terminal-file-drop-store.ts': { calls: 2, reason: 'Drop transaction updates staged metadata and publishes the complete verified directory.' },
  'src/main/services/windows-staged-file-io.ts': { calls: 1, reason: 'Native handle-relative witnessed rename adapter, not an ordinary filesystem state write.' },
  'src/main/telemetry/secret-store.ts': { calls: 1, reason: 'Encrypted binary secret publication binds logical revision and authority to commit; text replacement is unsuitable.' },
};

function sourceFiles(dir: string): string[] {
  return readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap(entry => {
    const file = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return /^(?:__tests__|__fixtures__|__mocks__|test|fixtures)$/.test(entry.name) ? [] : sourceFiles(file);
    return file.endsWith('.ts') && !/\.(?:test|spec|qa|fixture|d)\.ts$/.test(file) ? [file] : [];
  });
}

/** AST calls exclude declarations, comments and string literals, including IO interfaces. */
function bareRenames(text: string): string[] {
  const source = ts.createSourceFile('source.ts', text, ts.ScriptTarget.ES2020, true);
  const calls: string[] = [];
  const walk = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text
        : ts.isElementAccessExpression(callee) && ts.isStringLiteral(callee.argumentExpression) ? callee.argumentExpression.text : undefined;
      if (name === 'rename' || name === 'renameSync') {
        calls.push(`${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}: ${callee.getText(source)}`);
      }
    }
    ts.forEachChild(node, walk);
  };
  walk(source);
  return calls;
}

describe('main-process bare rename inventory (#4401)', () => {
  it('permits only the shared primitive and documented, count-bounded exceptions with no stale entries', () => {
    const actual: Record<string, number> = {};
    const unexpected: string[] = [];
    for (const file of sourceFiles('src/main')) {
      const calls = bareRenames(readFileSync(path.join(ROOT, file), 'utf8'));
      if (file === PRIMITIVE || calls.length === 0) continue;
      actual[file] = calls.length;
      if (!ALLOWLIST[file]) unexpected.push(...calls.map(call => `${file}:${call}`));
    }
    expect(unexpected).toEqual([]);
    for (const entry of Object.values(ALLOWLIST)) expect(entry.reason).toMatch(/\S/);
    expect(actual).toEqual(Object.fromEntries(Object.entries(ALLOWLIST).map(([file, entry]) => [file, entry.calls])));
  });

  it('recognizes sync, async, bare, multiline and literal-property calls without counting declarations or prose', () => {
    expect(bareRenames(`
      interface IO { rename(from: string, to: string): Promise<void> }
      function rename(from: string, to: string) {}
      // fs.rename('comment', 'ignored')
      const text = "renameSync('string', 'ignored')";
      fs.rename('a', 'b'); fs.renameSync('a', 'b'); rename('a', 'b');
      fs.promises.rename\n('a', 'b'); fs['renameSync']('a', 'b');
    `)).toHaveLength(5);
  });
});
