import { describe, it, expect, beforeEach } from 'vitest';
import { clearHookSessionIds, noteHookSessionId, peekHookSessionId, takeHookSessionId } from './hook-session-ids';

describe('hook-reported session ids', () => {
  beforeEach(() => clearHookSessionIds());

  it('gives the latest id reported during the run, once', () => {
    noteHookSessionId('a1', 'antigravity-cli', 'conv-1', 1000);
    noteHookSessionId('a1', 'antigravity-cli', 'conv-2', 2000);
    expect(takeHookSessionId('a1', 'antigravity-cli', 500)).toBe('conv-2');
    expect(takeHookSessionId('a1', 'antigravity-cli', 500)).toBeUndefined();
  });

  it('keeps the first id of a run that says so, and takes the next run\'s', () => {
    noteHookSessionId('a1', 'claude-code', 'own', 1000, { id: 'run-1' });
    noteHookSessionId('a1', 'claude-code', 'other', 2000, { id: 'run-1' });
    expect(takeHookSessionId('a1', 'claude-code', 500)).toBe('own');
    noteHookSessionId('a1', 'claude-code', 'own', 1000, { id: 'run-1' });
    noteHookSessionId('a1', 'claude-code', 'next', 3000, { id: 'run-2' });
    expect(takeHookSessionId('a1', 'claude-code', 2500)).toBe('next');
  });

  it('takes a new id from a prompt between turns, and none from inside one', () => {
    const hook = (id: string, turn?: 'started' | 'running' | 'ended') => noteHookSessionId('a1', 'claude-code', id, 1000, { id: 'run-1', turn });
    const taken = () => takeHookSessionId('a1', 'claude-code', 0);
    // Started from the agent's shell, twice in one turn, each a whole turn of its own.
    const nested = () => { for (const id of ['n1', 'n2']) { hook(id, 'started'); hook(id, 'running'); hook(id, 'ended'); } };
    const first = () => { hook('own', 'started'); hook('own', 'running'); nested(); };
    first();
    expect(taken()).toBe('own');
    first();
    hook('own', 'ended');
    hook('own');
    hook('new', 'running');
    hook('new', 'started');
    nested();
    expect(taken()).toBe('new');
  });

  it('shows a live run its id without taking it, and never an earlier run\'s', () => {
    noteHookSessionId('a1', 'claude-code', 'own', 1000, { id: 'run-1' });
    expect(peekHookSessionId('a1', 'claude-code', 'run-1')).toBe('own');
    expect(peekHookSessionId('a1', 'claude-code', 'run-2')).toBeUndefined();
    expect(peekHookSessionId('a1', 'claude-code', undefined)).toBeUndefined();
    expect(peekHookSessionId('a1', 'codex-cli', 'run-1')).toBeUndefined();
    noteHookSessionId('a2', 'antigravity-cli', 'conv', 1000);
    expect(peekHookSessionId('a2', 'antigravity-cli', undefined)).toBeUndefined();
    expect(takeHookSessionId('a1', 'claude-code', 0)).toBe('own');
  });

  it('shows no id after a prompt with another one, until its own reports again', () => {
    const hook = (id: string, turn: 'started' | 'running' | 'ended') => noteHookSessionId('a1', 'claude-code', id, 1000, { id: 'run-1', turn });
    const shown = () => peekHookSessionId('a1', 'claude-code', 'run-1');
    hook('A', 'started');
    hook('A', 'running');
    expect(shown()).toBe('A');
    hook('B', 'started');
    expect(shown()).toBeUndefined();
    hook('B', 'ended');
    expect(shown()).toBeUndefined();
    // B was started from the agent's shell and has finished.
    hook('A', 'running');
    expect(shown()).toBe('A');
    hook('B', 'started');
    expect(takeHookSessionId('a1', 'claude-code', 0)).toBe('A');
  });

  it('never gives an earlier run\'s id or another provider\'s', () => {
    noteHookSessionId('a1', 'antigravity-cli', 'old', 1000);
    expect(takeHookSessionId('a1', 'antigravity-cli', 1001)).toBeUndefined();
    noteHookSessionId('a1', 'antigravity-cli', 'conv', 2000);
    expect(takeHookSessionId('a1', 'codex-cli', 0)).toBeUndefined();
    expect(takeHookSessionId('a1', 'antigravity-cli', 0)).toBeUndefined();
  });
});
