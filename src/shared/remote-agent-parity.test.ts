import { describe, expect, it } from 'vitest';
import {
  GRANT_TOOLS_PATH, agentBackupPath, agentBackupRestorePath, agentCliConfigScopesPath,
  agentDeleteHelpersPreviewPath, agentGrantsPath, agentGrantsResetPath, agentGrantsUndoPath,
  agentHelpersPath, agentSessionNamePath, agentTurnOffOrchestrationPath, isValidFriendlySessionName,
  isValidGrantHistoryEntryId, isValidHelperProvider, isValidParityId, isValidParitySessionId,
} from './remote-agent-parity';

describe('remote agent identifiers', () => {
  it.each([
    ['project or agent', isValidParityId, 240],
    ['helper provider', isValidHelperProvider, 64],
    ['grant history entry', isValidGrantHistoryEntryId, 128],
  ] as const)('checks the alphabet, type and length of a %s id', (_, valid, max) => {
    expect(valid('A-0_z')).toBe(true);
    expect(valid('a'.repeat(max))).toBe(true);
    for (const value of [null, 7, '', 'a/b', 'two words', 'a'.repeat(max + 1)]) {
      expect(valid(value), String(value)).toBe(false);
    }
  });

  it('reserves embedded dots for project and agent ids', () => {
    expect(isValidParityId('project..1')).toBe(true);
    expect(isValidParityId('.')).toBe(false);
    expect(isValidParityId('..')).toBe(false);
    expect(isValidHelperProvider('a.b')).toBe(false);
    expect(isValidGrantHistoryEntryId('a.b')).toBe(false);
  });

  it('allows opaque session ids but rejects empty and traversal segments', () => {
    const full = '🚀'.repeat(512);
    expect(isValidParitySessionId('会話 #2')).toBe(true);
    expect(isValidParitySessionId(full)).toBe(true);
    for (const id of [null, '', '.', '..', 'a/b', 'a\\b', full + 'a']) {
      expect(isValidParitySessionId(id), String(id)).toBe(false);
    }
  });

  it('allows clearing and caps session names at 200 UTF-16 units', () => {
    const full = '🚀'.repeat(100);
    expect(isValidFriendlySessionName(null)).toBe(true);
    expect(isValidFriendlySessionName('')).toBe(true);
    expect(isValidFriendlySessionName('Réunion / projects')).toBe(true);
    expect(isValidFriendlySessionName(full)).toBe(true);
    expect(isValidFriendlySessionName(full + 'a')).toBe(false);
    expect(isValidFriendlySessionName(undefined)).toBe(false);
    expect(isValidFriendlySessionName(['label'])).toBe(false);
  });

  it('rejects control characters in both session fields', () => {
    for (const value of ['a\0b', 'a\x1fb', 'a\x7fb']) {
      expect(isValidParitySessionId(value), JSON.stringify(value)).toBe(false);
      expect(isValidFriendlySessionName(value), JSON.stringify(value)).toBe(false);
    }
  });
});

describe('remote agent routes', () => {
  const project = 'project/1';
  const agent = 'agent #2';
  const projectPath = '/api/v1/projects/project%2F1';
  const agentPath = projectPath + '/agents/agent%20%232';

  it('keeps backup, configuration and grant operations distinct and encodes each segment', () => {
    expect(GRANT_TOOLS_PATH).toBe('/api/v1/app/grant-tools');
    expect(agentBackupPath(project)).toBe(projectPath + '/agent-backup');
    expect(agentBackupRestorePath(project)).toBe(projectPath + '/agent-backup/restore');
    expect(agentCliConfigScopesPath(project, agent)).toBe(agentPath + '/cli-config-scopes');
    expect(agentTurnOffOrchestrationPath(project, agent)).toBe(agentPath + '/turn-off-orchestration');
    expect(agentGrantsPath(project, agent)).toBe(agentPath + '/grants');
    expect(agentGrantsResetPath(project, agent)).toBe(agentPath + '/grants/reset');
    expect(agentGrantsUndoPath(project, agent)).toBe(agentPath + '/grants/undo');
  });

  it('encodes the agent and session on the app-level name route', () => {
    expect(agentSessionNamePath(agent, 's?x=1%')).toBe('/api/v1/agents/agent%20%232/sessions/s%3Fx%3D1%25/name');
  });

  it('distinguishes omitted helper filters from explicit false values', () => {
    expect(agentHelpersPath(project, agent)).toBe(agentPath + '/helpers');
    expect(agentHelpersPath(project, agent, { recursive: false })).toBe(agentPath + '/helpers?recursive=false');
    expect(agentHelpersPath(project, agent, { includeDisposed: true })).toBe(agentPath + '/helpers?includeDisposed=true');
    expect(agentHelpersPath(project, agent, { recursive: true, includeDisposed: false }))
      .toBe(agentPath + '/helpers?recursive=true&includeDisposed=false');
  });

  it('previews the requested helper deletion choice', () => {
    expect(agentDeleteHelpersPreviewPath(project, agent, 'keep')).toBe(agentPath + '/delete-helpers-preview?choice=keep');
    expect(agentDeleteHelpersPreviewPath(project, agent, 'dispose')).toBe(agentPath + '/delete-helpers-preview?choice=dispose');
  });
});
