import Ajv from 'ajv';
import { sanitizeGeminiToolSchema as sanitizeForGemini } from '../gemini-tool-schema';
import { AGENT_ARTIFACT_CAPS } from '../../../../shared/agent-artifact-types';
import type { McpToolDefinition } from '../types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpToolResult } from '../types';
const mocks = vi.hoisted(() => ({ register: vi.fn(), get: vi.fn(), publish: vi.fn(), list: vi.fn(), data: vi.fn(), commentsList: vi.fn(), commentReply: vi.fn(), command: vi.fn(), shared: vi.fn(), chat: vi.fn() }));
vi.mock('../tool-registry', () => ({ registerGlobalTool: mocks.register }));
vi.mock('../../agent-registry', () => ({ agentRegistry: { get: mocks.get } }));
vi.mock('../../agent-artifact/manager', () => ({ agentArtifactManager: () => ({ publish: mocks.publish, list: mocks.list, agentData: mocks.data, agentCommentsList: mocks.commentsList, agentCommentReply: mocks.commentReply }) }));
vi.mock('../../agent-panel-mcp-bridge', () => ({ commandPane: mocks.command }));
vi.mock('../../agent-artifact/dispatcher-visibility', () => ({ listDispatcherArtifacts: mocks.shared }));
vi.mock('../dispatcher-gate', () => ({ isTrackedDispatcherChat: mocks.chat }));
import { registerArtifactTools } from './artifact-tools';
type Handler = (agentId: string, args: Record<string, unknown>) => Promise<McpToolResult>;
function handler(name: string): Handler { return mocks.register.mock.calls.find(call => call[0] === name)![2] as Handler; }
const names = ['artifact_show', 'artifact_list', 'artifact_data_list', 'artifact_data_get', 'artifact_data_set', 'artifact_comments_list', 'artifact_comment_reply'];
describe('own-agent artifact tools', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.get.mockReturnValue({ nonce: 'live' });
    mocks.publish.mockResolvedValue({ artifactId: 'own', version: 2, title: 'Chart', bytes: 200, fileCount: 3 });
    mocks.list.mockReturnValue([{ agentId: 'caller', artifactId: 'own' }, { agentId: 'foreign', artifactId: 'secret' }]);
    mocks.data.mockReturnValue({ untrusted: true, content: 'framed revision and value' });
    mocks.commentsList.mockReturnValue({ untrusted: true, content: 'framed threads' });
    mocks.commentReply.mockResolvedValue({ artifactId: 'own', threadId: '11111111-1111-4111-8111-111111111111', replyId: '22222222-2222-4222-8222-222222222222', createdAt: 42 });
    mocks.command.mockReturnValue({ open: true });
    registerArtifactTools();
  });
  it('registers seven closed own-agent tools without grants in the existing restricted panel group', () => {
    expect(mocks.register.mock.calls.map(call => call[0])).toEqual(names);
    for (const call of mocks.register.mock.calls) {
      expect(call[3]).toEqual({ grant: [], group: 'agentPanel' });
      expect(call[1].inputSchema.additionalProperties).toBe(false);
      expect(call[1].description).toContain("calling agent's own panel/artifacts");
      expect(call[1].description).toContain('Foreign agent');
    }
  });
  it('publishes through authenticated admission and opens only that owner at the published version', async () => {
    const result = await handler('artifact_show')('caller', { path: 'report', title: 'Chart', artifactId: 'own' });
    expect(mocks.publish).toHaveBeenCalledWith('caller', 'live', 'report', 'Chart', 'own');
    expect(mocks.command).toHaveBeenCalledWith('caller', { surface: 'artifacts', artifactId: 'own', title: 'Chart', version: 2 });
    expect(JSON.parse(result.content[0].text!)).toEqual({ artifactId: 'own', version: 2, title: 'Chart', bytes: 200, fileCount: 3 });
  });
  it('passes through publish warnings without making them a refusal', async () => {
    const warnings = ['CSP blocks inline on*= event handlers. Use addEventListener.'];
    mocks.publish.mockResolvedValueOnce({ artifactId: 'own', version: 1, title: 'Chart', warnings });
    const result = await handler('artifact_show')('caller', { path: 'report', title: 'Chart' });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.content[0].text!)).toMatchObject({ warnings });
    expect(mocks.command).toHaveBeenCalledOnce();
  });
  it('lists only caller artifacts', async () => {
    const result = await handler('artifact_list')('caller', {});
    expect(JSON.parse(result.content[0].text!)).toEqual([{ agentId: 'caller', artifactId: 'own' }]);
  });
  it('lists what the Dispatcher may open for its chat only, and nothing once its session changed', async () => {
    const rows = [{ agentId: 'caller', artifactId: 'own' }, { agentId: 'worker', artifactId: 'report', shared: true, ownerName: 'webapp-lead' }];
    mocks.shared.mockResolvedValue(rows);
    await handler('artifact_list')('caller', {});
    expect(mocks.shared).not.toHaveBeenCalled();
    mocks.chat.mockImplementation((id: string) => id === 'caller');
    expect(JSON.parse((await handler('artifact_list')('caller', {})).content[0].text!)).toEqual(rows);
    expect(mocks.shared).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'caller');
    mocks.shared.mockImplementation(async () => { mocks.get.mockReturnValue({ nonce: 'new' }); return rows; });
    expect((await handler('artifact_list')('caller', {})).isError).toBe(true);
  });
  it.each(names)('rejects foreign targeting arguments before touching artifacts: %s', async name => {
    expect((await handler(name)('caller', { agentId: 'victim', target: 'secret' })).isError).toBe(true);
    expect(mocks.publish).not.toHaveBeenCalled(); expect(mocks.list).not.toHaveBeenCalled(); expect(mocks.data).not.toHaveBeenCalled();
  });
  it('preserves data-store framing, read-watermarks and pagination by forwarding exact operations', async () => {
    const result = await handler('artifact_data_get')('caller', { artifactId: 'own', key: 'one' });
    expect(mocks.data).toHaveBeenLastCalledWith('caller', 'live', 'own', { op: 'get', key: 'one' });
    expect(JSON.parse(result.content[0].text!)).toEqual({ untrusted: true, content: 'framed revision and value' });
    await handler('artifact_data_list')('caller', { artifactId: 'own', prefix: 'x', cursor: 'after', limit: 4 });
    expect(mocks.data).toHaveBeenLastCalledWith('caller', 'live', 'own', { op: 'list', prefix: 'x', cursor: 'after', limit: 4 });
    await handler('artifact_data_set')('caller', { artifactId: 'own', key: 'one', valueJson: '{"saved":true}' });
    expect(mocks.data).toHaveBeenLastCalledWith('caller', 'live', 'own', { op: 'set', key: 'one', value: { saved: true } });
  });
  it('never opens on failed admission, foreign IDs, quota or rate refusal', async () => {
    mocks.publish.mockRejectedValue(new Error('private/worktree'));
    const result = await handler('artifact_show')('caller', { path: 'report', title: 'Chart' });
    expect(result.isError).toBe(true); expect(result.content[0].text).not.toContain('private/worktree'); expect(mocks.command).not.toHaveBeenCalled();
    mocks.data.mockImplementation(() => { throw new Error('foreign'); });
    expect((await handler('artifact_data_get')('caller', { artifactId: 'foreign', key: 'one' })).isError).toBe(true);
  });
  it('never commands a newly authenticated session after publication awaits', async () => {
    mocks.publish.mockImplementation(async () => { mocks.get.mockReturnValue({ nonce: 'new' }); return { artifactId: 'own', version: 2 }; });
    expect((await handler('artifact_show')('caller', { path: 'report', title: 'Chart' })).isError).toBe(true);
    expect(mocks.command).not.toHaveBeenCalled();
  });
  it('requires a live authenticated nonce even for listing', async () => {
    mocks.get.mockReturnValue({});
    expect((await handler('artifact_list')('caller', {})).isError).toBe(true);
    expect(mocks.list).not.toHaveBeenCalled();
  });
  const jsonValues = [
    { valueJson: '7', value: 7 }, { valueJson: 'true', value: true }, { valueJson: 'null', value: null },
    { valueJson: '[1, "a"]', value: [1, 'a'] }, { valueJson: '{"nested": 2}', value: { nested: 2 } }, { valueJson: '"text"', value: 'text' },
  ];
  it.each(jsonValues)('preserves the encoded JSON type through strict Gemini schemas: $valueJson', async ({ valueJson, value }) => {
    const schema = mocks.register.mock.calls.find(call => call[0] === 'artifact_data_set')![1].inputSchema as McpToolDefinition['inputSchema'];
    const sanitized = sanitizeForGemini(schema);
    expect(schema.required).toEqual(['artifactId', 'key', 'valueJson']);
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties).not.toHaveProperty('value');
    expect(sanitized.properties?.valueJson).toEqual(schema.properties?.valueJson);
    expect(sanitized.properties?.valueJson).toMatchObject({ type: 'string' });
    const args = { artifactId: 'own', key: 'one', valueJson };
    const validate = new Ajv({ strict: true }).compile({ ...sanitized, additionalProperties: false });
    expect(validate(args)).toBe(true);
    mocks.data.mockImplementation((_agent: string, _nonce: string, _artifact: string, operation: { value: unknown }) => ({ untrusted: true, content: JSON.stringify(operation.value) }));
    const result = await handler('artifact_data_set')('caller', args);
    expect(result.isError).not.toBe(true);
    expect(mocks.data).toHaveBeenCalledExactlyOnceWith('caller', 'live', 'own', { op: 'set', key: 'one', value });
    expect(JSON.parse(JSON.parse(result.content[0].text!).content)).toEqual(value);
  });
  it.each(['', '{', 'NaN', '1e400', '{"__proto__": 1}'])('refuses malformed or invalid JSON without touching storage: %s', async valueJson => {
    const result = await handler('artifact_data_set')('caller', { artifactId: 'own', key: 'one', valueJson });
    expect(result.isError).toBe(true); expect(result.content[0].text).toContain('ARTIFACT_REQUEST_REFUSED');
    expect(mocks.data).not.toHaveBeenCalled();
  });
  it('bounds encoded UTF-8 bytes and the request envelope before parsing', async () => {
    for (const valueJson of [
      ' '.repeat(AGENT_ARTIFACT_CAPS.valueBytes + 1),
      '"' + 'é'.repeat(AGENT_ARTIFACT_CAPS.valueBytes / 2) + '"',
      JSON.stringify('\\'.repeat((AGENT_ARTIFACT_CAPS.valueBytes - 2) / 2)),
    ]) {
      const result = await handler('artifact_data_set')('caller', { artifactId: 'own', key: 'one', valueJson });
      expect(result.isError).toBe(true); expect(result.content[0].text).toContain('ARTIFACT_REQUEST_REFUSED');
    }
    expect(mocks.data).not.toHaveBeenCalled();
  });
  it('refuses the legacy untyped value field before it reaches storage', async () => {
    expect((await handler('artifact_data_set')('caller', { artifactId: 'own', key: 'one', value: NaN })).isError).toBe(true);
    expect(mocks.data).not.toHaveBeenCalled();
  });
  it('lists framed comments with optional pagination and posts bounded replies through authenticated manager methods', async () => {
    const listed = await handler('artifact_comments_list')('caller', { artifactId: 'own' });
    expect(listed.isError).toBeFalsy();
    expect(mocks.commentsList).toHaveBeenCalledWith('caller', 'live', 'own');
    expect(JSON.parse(listed.content[0].text!)).toEqual({ untrusted: true, content: 'framed threads' });

    const paged = await handler('artifact_comments_list')('caller', {
      artifactId: 'own',
      threadId: '11111111-1111-4111-8111-111111111111',
      cursor: '11111111-1111-4111-8111-111111111111',
      limit: 10,
    });
    expect(paged.isError).toBeFalsy();
    expect(mocks.commentsList).toHaveBeenLastCalledWith('caller', 'live', 'own', {
      threadId: '11111111-1111-4111-8111-111111111111',
      cursor: '11111111-1111-4111-8111-111111111111',
      limit: 10,
    });
    expect((await handler('artifact_comments_list')('caller', { artifactId: 'own', limit: 51 })).isError).toBe(true);

    // Comment tool descriptions accurately reflect both owner and human-mentioned collaborator access.
    for (const commentTool of ['artifact_comments_list', 'artifact_comment_reply']) {
      const desc = mocks.register.mock.calls.find(call => call[0] === commentTool)![1].description as string;
      expect(desc).toContain('@mentioned');
      expect(desc).not.toContain('ONLY on the calling agent');
    }

    const replied = await handler('artifact_comment_reply')('caller', {
      artifactId: 'own',
      threadId: '11111111-1111-4111-8111-111111111111',
      message: 'Updated spacing and published v2.',
    });
    expect(replied.isError).toBeFalsy();
    expect(mocks.commentReply).toHaveBeenCalledWith('caller', 'live', 'own', '11111111-1111-4111-8111-111111111111', 'Updated spacing and published v2.');
    expect(JSON.parse(replied.content[0].text!)).toMatchObject({ artifactId: 'own', replyId: '22222222-2222-4222-8222-222222222222' });

    expect((await handler('artifact_comment_reply')('caller', { artifactId: 'own', threadId: 't1', message: '   ' })).isError).toBe(true);
    expect((await handler('artifact_comment_reply')('caller', { artifactId: 'own', threadId: 't1', message: 'x'.repeat(8193) })).isError).toBe(true);
    expect((await handler('artifact_comment_reply')('caller', { artifactId: 'own', threadId: 't1', message: 'hi', mentions: ['victim'] })).isError).toBe(true);
    expect(mocks.commentReply).toHaveBeenCalledTimes(1);
  });
});
