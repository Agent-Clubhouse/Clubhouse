import { describe, expect, it } from 'vitest';
import { remoteDurableTarget, remoteProjectRef, remoteRunTarget } from './remote-refs';

const project = 'remote||Host||Project';
const agent = 'remote||HOST||Agent';
const worktree = 'remote||host||/work/tree';
const target = { machine: 'host', projectId: 'Project', agentId: 'Agent' };

describe('remoteRunTarget', () => {
  it.each(['Agent', 'remote|Agent', 'local-remote||host||Agent'])('keeps %j local without the exact prefix', id => {
    expect(remoteRunTarget(id)).toBeNull();
  });

  it('normalizes the machine and preserves the run id', () => {
    expect(remoteRunTarget(agent)).toStrictEqual({ machine: 'host', agentId: 'Agent' });
  });

  it.each(['remote||', 'remote||host', 'remote||||Agent', 'remote||host||'])('refuses malformed %j', ref => {
    expect(() => remoteRunTarget(ref)).toThrow(/^Invalid remote run$/);
    expect(() => remoteRunTarget(ref, 'Invalid chat')).toThrow(/^Invalid chat$/);
  });

  it('accepts 256 characters independently for machine and run id but refuses 257', () => {
    const limit = 'x'.repeat(256);
    expect(remoteRunTarget(`remote||${limit}||${limit}`)).toStrictEqual({ machine: limit, agentId: limit });
    expect(() => remoteRunTarget(`remote||${limit}x||Agent`)).toThrow(/^Invalid remote run$/);
    expect(() => remoteRunTarget(`remote||host||${limit}x`)).toThrow(/^Invalid remote run$/);
  });
});

describe('remoteProjectRef', () => {
  it('returns null for a local project and decodes a safe remote project', () => {
    expect(remoteProjectRef('Project')).toBeNull();
    expect(remoteProjectRef(project)).toStrictEqual({ machine: 'host', projectId: 'Project' });
  });

  it('applies the shorter durable config id limit to projects', () => {
    const id = 'x'.repeat(200);
    expect(remoteProjectRef(`remote||host||${id}`)).toStrictEqual({ machine: 'host', projectId: id });
    expect(() => remoteProjectRef(`remote||host||${id}x`)).toThrow(/^Invalid remote project$/);
  });

  it.each([
    'remote||host', 'remote||||Project', `remote||${'x'.repeat(257)}||Project`,
    'remote||host||', 'remote||host||../Project', 'remote||host|| Project', 'remote||host||x@y',
  ])('refuses unsafe project %j', ref => {
    expect(() => remoteProjectRef(ref)).toThrow(/^Invalid remote project$/);
  });
});

describe('remoteDurableTarget', () => {
  it('returns null when all references are local', () => {
    expect(remoteDurableTarget('Project', 'Agent', '/work/tree')).toBeNull();
  });

  it.each([
    [project, 'Agent', ''],
    ['Project', agent, ''],
    ['Project', 'Agent', worktree],
    ['remote||', 'Agent', ''],
    ['Project', 'remote||', ''],
    ['Project', 'Agent', 'remote||'],
    [project, 'Agent', worktree],
    ['Project', agent, worktree],
    ['remote||host||../Project', agent, ''],
    [project, 'remote||host||../Agent', ''],
    [project, 'remote||other||Agent', ''],
    [project, agent, 'remote||other||/work/tree'],
    [project, agent, 'remote||host'],
  ])('refuses inconsistent or unsafe references (%j, %j, %j)', (projectRef, agentId, tree) => {
    expect(() => remoteDurableTarget(projectRef, agentId, tree)).toThrow(/^Invalid remote agent$/);
  });

  it('accepts matching machines with a matching, local or omitted worktree', () => {
    expect(remoteDurableTarget(project, agent, worktree)).toStrictEqual(target);
    expect(remoteDurableTarget(project, agent, '/work/tree')).toStrictEqual(target);
    expect(remoteDurableTarget(project, agent)).toStrictEqual(target);
  });
});
