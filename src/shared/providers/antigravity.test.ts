import { describe, expect, it } from 'vitest';
import {
  ANTIGRAVITY_BRIDGE_SERVER_NAME,
  ANTIGRAVITY_CHAT_DRIVER_ID,
  ANTIGRAVITY_EFFORTS,
  ANTIGRAVITY_EXPERIMENTAL_FLAG,
  ANTIGRAVITY_GLOBAL_MCP_PATH,
  ANTIGRAVITY_INSTRUCTIONS_MAX_BYTES,
  ANTIGRAVITY_PATHS,
  ANTIGRAVITY_PROVIDER_ID,
  ANTIGRAVITY_STATUS_HOOK_NAME,
  antigravityEffortError,
  antigravityHooksSupported,
} from './antigravity';

describe('Antigravity CLI contract', () => {
  it('keeps the provider, legacy flag, chat driver and integration names distinct', () => {
    expect(ANTIGRAVITY_PROVIDER_ID).toBe('antigravity-cli');
    expect(ANTIGRAVITY_EXPERIMENTAL_FLAG).toBe('antigravityProvider');
    expect(ANTIGRAVITY_CHAT_DRIVER_ID).toBe('antigravity_acp');
    expect(ANTIGRAVITY_BRIDGE_SERVER_NAME).toBe('clubhouse');
    expect(ANTIGRAVITY_STATUS_HOOK_NAME).toBe('clubhouse-status');
  });

  it('distinguishes workspace files from the home-relative MCP file', () => {
    expect(ANTIGRAVITY_PATHS).toStrictEqual({
      configDir: '.agents',
      instructions: 'AGENTS.md',
      skillsRoot: '.agents/skills',
      mcpConfig: '.agents/mcp_config.json',
      hooks: '.agents/hooks.json',
    });
    expect(ANTIGRAVITY_GLOBAL_MCP_PATH).toBe('.gemini/config/mcp_config.json');
    expect(ANTIGRAVITY_INSTRUCTIONS_MAX_BYTES).toBe(24_000);
  });
});

describe('antigravityEffortError', () => {
  const levels = ['low', 'medium', 'high', 'xhigh', 'max'];

  it('lists the CLI levels in increasing effort order', () => {
    expect(ANTIGRAVITY_EFFORTS).toStrictEqual(levels);
  });

  it('allows omission even on a model without effort controls', () => {
    expect(antigravityEffortError(undefined)).toBeUndefined();
    expect(antigravityEffortError(undefined, [])).toBeUndefined();
  });

  it.each(['turbo', '', 'HIGH', ' low '])('rejects invalid CLI effort "%s" even if advertised', (effort) => {
    const message = 'Antigravity effort must be one of: low, medium, high, xhigh, max.';
    expect(antigravityEffortError(effort)).toBe(message);
    expect(antigravityEffortError(effort, [effort])).toBe(message);
  });

  it.each(levels)('accepts %s with no model metadata or when offered', (effort) => {
    expect(antigravityEffortError(effort)).toBeUndefined();
    expect(antigravityEffortError(effort, ['future', effort])).toBeUndefined();
  });

  it('lists only known alternatives once each in CLI order', () => {
    expect(antigravityEffortError('medium', ['max', 'unknown', 'high', 'low', 'max'])).toBe(
      'The selected Antigravity model offers effort: low, high, max. Call list_models for details.',
    );
  });

  it('reports one known alternative even among unknown levels', () => {
    expect(antigravityEffortError('low', ['future', 'xhigh'])).toBe(
      'The selected Antigravity model offers effort: xhigh. Call list_models for details.',
    );
  });

  it('distinguishes empty or unrecognized model levels from missing metadata', () => {
    const message = 'The selected Antigravity model does not advertise adjustable effort. Omit effort or choose another model from list_models.';
    expect(antigravityEffortError('low', [])).toBe(message);
    expect(antigravityEffortError('low', ['turbo', 'HIGH'])).toBe(message);
  });
});

describe('antigravityHooksSupported', () => {
  it.each(['darwin', 'linux', 'freebsd'] as const)('supports hooks on %s', (platform) => {
    expect(antigravityHooksSupported(platform)).toBe(true);
  });

  it('does not install hooks on Windows', () => {
    expect(antigravityHooksSupported('win32')).toBe(false);
  });

  it('defaults to the running platform', () => {
    expect(antigravityHooksSupported()).toBe(process.platform !== 'win32');
  });
});
