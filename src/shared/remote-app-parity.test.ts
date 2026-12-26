import { describe, expect, it } from 'vitest';
import {
  APP_DEFAULT_ACCESS_PATH,
  APP_FEEDBACK_CONNECT_PATH,
  APP_FEEDBACK_DISCONNECT_PATH,
  APP_FEEDBACK_HELD_CLEAR_PATH,
  APP_FEEDBACK_HELD_RELEASE_PATH,
  APP_FEEDBACK_STATUS_PATH,
  APP_HEADLESS_SETTINGS_PATH,
  APP_LOGGING_NAMESPACES_PATH,
  APP_LOGGING_SETTINGS_PATH,
  APP_ORCHESTRATORS_HOOK_SERVER_PATH,
  APP_ORCHESTRATORS_PATH,
  APP_THEME_PATH,
  APP_USAGE_SUMMARY_PATH,
  MAX_AVAILABLE_THEMES_RESPONSE,
  MAX_AVAILABLE_THEMES_RESPONSE_BYTES,
  MAX_FEEDBACK_HELD_TOKEN_LENGTH,
  MAX_FEEDBACK_INVITATION_BYTES,
  MAX_FEEDBACK_INVITATION_LENGTH,
  MAX_FEEDBACK_STORAGE_REASON_LENGTH,
  MAX_LOG_NAMESPACES_PATCH,
  MAX_LOG_NAMESPACES_RESPONSE,
  MAX_LOG_NAMESPACES_RESPONSE_BYTES,
  MAX_ORCHESTRATOR_ENTRIES,
  MAX_PROJECT_OVERRIDES_PATCH,
  VALID_LOG_LEVELS,
  VALID_LOG_RETENTIONS,
  appUsageSummaryPath,
  isValidAppParityRevision,
  isValidFeedbackHeldToken,
  isValidFeedbackInvitation,
  isValidLogLevel,
  isValidLogNamespace,
  isValidLogRetention,
  isValidOrchestratorId,
  isValidThemeIdInput,
} from './remote-app-parity';

describe('remote-app-parity routes and limits', () => {
  it('exposes exact v1 app parity route paths', () => {
    expect(APP_LOGGING_SETTINGS_PATH).toBe('/api/v1/app/logging/settings');
    expect(APP_LOGGING_NAMESPACES_PATH).toBe('/api/v1/app/logging/namespaces');
    expect(APP_THEME_PATH).toBe('/api/v1/app/theme');
    expect(APP_ORCHESTRATORS_PATH).toBe('/api/v1/app/orchestrators');
    expect(APP_ORCHESTRATORS_HOOK_SERVER_PATH).toBe('/api/v1/app/orchestrators/hook-server');
    expect(APP_HEADLESS_SETTINGS_PATH).toBe('/api/v1/app/headless-settings');
    expect(APP_DEFAULT_ACCESS_PATH).toBe('/api/v1/app/default-access');
    expect(APP_USAGE_SUMMARY_PATH).toBe('/api/v1/app/usage-summary');
    expect(APP_FEEDBACK_STATUS_PATH).toBe('/api/v1/app/feedback/status');
    expect(APP_FEEDBACK_CONNECT_PATH).toBe('/api/v1/app/feedback/connect');
    expect(APP_FEEDBACK_DISCONNECT_PATH).toBe('/api/v1/app/feedback/disconnect');
    expect(APP_FEEDBACK_HELD_RELEASE_PATH).toBe('/api/v1/app/feedback/held/release');
    expect(APP_FEEDBACK_HELD_CLEAR_PATH).toBe('/api/v1/app/feedback/held/clear');
  });

  it('exposes exact payload limits and allowlists', () => {
    expect(MAX_LOG_NAMESPACES_PATCH).toBe(256);
    expect(MAX_LOG_NAMESPACES_RESPONSE).toBe(512);
    expect(MAX_LOG_NAMESPACES_RESPONSE_BYTES).toBe(64 * 1024);
    expect(MAX_ORCHESTRATOR_ENTRIES).toBe(32);
    expect(MAX_PROJECT_OVERRIDES_PATCH).toBe(200);
    expect(MAX_AVAILABLE_THEMES_RESPONSE).toBe(256);
    expect(MAX_AVAILABLE_THEMES_RESPONSE_BYTES).toBe(64 * 1024);
    expect(MAX_FEEDBACK_HELD_TOKEN_LENGTH).toBe(128);
    expect(MAX_FEEDBACK_INVITATION_LENGTH).toBe(256);
    expect(MAX_FEEDBACK_INVITATION_BYTES).toBe(1024);
    expect(MAX_FEEDBACK_STORAGE_REASON_LENGTH).toBe(128);
    expect(VALID_LOG_RETENTIONS).toEqual(['low', 'medium', 'high', 'unlimited']);
    expect(VALID_LOG_LEVELS).toEqual(['debug', 'info', 'warn', 'error']);
  });

  it('builds appUsageSummaryPath with days and optional refreshQuota flag', () => {
    expect(appUsageSummaryPath(1)).toBe('/api/v1/app/usage-summary?days=1');
    expect(appUsageSummaryPath(7, {})).toBe('/api/v1/app/usage-summary?days=7');
    expect(appUsageSummaryPath(1, { refreshQuota: false })).toBe('/api/v1/app/usage-summary?days=1');
    expect(appUsageSummaryPath(7, { refreshQuota: true })).toBe('/api/v1/app/usage-summary?days=7&refreshQuota=true');
  });
});

