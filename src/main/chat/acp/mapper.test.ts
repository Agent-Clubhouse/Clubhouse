import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  AcpUpdateMapper, configChoices, currentModel, hasUnshownToolContent, toAcpMcpServers, toAcpPrompt,
  toChatQuestions, toElicitationContent, toPermissionOptions, toStopReason, toToolContent,
} from './mapper';
import type { CreateElicitationRequest, ElicitationProperty, SessionConfigOption } from './protocol';

describe('outgoing ACP values', () => {
  it('keeps block order and only embeds negotiated content', () => {
    const image = { type: 'image', mimeType: 'image/png', data: 'AA==', path: 'my photo.png', name: 'Photo' } as const;
    const resource = { type: 'resource', uri: 'doc:1', text: '', mimeType: 'text/plain' } as const;
    const content = [{ type: 'text' as const, text: 'see', contextOnly: true as const }, image, resource];
    expect(toAcpPrompt(content, { image: true, embeddedContext: true })).toStrictEqual([
      { type: 'text', text: 'see' }, { type: 'image', data: image.data, mimeType: image.mimeType },
      { type: 'resource', resource: { uri: 'doc:1', text: '', mimeType: 'text/plain' } },
    ]);
    expect(toAcpPrompt(content, { image: false, embeddedContext: false })).toStrictEqual([
      { type: 'text', text: 'see' },
      { type: 'resource_link', uri: pathToFileURL(image.path).href, name: 'Photo', mimeType: image.mimeType },
      { type: 'resource_link', uri: 'doc:1', name: 'doc:1', mimeType: 'text/plain' },
    ]);
    expect(() => toAcpPrompt([{ type: 'image', mimeType: 'image/png' }], { image: true, embeddedContext: true })).toThrow(/no file/);
  });

  it('preserves provider URIs but treats drive letters as paths and prefers the local image', () => {
    const drive = 'C:\\work\\a b.png';
    const mimeType = 'image/png';
    expect(toAcpPrompt([
      { type: 'image', uri: 'asset:remote', mimeType },
      { type: 'image', uri: 'asset:remote', path: drive, mimeType },
      { type: 'file', path: 'git+ssh://host/project/file' },
    ], { image: true, embeddedContext: false })).toStrictEqual([
      { type: 'resource_link', uri: 'asset:remote', name: 'asset:remote', mimeType },
      { type: 'resource_link', uri: pathToFileURL(drive).href, name: 'a b.png', mimeType },
      { type: 'resource_link', uri: 'git+ssh://host/project/file', name: 'file' },
    ]);
  });

  it('only sends string environment entries to stdio servers', () => {
    expect(toAcpMcpServers(undefined)).toEqual([]);
    expect(toAcpMcpServers({
      a: { command: 'node', args: ['a'], env: { EMPTY: '', N: 2, BAD: null, KEY: 'value' } },
      b: { command: 'python', args: [], env: 'bad' },
    })).toEqual([
      { name: 'a', command: 'node', args: ['a'], env: [{ name: 'EMPTY', value: '' }, { name: 'KEY', value: 'value' }] },
      { name: 'b', command: 'python', args: [], env: [] },
    ]);
  });

  it('recognizes only schema stop reasons and keeps opaque permission IDs separate from labels', () => {
    expect(['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled'].map(toStopReason))
      .toEqual(['end_turn', 'max_tokens', 'max_turns', 'refusal', 'cancelled']);
    for (const reason of ['future', 'constructor', null, ['end_turn']]) expect(toStopReason(reason)).toBeUndefined();
    expect(toPermissionOptions([
      { optionId: 'r', kind: 'reject_once', name: 'No' }, { optionId: 'a', kind: 'allow_always', name: 'Yes' },
    ])).toEqual([{ optionId: 'r', kind: 'reject_once', label: 'No' }, { optionId: 'a', kind: 'allow_always', label: 'Yes' }]);
  });
});

