import { describe, expect, expectTypeOf, it } from 'vitest';
import type { ClaudeChatEvent, ClaudeChatEventBody, ClaudePermissionMode, ClaudePermissionUpdate, ClaudeUsage } from './events';
import { ClaudeNormalizer } from './normalizer';

type Body<K extends ClaudeChatEventBody['kind']> = Extract<ClaudeChatEventBody, { kind: K }>;

// events.ts is a type-only contract. Check its exported shapes at compile time and
// exercise the driver boundary that produces those events at runtime.
describe('Claude chat event contract', () => {
  it('stamps transport events with the parent session, including requests before init', () => {
    const driver = new ClaudeNormalizer();
    expectTypeOf<ClaudePermissionMode>().toEqualTypeOf<
      'default' | 'acceptEdits' | 'bypassPermissions' | 'plan' | 'dontAsk' | 'auto'
    >();
    expectTypeOf<ClaudePermissionUpdate>().toExtend<{ type: string }>();
    expectTypeOf<Body<'permission_request'>>().toExtend<{ requestId: string }>();
    expectTypeOf<ClaudeChatEvent>().toExtend<{ sessionId: string }>();
    const request: Body<'permission_request'> = {
      kind: 'permission_request', requestId: 'req', toolName: 'Write', input: { path: 'a' },
      decisionReasonCode: 'wide_removal', suggestions: [{ type: 'setMode', mode: 'plan' }],
    };
    expect(driver.emit(request)).toEqual({ ...request, sessionId: '' });
    driver.normalize({ type: 'system', subtype: 'init', session_id: 'parent' });
    driver.normalize({ type: 'system', subtype: 'init', session_id: 'child', parent_tool_use_id: 'tool' });
    expect(driver.emit({ kind: 'permission_cancelled', requestId: 'req' })).toEqual({
      kind: 'permission_cancelled', sessionId: 'parent', requestId: 'req',
    });
  });

  it('distinguishes unknown inventory from a reported empty list', () => {
    const driver = new ClaudeNormalizer();
    expectTypeOf<Body<'session_started'>['mcpTools']>().toEqualTypeOf<string[] | null | undefined>();
    expectTypeOf<NonNullable<Body<'session_started'>['mcpServers']>[number]>().toExtend<{ name: string; status: string }>();
    const init = { type: 'system', subtype: 'init', session_id: 's', model: 'm', permissionMode: 'plan', claude_code_version: '1' };
    expect(driver.normalize(init)).toMatchObject([{ kind: 'session_started', skills: null, mcpTools: null }]);
    const session: ClaudeChatEvent = {
      kind: 'session_started', sessionId: 's', model: 'm', permissionMode: 'plan', cliVersion: '1',
      skills: [], mcpTools: [], mcpServers: [{ name: 'tools', status: 'failed', error: 'offline' }],
    };
    expect(driver.normalize({ ...init, tools: [], skills: [], mcp_servers: session.mcpServers })).toEqual([session]);
  });

  it('preserves a failed tool result, its parent and its images', () => {
    const driver = new ClaudeNormalizer();
    expectTypeOf<Body<'tool_call_update'>['result']>().toBeUnknown();
    expectTypeOf<Body<'tool_call_update'>['status']>().toEqualTypeOf<'completed' | 'failed'>();
    driver.normalize({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool', name: 'Read', input: {} }] } });
    const [update] = driver.normalize({
      type: 'user', parent_tool_use_id: 'parent', tool_use_result: { detail: 1 },
      message: { content: [{
        type: 'tool_result', tool_use_id: 'tool', is_error: true, content: [
          { type: 'text', text: 'failed' }, { type: 'image', source: { type: 'base64', data: 'AA==' } },
        ],
      }] },
    });
    const expected: Body<'tool_call_update'> = {
      kind: 'tool_call_update', toolCallId: 'tool', parentToolCallId: 'parent', name: 'Read', status: 'failed',
      content: 'failed', images: [{ type: 'image', mimeType: 'image/png', data: 'AA==' }], result: { detail: 1 },
    };
    expect(update).toEqual({ ...expected, sessionId: '' });
  });

  it('keeps raw input receipts separate from usage and both stop reasons', () => {
    const driver = new ClaudeNormalizer();
    expectTypeOf<Body<'input_receipt'>['inputIds']>().toBeUnknown();
    expectTypeOf<ClaudeUsage>().toExtend<Record<keyof ClaudeUsage, number>>();
    const usage: ClaudeUsage = { inputTokens: 4, outputTokens: 3, cacheReadInputTokens: 2, cacheCreationInputTokens: 1 };
    const events = driver.normalize({
      type: 'result', session_id: 's', subtype: 'error', is_error: true, user_message_uuids: [3, 'id'],
      stop_reason: 'max_tokens', terminal_reason: 'api_error',
      usage: { input_tokens: 4, output_tokens: 3, cache_read_input_tokens: 2, cache_creation_input_tokens: 1 },
    });
    expect(events).toEqual([
      { kind: 'input_receipt', sessionId: 's', inputIds: [3, 'id'] },
      { kind: 'turn_ended', sessionId: 's', subtype: 'error', isError: true, stopReason: 'max_tokens', terminalReason: 'api_error', usage },
    ] satisfies ClaudeChatEvent[]);
  });

  it('allows uncorrelated chunks but requires message ids on completed text', () => {
    const driver = new ClaudeNormalizer();
    expectTypeOf<Body<'message'>>().toExtend<{ messageId: string }>();
    const chunk: Body<'message_chunk'> = { kind: 'message_chunk', text: 'hi' };
    expect(driver.normalize({
      type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hi' } },
    })).toEqual([{ ...chunk, sessionId: '' }]);
    expect(driver.normalize({ type: 'assistant', message: { id: 'reply', content: [{ type: 'text', text: 'hi' }] } }))
      .toEqual([{ kind: 'message', messageId: 'reply', text: 'hi', sessionId: '' }]);
  });

  it('keeps command metadata on replacement and requires model efforts at initialization', () => {
    expectTypeOf<Body<'initialized'>['models'][number]>().toExtend<{ efforts: string[] }>();
    const driver = new ClaudeNormalizer();
    const commands = [{ name: 'clear', builtin: true }];
    expect(driver.normalize({ type: 'system', subtype: 'commands_changed', commands })).toEqual([
      { kind: 'commands_changed', sessionId: '', commands },
    ] satisfies ClaudeChatEvent[]);
  });

  it('separates progress and warnings from a successful compaction boundary', () => {
    expectTypeOf<Body<'compaction'>['phase']>().toEqualTypeOf<'started' | 'failed'>();
    expectTypeOf<Body<'notice'>['level']>().toEqualTypeOf<'info' | 'warn'>();
    const driver = new ClaudeNormalizer();
    expect(driver.normalize({ type: 'system', subtype: 'status', status: 'compacting' }))
      .toEqual([{ kind: 'compaction', phase: 'started', sessionId: '' }]);
    expect(driver.normalize({ type: 'system', subtype: 'notification', priority: 'high', text: 'low space' }))
      .toMatchObject([{ kind: 'notice', level: 'warn', message: 'low space' }]);
    expect(driver.normalize({ type: 'system', subtype: 'compact_boundary' })).toEqual([{ kind: 'compacted', sessionId: '' }]);
  });

  it('distinguishes a retry without headers and a nonfatal API error from process exit', () => {
    expectTypeOf<Body<'error'>>().toExtend<{ fatal: boolean }>();
    const driver = new ClaudeNormalizer();
    expect(driver.normalize({ type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 3, no_response: {} }))
      .toEqual([{ kind: 'api_retry', sessionId: '', attempt: 1, maxRetries: 3, noResponse: true }] satisfies ClaudeChatEvent[]);
    expect(driver.normalize({ type: 'assistant', error: 'rate_limit' })).toMatchObject([{ kind: 'error', fatal: false }]);
    expect(driver.emit({ kind: 'session_ended', exitCode: 1, signal: null }))
      .toEqual({ kind: 'session_ended', sessionId: '', exitCode: 1, signal: null });
  });
});
