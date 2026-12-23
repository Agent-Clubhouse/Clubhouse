import { describe, it, expect } from 'vitest';
import {
  getOrchestratorLabel,
  formatModelLabel,
} from './orchestrator-colors';

describe('orchestrator-colors', () => {

  describe('getOrchestratorLabel', () => {
    it('prefers displayName from orchestrator info when available', () => {
      const orchestrators = [
        { id: 'claude-code', shortName: 'CC', displayName: 'Claude Code' },
        { id: 'copilot-cli', shortName: 'GHCP', displayName: 'GitHub Copilot CLI' },
      ];
      expect(getOrchestratorLabel('claude-code', orchestrators)).toBe('Claude Code');
      expect(getOrchestratorLabel('copilot-cli', orchestrators)).toBe('GitHub Copilot CLI');
    });

    it('falls back to shortName when displayName is missing', () => {
      const orchestrators = [
        { id: 'custom-orch', shortName: 'CO' },
      ];
      expect(getOrchestratorLabel('custom-orch', orchestrators)).toBe('CO');
    });

    it('uses static display names when orchestrator list is not provided', () => {
      expect(getOrchestratorLabel('claude-code')).toBe('Claude Code');
      expect(getOrchestratorLabel('copilot-cli')).toBe('GitHub Copilot');
      expect(getOrchestratorLabel('codex-cli')).toBe('Codex');
    });

    it('uses static display names when orchestrator list is empty', () => {
      expect(getOrchestratorLabel('claude-code', [])).toBe('Claude Code');
    });

    it('falls back to raw ID for unknown orchestrators with no list', () => {
      expect(getOrchestratorLabel('unknown-provider')).toBe('unknown-provider');
    });

    it('falls back to raw ID for unknown orchestrators not in list', () => {
      const orchestrators = [
        { id: 'claude-code', displayName: 'Claude Code' },
      ];
      expect(getOrchestratorLabel('unknown-provider', orchestrators)).toBe('unknown-provider');
    });
  });

  describe('formatModelLabel', () => {
    it('capitalizes first letter of model name', () => {
      expect(formatModelLabel('sonnet')).toBe('Sonnet');
      expect(formatModelLabel('opus')).toBe('Opus');
      expect(formatModelLabel('haiku')).toBe('Haiku');
    });

    it('preserves already-capitalized names', () => {
      expect(formatModelLabel('Sonnet')).toBe('Sonnet');
    });

    it('returns "Default" for undefined model', () => {
      expect(formatModelLabel(undefined)).toBe('Default');
    });

    it('returns "Default" for "default" model', () => {
      expect(formatModelLabel('default')).toBe('Default');
    });

    it('handles multi-word model names', () => {
      expect(formatModelLabel('claude-3.5-sonnet')).toBe('Claude-3.5-sonnet');
    });

    it('handles single character model names', () => {
      expect(formatModelLabel('x')).toBe('X');
    });
  });
});