describe('session updates', () => {
  const chunk = (messageId?: unknown, sessionUpdate = 'agent_message_chunk') =>
    ({ sessionUpdate, messageId, content: { type: 'text', text: 'hello' } });

  it('groups adjacent chunks, follows supplied ids and breaks on thought, tool start and turn boundaries', () => {
    const mapper = new AcpUpdateMapper('antigravity_acp');
    const check = (input: ReturnType<typeof chunk>, id: string) => {
      expect(mapper.map(input)).toStrictEqual({
        effects: {}, drafts: [{ type: input.sessionUpdate, data: { messageId: id, text: 'hello' } }],
      });
    };
    check(chunk(''), 'acp-m1');
    check(chunk(), 'acp-m1');
    check(chunk('native'), 'acp-native');
    check(chunk(), 'acp-native');
    check(chunk(null, 'agent_thought_chunk'), 'acp-m2');
    check(chunk(), 'acp-m3');
    mapper.map({ sessionUpdate: 'tool_call', toolCallId: 't' });
    check(chunk(), 'acp-m4');
    mapper.breakRun();
    check(chunk(), 'acp-m5');
  });

  it('reports unknown and unsupported fields, but ignores echoes and malformed known payloads', () => {
    const mapper = new AcpUpdateMapper('antigravity_acp');
    for (const kind of [undefined, 7, 'future', 'current_mode_update']) {
      expect(mapper.map({ sessionUpdate: kind })).toEqual({
        drafts: [{ type: 'protocol_unknown', data: {
          driver: 'antigravity_acp', kind: 'field', name: 'session/update:' + (typeof kind === 'string' ? kind : '(missing)'),
        } }], effects: {},
      });
    }
    for (const input of [
      chunk(null, 'user_message_chunk'), { ...chunk(), content: { type: 'text', text: 2 } },
      { sessionUpdate: 'agent_thought_chunk', content: { type: 'image' } },
      { sessionUpdate: 'tool_call', toolCallId: 0 }, { sessionUpdate: 'tool_call_update' },
      { sessionUpdate: 'plan' }, { sessionUpdate: 'available_commands_update' },
      { sessionUpdate: 'config_option_update', configOptions: {} }, { sessionUpdate: 'session_info_update', title: null },
      { sessionUpdate: 'usage_update', used: 2 }, { sessionUpdate: 'usage_update', size: 10 },
    ]) expect(mapper.map(input)).toStrictEqual({ drafts: [], effects: {} });
  });

  it('distinguishes late updates from starts, and omitted content from explicitly cleared output', () => {
    const mapper = new AcpUpdateMapper('antigravity_acp');
    const update = { sessionUpdate: 'tool_call_update', toolCallId: 't' };
    expect(mapper.reportedToolCall('t')).toBe(false);
    expect(mapper.map({ ...update, status: 'future', content: [], rawOutput: false }).drafts).toStrictEqual([
      { type: 'tool_call_update', data: { toolCallId: 't', content: [], rawOutput: false } },
    ]);
    expect(mapper.reportedToolCall('t')).toBe('update');
    expect(mapper.map({
      ...update, sessionUpdate: 'tool_call', title: '', name: 'Shell', status: 'future', kind: 'future', rawInput: null,
      locations: [null, { path: 2 }, { path: 'a', line: 0 }, { path: 'b', line: '2' }],
      content: [{ type: 'terminal' }, { type: 'content', content: { type: 'text', text: 'partial' } }],
    }).drafts).toStrictEqual([{ type: 'tool_call', data: {
      toolCallId: 't', title: 'Shell', toolName: 'Shell', status: 'pending', kind: 'other', rawInput: null,
      locations: [{ path: 'a', line: 0 }, { path: 'b' }], content: [{ type: 'text', text: 'partial' }], contentUnavailable: true,
    } }]);
    expect(mapper.map({ ...update, status: 'completed', title: 'Done' }).drafts).toStrictEqual([
      { type: 'tool_call_update', data: { toolCallId: 't', status: 'completed', title: 'Done' } },
    ]);
    expect(mapper.reportedToolCall('t')).toBe(true);
  });

  it('flags unrepresentable tool output while preserving usable rows and omitting empty start fields', () => {
    const mapper = new AcpUpdateMapper('antigravity_acp');
    const toolCallId = 'read';
    const content = [
      null, { type: 'diff', path: 42, newText: 'ignored' },
      { type: 'content', content: { type: 'resource', resource: { uri: 'doc:1', text: false } } },
      { type: 'content', content: { type: 'text', text: 'ok' } },
    ];
    expect(mapper.map({ sessionUpdate: 'tool_call', toolCallId, kind: 'read', status: 'in_progress', locations: [], content: [] }).drafts)
      .toStrictEqual([{ type: 'tool_call', data: { toolCallId, title: 'Tool call', kind: 'read', status: 'in_progress' } }]);
    expect(mapper.map({ sessionUpdate: 'tool_call_update', toolCallId, content }).drafts)
      .toStrictEqual([{ type: 'tool_call_update', data: { toolCallId, contentUnavailable: true, content: [{ type: 'text', text: 'ok' }] } }]);
    expect(mapper.map({ sessionUpdate: 'tool_call_update', toolCallId, content: {} }).drafts)
      .toStrictEqual([{ type: 'tool_call_update', data: { toolCallId, contentUnavailable: true } }]);
  });

  it('shows text resources and diffs without inventing absent old text', () => {
    expect(toToolContent(null)).toBeUndefined();
    expect(hasUnshownToolContent(undefined)).toBe(false);
    expect(toToolContent([
      { type: 'diff', path: 'a', oldText: '', newText: 'x' },
      { type: 'content', content: { type: 'resource', resource: { uri: 'doc:1', text: 'y' } } },
      { type: 'diff', path: 'b', newText: 'z' },
    ])).toStrictEqual([
      { type: 'diff', path: 'a', oldText: '', newText: 'x' }, { type: 'text', text: 'doc:1\ny' },
      { type: 'diff', path: 'b', newText: 'z' },
    ]);
  });

  it('filters invalid plan and command rows and updates availability on an empty replacement', () => {
    const mapper = new AcpUpdateMapper('antigravity_acp');
    const entry = { content: 'first', status: 'pending', priority: 'high' };
    expect(mapper.map({ sessionUpdate: 'plan', entries: [null, entry, { content: 2 }] }).drafts)
      .toEqual([{ type: 'plan', data: { entries: [entry] } }]);
    const commands = { sessionUpdate: 'available_commands_update' };
    expect(mapper.map({ ...commands, availableCommands: [null, { name: 'go', description: 'Run', input: { hint: 'dir' } }] }))
      .toEqual({ drafts: [{ type: 'commands_available', data: { commands: [{ name: 'go', description: 'Run', inputHint: 'dir' }] } }],
        effects: { commands: true } });
    expect(mapper.map({ ...commands, availableCommands: [] })).toEqual({
      drafts: [{ type: 'commands_available', data: { commands: [] } }], effects: { commands: false },
    });
    expect(mapper.map({ sessionUpdate: 'session_info_update', title: 'Session' }).drafts)
      .toEqual([{ type: 'session_info', data: { title: 'Session' } }]);
  });

  it('flattens grouped models and separates choices from current configuration', () => {
    const configOptions: SessionConfigOption[] = [
      { type: 'select', id: 'm', name: 'Model', category: 'model', currentValue: 'b', options: [
        { group: 'g', name: 'Group', options: [{ value: 'a', name: 'A', description: 'fast' }, { value: 'b', name: 'B' }] },
      ] },
      { type: 'select', id: 't', name: 'Effort', category: 'thought_level', currentValue: 'hi', options: [{ value: 'hi', name: 'High' }] },
    ];
    expect(new AcpUpdateMapper('antigravity_acp').map({ sessionUpdate: 'config_option_update', configOptions }))
      .toEqual({ drafts: [], effects: { configOptions } });
    expect(configChoices(configOptions)).toStrictEqual({
      models: [{ id: 'a', label: 'A', description: 'fast' }, { id: 'b', label: 'B' }], efforts: ['hi'],
    });
    expect(currentModel(configOptions)).toEqual({ modelId: 'b', effort: 'hi' });
    expect(currentModel([])).toStrictEqual({});
    expect(configChoices([])).toEqual({ models: [], efforts: [] });
  });

  it('reports session usage with only numeric USD costs', () => {
    const mapper = new AcpUpdateMapper('antigravity_acp');
    const context = { used: 0, size: 500 };
    for (const cost of [{ currency: 'EUR', amount: 1 }, { currency: 'USD', amount: '3' }, { currency: 'USD', amount: 0 }]) {
      expect(mapper.map({ sessionUpdate: 'usage_update', ...context, cost })).toStrictEqual({
        drafts: [{ type: 'usage', data: { scope: 'session', context, ...(cost.amount === 0 && { costUsd: 0 }) } }], effects: { usage: true },
      });
    }
  });
});

