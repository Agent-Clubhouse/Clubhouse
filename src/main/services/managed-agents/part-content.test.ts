import { describe, expect, it } from 'vitest';
import type { McpAssetPayload, SkillAssetPayload } from '../../../shared/asset-catalog-types';
import type { ManagedMcpContent, ManagedSkillContent } from '../../../shared/managed-agents-types';
import { ManagedError } from './managed-errors';
import { contentToPayload, freeName, payloadToContent, previewOf, refuseEnvValues, refuseSkillFolderClash } from './part-content';

const stdio = { serverKey: 'search', transport: 'stdio' as const };
const remote = { serverKey: 'docs', transport: 'http' as const };
const skill: ManagedSkillContent = {
  kind: 'skill', skillName: 'lint',
  files: [{ path: 'SKILL.md', content: 'Read me' }, { path: 'bin/check', content: 'YQ==', encoding: 'base64', executable: true }],
};

describe('payloadToContent and contentToPayload', () => {
  it('round trips block text verbatim without persisting the kind', () => {
    const payload = { content: '  instructions\n' };
    const content = { kind: 'block' as const, ...payload };
    expect(payloadToContent('block', payload)).toStrictEqual({ content, droppedEnvValues: [] });
    expect(contentToPayload(content)).toStrictEqual(payload);
  });

  it('copies the ordered skill files and their metadata in both directions', () => {
    const payload = { skillName: skill.skillName, files: skill.files };
    const read = payloadToContent('skill', payload);
    expect(read).toStrictEqual({ content: skill, droppedEnvValues: [] });
    const written = contentToPayload(skill) as SkillAssetPayload;
    expect(written).toStrictEqual(payload);
    for (const files of [(read.content as ManagedSkillContent).files, written.files]) {
      expect(files).not.toBe(skill.files);
      files.forEach((file, i) => expect(file).not.toBe(skill.files[i]));
    }
  });

  it('reports every legacy env key but exposes only distinct names, explicit ones first', () => {
    const args = ['serve', '--quiet'];
    const payload = { ...stdio, command: 'run', args, envVars: ['PATH', 'TOKEN'], env: { TOKEN: 'private', REGION: 'east' } };
    const read = payloadToContent('mcp', payload);
    expect(read).toStrictEqual({
      content: { kind: 'mcp', ...stdio, command: 'run', args, envVars: ['PATH', 'TOKEN', 'REGION'] },
      droppedEnvValues: ['TOKEN', 'REGION'],
    });
    expect((read.content as ManagedMcpContent).args).not.toBe(args);
    expect(payload.env).toStrictEqual({ TOKEN: 'private', REGION: 'east' });
  });

  it('migrates literals even without an explicit name list and distinguishes empty from absent lists', () => {
    const content: ManagedMcpContent = { kind: 'mcp', ...remote, url: 'https://example.test' };
    const payload = { ...remote, url: content.url };
    expect(payloadToContent('mcp', { ...payload, env: { LANG: 'en' } }))
      .toStrictEqual({ content: { ...content, envVars: ['LANG'] }, droppedEnvValues: ['LANG'] });
    const envVars: string[] = [];
    expect(payloadToContent('mcp', { ...payload, envVars }))
      .toStrictEqual({ content: { ...content, envVars }, droppedEnvValues: [] });
    expect(payloadToContent('mcp', payload)).toStrictEqual({ content, droppedEnvValues: [] });
  });

  it.each<McpAssetPayload>([
    { ...stdio, command: '', args: [] },
    { ...remote, url: '' },
  ])('distinguishes empty $transport fields from absent ones in both directions', payload => {
    const content: ManagedMcpContent = { kind: 'mcp', ...payload };
    expect(payloadToContent('mcp', payload)).toStrictEqual({ content, droppedEnvValues: [] });
    expect(contentToPayload(content)).toStrictEqual(payload);
  });

  it('writes provided MCP fields, dropping empty environment maps and lists', () => {
    const local = { ...stdio, command: 'run', args: ['serve'], envVars: ['TOKEN'], env: { LANG: 'en' } };
    expect(contentToPayload({ kind: 'mcp', ...local })).toStrictEqual(local);
    const http = { ...remote, url: 'https://example.test' };
    expect(contentToPayload({ kind: 'mcp', ...http, envVars: [], env: {} })).toStrictEqual(http);
  });
});