describe('remote-app-parity validators', () => {
  describe('isValidAppParityRevision', () => {
    it('accepts a 64-char lowercase hex sha256 revision', () => {
      expect(isValidAppParityRevision('0123456789abcdef'.repeat(4))).toBe(true);
    });

    it('rejects wrong length, uppercase hex, non-hex, anchored-bypass and non-strings', () => {
      expect(isValidAppParityRevision('a'.repeat(63))).toBe(false);
      expect(isValidAppParityRevision('a'.repeat(65))).toBe(false);
      expect(isValidAppParityRevision('A'.repeat(64))).toBe(false);
      expect(isValidAppParityRevision(`${'a'.repeat(63)}g`)).toBe(false);
      expect(isValidAppParityRevision(` ${'a'.repeat(64)}`)).toBe(false);
      expect(isValidAppParityRevision(`${'a'.repeat(64)} `)).toBe(false);
      expect(isValidAppParityRevision(null)).toBe(false);
      expect(isValidAppParityRevision(123)).toBe(false);
      expect(isValidAppParityRevision(['a'.repeat(64)])).toBe(false);
    });
  });

  describe('isValidLogNamespace', () => {
    it('accepts valid namespace characters from length 1 to 128', () => {
      expect(isValidLogNamespace('a')).toBe(true);
      expect(isValidLogNamespace('core:agent_config-1.2')).toBe(true);
      expect(isValidLogNamespace('N'.repeat(128))).toBe(true);
    });

    it('rejects empty, over-128, disallowed characters, surrounding text and non-strings', () => {
      expect(isValidLogNamespace('')).toBe(false);
      expect(isValidLogNamespace('a'.repeat(129))).toBe(false);
      expect(isValidLogNamespace('core/mcp')).toBe(false);
      expect(isValidLogNamespace('core mcp')).toBe(false);
      expect(isValidLogNamespace(' core:mcp')).toBe(false);
      expect(isValidLogNamespace('core:mcp\n')).toBe(false);
      expect(isValidLogNamespace(undefined)).toBe(false);
      expect(isValidLogNamespace(123)).toBe(false);
      expect(isValidLogNamespace(['core:mcp'])).toBe(false);
    });
  });

  describe('isValidOrchestratorId', () => {
    it('accepts alphanumeric/underscore/hyphen ids from length 1 to 64', () => {
      expect(isValidOrchestratorId('x')).toBe(true);
      expect(isValidOrchestratorId('claude-code_2')).toBe(true);
      expect(isValidOrchestratorId('O'.repeat(64))).toBe(true);
    });

    it('rejects empty, over-64, punctuation outside [_-], whitespace and non-strings', () => {
      expect(isValidOrchestratorId('')).toBe(false);
      expect(isValidOrchestratorId('a'.repeat(65))).toBe(false);
      expect(isValidOrchestratorId('claude.code')).toBe(false);
      expect(isValidOrchestratorId('claude:code')).toBe(false);
      expect(isValidOrchestratorId(' claude')).toBe(false);
      expect(isValidOrchestratorId('claude ')).toBe(false);
      expect(isValidOrchestratorId({})).toBe(false);
      expect(isValidOrchestratorId(123)).toBe(false);
      expect(isValidOrchestratorId(['claude-code'])).toBe(false);
    });
  });

  describe('isValidThemeIdInput', () => {
    it('accepts printable strings from length 1 to 128 including unicode', () => {
      expect(isValidThemeIdInput('a')).toBe(true);
      expect(isValidThemeIdInput('plugin:solarized dark ✨')).toBe(true);
      expect(isValidThemeIdInput('t'.repeat(128))).toBe(true);
    });

    it('rejects empty, over-128, ASCII control chars (C0 and DEL) and non-strings', () => {
      expect(isValidThemeIdInput('')).toBe(false);
      expect(isValidThemeIdInput('t'.repeat(129))).toBe(false);
      expect(isValidThemeIdInput('theme\x00id')).toBe(false);
      expect(isValidThemeIdInput('theme\nid')).toBe(false);
      expect(isValidThemeIdInput('theme\x7fid')).toBe(false);
      expect(isValidThemeIdInput(42)).toBe(false);
    });
  });

  describe('isValidLogRetention and isValidLogLevel', () => {
    it('accepts only members of VALID_LOG_RETENTIONS', () => {
      for (const r of VALID_LOG_RETENTIONS) expect(isValidLogRetention(r)).toBe(true);
      expect(isValidLogRetention('LOW')).toBe(false);
      expect(isValidLogRetention('none')).toBe(false);
      expect(isValidLogRetention(null)).toBe(false);
    });

    it('accepts only members of VALID_LOG_LEVELS', () => {
      for (const level of VALID_LOG_LEVELS) expect(isValidLogLevel(level)).toBe(true);
      expect(isValidLogLevel('INFO')).toBe(false);
      expect(isValidLogLevel('trace')).toBe(false);
      expect(isValidLogLevel(false)).toBe(false);
    });
  });

  describe('isValidFeedbackHeldToken', () => {
    it('accepts printable non-empty strings up to MAX_FEEDBACK_HELD_TOKEN_LENGTH', () => {
      expect(isValidFeedbackHeldToken('x')).toBe(true);
      expect(isValidFeedbackHeldToken(' ')).toBe(true);
      expect(isValidFeedbackHeldToken('h'.repeat(MAX_FEEDBACK_HELD_TOKEN_LENGTH))).toBe(true);
    });

    it('rejects empty, over-max, control chars and non-strings', () => {
      expect(isValidFeedbackHeldToken('')).toBe(false);
      expect(isValidFeedbackHeldToken('h'.repeat(MAX_FEEDBACK_HELD_TOKEN_LENGTH + 1))).toBe(false);
      expect(isValidFeedbackHeldToken('tok\x1fen')).toBe(false);
      expect(isValidFeedbackHeldToken('tok\x7fen')).toBe(false);
      expect(isValidFeedbackHeldToken(1234)).toBe(false);
    });
  });

  describe('isValidFeedbackInvitation', () => {
    it('accepts trimmed non-empty printable invitations up to MAX_FEEDBACK_INVITATION_LENGTH', () => {
      expect(isValidFeedbackInvitation('a')).toBe(true);
      expect(isValidFeedbackInvitation('  invite-code  ')).toBe(true);
      expect(isValidFeedbackInvitation('i'.repeat(MAX_FEEDBACK_INVITATION_LENGTH))).toBe(true);
      // 256 3-byte UTF-8 characters = 768 bytes <= 1024 byte limit
      expect(isValidFeedbackInvitation('中'.repeat(MAX_FEEDBACK_INVITATION_LENGTH))).toBe(true);
    });

    it('rejects empty, whitespace-only, over-max, control chars and non-strings', () => {
      expect(isValidFeedbackInvitation('')).toBe(false);
      expect(isValidFeedbackInvitation('   ')).toBe(false);
      expect(isValidFeedbackInvitation('i'.repeat(MAX_FEEDBACK_INVITATION_LENGTH + 1))).toBe(false);
      expect(isValidFeedbackInvitation('inv\tcode')).toBe(false);
      expect(isValidFeedbackInvitation('inv\x7fcode')).toBe(false);
      expect(isValidFeedbackInvitation(null)).toBe(false);
    });
  });
});