describe('form elicitation', () => {
  const form = (properties: Record<string, ElicitationProperty>): CreateElicitationRequest =>
    ({ mode: 'form', message: 'Choose', requestedSchema: { properties } });

  it('offers confirmation or a single titled choice, and declines unrepresentable forms', () => {
    expect(toChatQuestions(form({}))).toEqual([{ id: 'confirm', prompt: 'Choose', options: [{ id: 'accept', label: 'OK' }], allowFreeText: false }]);
    expect(toChatQuestions(form({ x: { type: 'string', title: 'Color', oneOf: [{ const: 'r', title: 'Red' }, { const: 'b' }] } })))
      .toEqual([{ id: 'x', prompt: 'Choose', header: 'Color', options: [{ id: 'r', label: 'Red' }, { id: 'b', label: 'b' }], allowFreeText: false }]);
    expect(toChatQuestions(form({ ok: { type: 'boolean' }, bad: { type: 'array' } }))).toBeUndefined();
  });

  it('labels each field of a multi-question form and preserves the order of multiple choices', () => {
    const req = form({
      flag: { type: 'boolean', title: 'Enable?' }, n: { type: 'integer' }, name: { type: 'string' },
      tags: { type: 'array', items: { anyOf: [{ const: 'b', title: 'Blue' }, { const: 'r' }] } },
    });
    expect(toChatQuestions(req)).toStrictEqual([
      { id: 'flag', prompt: 'Enable?', options: [{ id: 'true', label: 'Yes' }, { id: 'false', label: 'No' }], allowFreeText: false },
      { id: 'n', prompt: 'n', allowFreeText: true }, { id: 'name', prompt: 'name', allowFreeText: true },
      { id: 'tags', prompt: 'tags', options: [{ id: 'b', label: 'Blue' }, { id: 'r', label: 'r' }], multiSelect: true, allowFreeText: false },
    ]);
    expect(toElicitationContent(req, { tags: 'b', name: ['first', 'second'], flag: 'true' }))
      .toEqual({ tags: ['b'], name: 'first', flag: true });
  });

  it('coerces only schema fields and rejects the entire answer when any field is invalid', () => {
    const req = form({ flag: { type: 'boolean' }, n: { type: 'integer' }, price: { type: 'number' },
      tags: { type: 'array', items: { enum: ['a', 'b'] } }, name: { type: 'string' } });
    expect(toElicitationContent(req, { flag: 'false', n: '0', price: '1.2', tags: ['a', 'b'], name: '', extra: 'ignored' }))
      .toEqual({ flag: false, n: 0, price: 1.2, tags: ['a', 'b'] });
    for (const bad of [{ flag: 'no' }, { n: '1.2' }, { price: 'Infinity' }]) {
      expect(toElicitationContent(req, { name: 'valid', ...bad })).toBeUndefined();
    }
  });
});