describe('refuseEnvValues', () => {
  it('allows missing content, non-MCP parts, forwarded names and empty maps', () => {
    refuseEnvValues(undefined);
    const nonMcp = { ...skill, env: { MODE: 'unused' } };
    refuseEnvValues(nonMcp);
    refuseEnvValues({ kind: 'mcp', ...stdio, envVars: ['KEY'] });
    refuseEnvValues({ kind: 'mcp', ...remote, env: {} });
  });

  it('rejects even one key whose literal value is empty', () => {
    expect(() => refuseEnvValues({ kind: 'mcp', ...stdio, env: { KEY: '' } })).toThrow(ManagedError);
  });

  it('rejects literal values with the names to move, without echoing values', () => {
    const check = () => refuseEnvValues({ kind: 'mcp', ...stdio, env: { TOKEN: 'private', MODE: 'internal' } });
    expect(check).toThrow(ManagedError);
    expect(check).toThrow(expect.objectContaining({
      code: 'invalid',
      message: 'MCP servers keep variable names only, never values. List TOKEN, MODE under Environment (envVars) and set the values in your environment.',
    }));
  });
});

describe('previewOf', () => {
  it('collapses whitespace and trims before taking the first 200 characters', () => {
    expect(previewOf({ kind: 'block', content: ' \tOne\n  two \t' })).toBe('One two');
    expect(previewOf({ kind: 'block', content: ' \nA \t ' + 'b'.repeat(210) })).toBe('A ' + 'b'.repeat(198));
  });

  it('counts all skill files but shows at most the first four paths', () => {
    expect(previewOf({ ...skill, files: [] })).toBe('0 files: ');
    expect(previewOf({ ...skill, files: skill.files.slice(0, 1) })).toBe('1 file: SKILL.md');
    const files = ['a', 'b', 'c', 'd', 'e'].map(path => ({ path, content: 'hidden' }));
    expect(previewOf({ ...skill, files })).toBe('5 files: a, b, c, d');
  });

  it('joins nonempty stdio fields and uses only the URL for remote transports', () => {
    expect(previewOf({ kind: 'mcp', ...stdio, command: 'run', args: ['', 'serve', ''] })).toBe('run serve');
    expect(previewOf({ kind: 'mcp', ...stdio })).toBe('');
    expect(previewOf({ kind: 'mcp', ...remote, url: 'https://example.test' })).toBe('https://example.test');
    expect(previewOf({ kind: 'mcp', ...remote, transport: 'sse', url: 'https://example.test/events' })).toBe('https://example.test/events');
    expect(previewOf({ kind: 'mcp', ...remote })).toBe('');
  });
});

describe('freeName', () => {
  it('keeps the requested spelling and chooses the first free suffix starting at 2', () => {
    expect(freeName('Build', new Set())).toBe('Build');
    expect(freeName('Build', new Set(['build']))).toBe('Build 2');
    expect(freeName('Build', new Set(['build', 'build 2', 'build 4']))).toBe('Build 3');
  });

  it('tries 999 before falling back to the current timestamp', () => {
    const taken = new Set(['build', ...Array.from({ length: 997 }, (_, i) => `build ${i + 2}`)]);
    expect(freeName('Build', taken)).toBe('Build 999');
    taken.add('build 999');
    const before = Date.now();
    const fallback = freeName('Build', taken);
    expect(fallback).toMatch(/^Build \d+$/);
    const timestamp = Number(fallback.slice('Build '.length));
    expect(timestamp).toBeGreaterThanOrEqual(before);
    expect(timestamp).toBeLessThanOrEqual(Date.now());
  });
});

describe('refuseSkillFolderClash', () => {
  it('allows distinct folders but names both skills and the conflicting folder regardless of case', () => {
    const skills = [{ name: 'Original', skillName: 'lint' }, { name: 'Build', skillName: 'compile' }];
    refuseSkillFolderClash(skills);
    const check = () => refuseSkillFolderClash([...skills, { name: 'Fork', skillName: 'Lint' }]);
    expect(check).toThrow(ManagedError);
    expect(check).toThrow(expect.objectContaining({ code: 'invalid', message: 'Original and Fork both install to Lint/. Pick one.' }));
  });
});
