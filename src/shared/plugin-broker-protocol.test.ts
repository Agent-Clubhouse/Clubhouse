import { describe, it, expect } from 'vitest';
import {
  estimateBrokerPayloadBytes,
  extractSafeRequestId,
  isForbiddenBrokerMethodName,
  isOwnPluginNamespace,
  isPluginBrokerErrorCode,
  isReservedPluginNamespace,
  parsePluginBrokerHostForwardReply,
  parsePluginBrokerRequestEnvelope,
  PLUGIN_BROKER_ERROR_CODES,
  PLUGIN_BROKER_ERROR_MESSAGES,
  PLUGIN_BROKER_LIMITS,
  PLUGIN_BROKER_PROTOCOL_VERSION,
} from './plugin-broker-protocol';
import { HOST_ONLY_PLUGIN_MANAGEMENT_CHANNELS } from './plugin-ipc-classification';

describe('plugin-broker-protocol (#4939 step 3)', () => {
  describe('parsePluginBrokerRequestEnvelope', () => {
    it('accepts a valid request envelope and strips caller-supplied pluginId and extra fields', () => {
      const parsed = parsePluginBrokerRequestEnvelope({
        v: PLUGIN_BROKER_PROTOCOL_VERSION,
        type: 'request',
        id: 'req-1',
        method: 'storage.project.read',
        params: { key: 'theme' },
        pluginId: 'spoofed-victim',
        extraField: 'ignored',
      });

      expect(parsed).toEqual({
        v: 1,
        type: 'request',
        id: 'req-1',
        method: 'storage.project.read',
        params: { key: 'theme' },
      });
      expect('pluginId' in (parsed as object)).toBe(false);
      expect('extraField' in (parsed as object)).toBe(false);
    });

    it('rejects malformed envelopes, wrong versions, bad methods, and non-plain objects', () => {
      expect(parsePluginBrokerRequestEnvelope(null)).toBeNull();
      expect(parsePluginBrokerRequestEnvelope('string')).toBeNull();
      expect(parsePluginBrokerRequestEnvelope([])).toBeNull();
      expect(parsePluginBrokerRequestEnvelope({ v: 2, type: 'request', id: '1', method: 'a.b' })).toBeNull();
      expect(parsePluginBrokerRequestEnvelope({ v: 1, type: 'response', id: '1', method: 'a.b' })).toBeNull();
      expect(parsePluginBrokerRequestEnvelope({ v: 1, type: 'request', id: '', method: 'a.b' })).toBeNull();
      expect(parsePluginBrokerRequestEnvelope({
        v: 1,
        type: 'request',
        id: 'x'.repeat(PLUGIN_BROKER_LIMITS.MAX_REQUEST_ID_LENGTH + 1),
        method: 'a.b',
      })).toBeNull();
      expect(parsePluginBrokerRequestEnvelope({ v: 1, type: 'request', id: '1', method: '' })).toBeNull();
      expect(parsePluginBrokerRequestEnvelope({ v: 1, type: 'request', id: '1', method: '../escape' })).toBeNull();
      expect(parsePluginBrokerRequestEnvelope({ v: 1, type: 'request', id: '1', method: 'foo:bar' })).toBeNull();
      expect(parsePluginBrokerRequestEnvelope({
        v: 1,
        type: 'request',
        id: '1',
        method: 'a'.repeat(PLUGIN_BROKER_LIMITS.MAX_METHOD_NAME_LENGTH + 1),
      })).toBeNull();
    });
  });

  describe('extractSafeRequestId', () => {
    it('extracts bounded non-empty string ids only', () => {
      expect(extractSafeRequestId({ id: 'abc' })).toBe('abc');
      expect(extractSafeRequestId({ id: '' })).toBeNull();
      expect(extractSafeRequestId({ id: 123 })).toBeNull();
      expect(extractSafeRequestId(null)).toBeNull();
      expect(extractSafeRequestId({ id: 'x'.repeat(PLUGIN_BROKER_LIMITS.MAX_REQUEST_ID_LENGTH + 1) })).toBeNull();
    });
  });

  describe('parsePluginBrokerHostForwardReply', () => {
    it('parses valid success and error replies while replacing error text with static messages', () => {
      expect(parsePluginBrokerHostForwardReply({
        v: 1,
        requestId: 'fwd-1',
        ok: true,
        result: { shown: true },
      })).toEqual({
        v: 1,
        requestId: 'fwd-1',
        ok: true,
        result: { shown: true },
      });

      expect(parsePluginBrokerHostForwardReply({
        v: 1,
        requestId: 'fwd-2',
        ok: false,
        error: { code: 'permission_denied', message: 'secret /path/to/file leaked' },
      })).toEqual({
        v: 1,
        requestId: 'fwd-2',
        ok: false,
        error: {
          code: 'permission_denied',
          message: PLUGIN_BROKER_ERROR_MESSAGES.permission_denied,
        },
      });
    });

    it('rejects malformed or unknown-code host replies', () => {
      expect(parsePluginBrokerHostForwardReply(null)).toBeNull();
      expect(parsePluginBrokerHostForwardReply({ v: 2, requestId: '1', ok: true })).toBeNull();
      expect(parsePluginBrokerHostForwardReply({ v: 1, requestId: '', ok: true })).toBeNull();
      expect(parsePluginBrokerHostForwardReply({ v: 1, requestId: '1', ok: false, error: { code: 'not_a_code', message: 'x' } })).toBeNull();
      expect(parsePluginBrokerHostForwardReply({ v: 1, requestId: '1', ok: false })).toBeNull();
    });
  });

  describe('estimateBrokerPayloadBytes', () => {
    it('estimates UTF-8 strings, binary views, nested objects, and shared acyclic refs', () => {
      const shared = { text: 'hello 🌍' };
      const bytes = estimateBrokerPayloadBytes({ a: shared, b: shared, buf: new Uint8Array(16) }, 1024);
      expect(bytes).not.toBeNull();
      expect(bytes!).toBeGreaterThanOrEqual(16);
    });

    it('returns null when exceeding maxBytes, exceeding maxDepth, cyclic, or containing functions', () => {
      expect(estimateBrokerPayloadBytes({ data: 'a'.repeat(500) }, 100)).toBeNull();
      expect(estimateBrokerPayloadBytes(new Uint8Array(200), 100)).toBeNull();

      let deep: Record<string, unknown> = { leaf: 1 };
      for (let i = 0; i < 10; i++) deep = { nested: deep };
      expect(estimateBrokerPayloadBytes(deep, 10_000, 5)).toBeNull();

      const cyclic: Record<string, unknown> = {};
      cyclic.self = cyclic;
      expect(estimateBrokerPayloadBytes(cyclic, 10_000)).toBeNull();

      expect(estimateBrokerPayloadBytes({ fn: () => {} }, 10_000)).toBeNull();
    });

    it('rejects non-plain structured-cloneable objects (Map, Set, RegExp, Error) and charges full backing buffers for typed-array views', () => {
      const bigMap = new Map<string, string>([['k', 'x'.repeat(1024)]]);
      const bigSet = new Set<string>(['y'.repeat(1024)]);
      const bigRegex = new RegExp('z'.repeat(1024));
      const bigError = new Error('e'.repeat(1024));

      expect(estimateBrokerPayloadBytes({ payload: bigMap }, PLUGIN_BROKER_LIMITS.MAX_REQUEST_BYTES)).toBeNull();
      expect(estimateBrokerPayloadBytes({ payload: bigSet }, PLUGIN_BROKER_LIMITS.MAX_REQUEST_BYTES)).toBeNull();
      expect(estimateBrokerPayloadBytes({ payload: bigRegex }, PLUGIN_BROKER_LIMITS.MAX_REQUEST_BYTES)).toBeNull();
      expect(estimateBrokerPayloadBytes({ payload: bigError }, PLUGIN_BROKER_LIMITS.MAX_REQUEST_BYTES)).toBeNull();

      // 1-byte Uint8Array view over a 50 MB backing ArrayBuffer must charge the 50 MB buffer
      const backing50Mb = new ArrayBuffer(50 * 1024 * 1024);
      const tinyView = new Uint8Array(backing50Mb, 0, 1);
      expect(tinyView.byteLength).toBe(1);
      expect(estimateBrokerPayloadBytes({ view: tinyView }, PLUGIN_BROKER_LIMITS.MAX_REQUEST_BYTES)).toBeNull();

      // A small self-contained view stays within budget
      const smallView = new Uint8Array(new ArrayBuffer(32), 0, 16);
      const smallBytes = estimateBrokerPayloadBytes({ view: smallView }, 1024);
      expect(smallBytes).not.toBeNull();
      expect(smallBytes!).toBeGreaterThanOrEqual(32);
    });
  });

  describe('namespace guards', () => {
    it('treats host-reserved and traversal IDs as reserved namespaces', () => {
      for (const reserved of ['_system', '_agentconfig', '_agentconfig:p1', '_internal', '', '.', '..', '../p2', 'a/b', 'a\\b', 'a\0b', 'BadCase']) {
        expect(isReservedPluginNamespace(reserved), reserved).toBe(true);
        expect(isOwnPluginNamespace('plugin-a', reserved), reserved).toBe(false);
      }
    });

    it('permits only exact matching valid plugin IDs', () => {
      expect(isOwnPluginNamespace('plugin-a', 'plugin-a')).toBe(true);
      expect(isOwnPluginNamespace('plugin-a', 'plugin-b')).toBe(false);
      expect(isOwnPluginNamespace('_system', '_system')).toBe(false);
    });
  });

  describe('forbidden broker methods (host-management & human-only approvals)', () => {
    it('forbids every host-only plugin management channel', () => {
      for (const ch of HOST_ONLY_PLUGIN_MANAGEMENT_CHANNELS) {
        expect(isForbiddenBrokerMethodName(ch), ch).toBe(true);
      }
    });

    it('forbids agent, tool, and grant approval resolution methods', () => {
      for (const forbidden of [
        'agent:resolve-pending-permission',
        'agent:answer-grant-request',
        'agent:approve-helper-start',
        'agent:decline-helper-start',
        'chat:respond-permission',
        'chat:answer-question',
        'approval.resolve',
        'approval.answer',
        'permission.approve',
        'agents.respondPermission',
        'grant.approve',
      ]) {
        expect(isForbiddenBrokerMethodName(forbidden), forbidden).toBe(true);
      }
    });

    it('permits normal broker methods and host-rendered UI dialog prompts', () => {
      for (const allowed of [
        'storage.project.read',
        'files.readFile',
        'ui.showNotice',
        'ui.showConfirm',
        'ui.showApprovalDialog',
        'agents.listSessions',
      ]) {
        expect(isForbiddenBrokerMethodName(allowed), allowed).toBe(false);
      }
    });
  });

  it('recognizes every declared error code', () => {
    for (const code of PLUGIN_BROKER_ERROR_CODES) {
      expect(isPluginBrokerErrorCode(code)).toBe(true);
      expect(PLUGIN_BROKER_ERROR_MESSAGES[code].length).toBeGreaterThan(0);
    }
    expect(isPluginBrokerErrorCode('made_up')).toBe(false);
  });
});
