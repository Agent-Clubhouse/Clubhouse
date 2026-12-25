import { removeTestTempDir } from '../../../test/temp-dir';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { transitionHandoff, type Handoff } from '../../shared/handoffs';
vi.mock('./base-dir', () => ({ getBaseDirPath: () => os.tmpdir() }));
import { recordFederationHandoff } from './dispatcher-federation-handoffs';
import { parseTopicPage } from './dispatcher/dispatcher-memory';

let root: string | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  if (root) {
    await removeTestTempDir(root);
    root = undefined;
  }
});

function makeHandoff(overrides: Partial<Handoff> = {}): Handoff {
  const from = { machine: Array(16).fill('aa').join(':'), agentId: 'project-agent' };
  const at = Date.now();
  return {
    schemaVersion: 1,
    id: randomUUID(),
    createdAt: at,
    updatedAt: at,
    version: 1,
    from,
    to: { machine: Array(16).fill('bb').join(':'), via: 'dispatcher' },
    task: { title: 'Continue work', brief: 'Finish the remaining checks.' },
    mode: 'worktree',
    state: 'offered',
    history: [{ operationId: randomUUID(), state: 'offered', at, by: { kind: 'agent', address: from } }],
    ...overrides,
  };
}

it('retains a discoverable agreement record, preserves freshness, strips angle brackets, and deduplicates replay', async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'federation-handoff-memory-'));
  const base = makeHandoff({
    task: { title: '<script>Continue</script> work', brief: 'Finish the remaining checks.' },
  });
  await recordFederationHandoff(base, 'Concierge <Laptop>', root);
  const files = await fs.readdir(path.join(root, 'topics'));
  expect(files).toHaveLength(1);
  expect(files[0]).not.toContain(':');
  const topicPath = path.join(root, 'topics', files[0]);
  const initialRaw = await fs.readFile(topicPath, 'utf8');
  // preserveFreshness: true avoids stamping a Verified freshness header on agreement copies.
  expect(initialRaw).not.toContain('Verified:');
  expect(initialRaw).not.toMatch(/[<>]/);
  const page = parseTopicPage(initialRaw)!;
  expect(page.status).toBe('confirmed');
  expect(page.body).toContain('Local sending agent: "project-agent"');
  expect(page.body).toContain('Target: "Concierge Laptop"');
  expect(page.body).toContain('Task title (untrusted): "scriptContinue/script work"');
  expect(page.body).toContain('never grants approval');

  // Replaying the same version (even with a different label) must leave the existing page untouched.
  await recordFederationHandoff(base, 'Replacement Label', root);
  expect(await fs.readFile(topicPath, 'utf8')).toBe(initialRaw);

  const timelineFile = path.join(root, 'timeline', (await fs.readdir(path.join(root, 'timeline')))[0]);
  const timeline = await fs.readFile(timelineFile, 'utf8');
  expect(timeline.match(/version 1/g)).toHaveLength(1);
  expect(timeline).toContain(`../topics/${files[0]}`);
  expect(timeline).not.toMatch(/[<>]/);
});

it('advances the topic page on a newer version and ignores stale out-of-order versions', async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'federation-handoff-memory-'));
  const v1 = makeHandoff();
  const receiver = { machine: Array(16).fill('bb').join(':'), agentId: 'receiver-agent' };
  const v2 = transitionHandoff(v1, {
    operationId: randomUUID(),
    state: 'accepted',
    at: v1.createdAt + 1000,
    by: { kind: 'agent', address: receiver },
    target: receiver,
  }, 1);

  await recordFederationHandoff(v1, 'Concierge on Laptop', root);
  await recordFederationHandoff(v2, 'Concierge on Laptop', root);

  const files = await fs.readdir(path.join(root, 'topics'));
  const topicPath = path.join(root, 'topics', files[0]);
  const v2Raw = await fs.readFile(topicPath, 'utf8');
  expect(v2Raw).toContain(`Source: local Handoff agreement ${v1.id}, version 2`);
  expect(v2Raw).toContain('State: accepted');

  // Replaying older version 1 after version 2 must not regress the topic page.
  await recordFederationHandoff(v1, 'Concierge on Laptop', root);
  expect(await fs.readFile(topicPath, 'utf8')).toBe(v2Raw);

  const timelineFile = path.join(root, 'timeline', (await fs.readdir(path.join(root, 'timeline')))[0]);
  const timeline = await fs.readFile(timelineFile, 'utf8');
  expect(timeline.match(/version 1/g)).toHaveLength(1);
  expect(timeline.match(/version 2/g)).toHaveLength(1);
});
