import { describe, expect, it, vi } from 'vitest';
import { getShellEnvironment } from '../util/shell';
import { joinedPrompt, modelArgs, openAiEnv, resumeArgs, toolArgs } from './cli-args';

vi.mock('../util/shell', () => ({ getShellEnvironment: vi.fn() }));

describe('resumeArgs', () => {
  it.each([false, undefined])('ignores a session id when resume is %s', (resume) => {
    expect(resumeArgs({ resume, sessionId: 'session' })).toEqual([]);
  });

  it('passes the id verbatim with the default or provider-specific flag', () => {
    const opts = { resume: true, sessionId: ' session ' };
    expect(resumeArgs(opts)).toEqual(['--resume', ' session ']);
    expect(resumeArgs(opts, '--session')).toEqual(['--session', ' session ']);
  });

  it.each(['', undefined])('continues the latest session for id %j', (sessionId) => {
    expect(resumeArgs({ resume: true, sessionId }, '--session')).toEqual(['--continue']);
  });
});

describe('modelArgs', () => {
  it.each([undefined, '', 'default'])('leaves the model to the CLI for %j', (model) => {
    expect(modelArgs(model)).toEqual([]);
  });

  it.each(['provider/model', 'Default', ' model '])('passes model %j verbatim', (model) => {
    expect(modelArgs(model)).toEqual(['--model', model]);
  });
});

describe('toolArgs', () => {
  it('omits the flag when no tools are given', () => {
    expect(toolArgs('--allow', undefined)).toEqual([]);
    expect(toolArgs('--allow', [])).toEqual([]);
  });

  it('repeats the flag in tool order, including duplicates', () => {
    expect(toolArgs('--allow', ['Read', 'Bash(git status)', 'Read', 'Edit'])).toEqual([
      '--allow', 'Read', '--allow', 'Bash(git status)', '--allow', 'Read', '--allow', 'Edit',
    ]);
  });
});

describe('joinedPrompt', () => {
  it.each([
    [{ systemPrompt: 'Rules', mission: 'Task' }, 'Rules\n\nTask'],
    [{ systemPrompt: '  Rules\n', mission: '  Task ' }, '  Rules\n\n\n  Task '],
    [{ systemPrompt: 'Rules' }, 'Rules'],
    [{ mission: 'Task' }, 'Task'],
    [{ systemPrompt: '', mission: 'Task' }, 'Task'],
    [{ systemPrompt: 'Rules', mission: '' }, 'Rules'],
    [{}, ''],
    [{ systemPrompt: '', mission: '' }, ''],
  ] as const)('joins the supplied parts of %j with a blank line', (opts, expected) => {
    expect(joinedPrompt(opts)).toBe(expected);
  });
});

describe('openAiEnv', () => {
  const key = { OPENAI_API_KEY: 'test-key' };
  const url = { OPENAI_BASE_URL: 'https://example.test/v1' };

  it.each([
    { ...key, ...url }, key, url, {},
  ])('passes only the supplied OpenAI settings %j', (settings) => {
    vi.mocked(getShellEnvironment).mockReturnValue({ PATH: '/bin', OTHER_TOKEN: 'private', ...settings });
    expect(openAiEnv()).toStrictEqual(settings);
  });

  it('omits empty settings', () => {
    vi.mocked(getShellEnvironment).mockReturnValue({ OPENAI_API_KEY: '', OPENAI_BASE_URL: '' });
    expect(openAiEnv()).toStrictEqual({});
  });
});
