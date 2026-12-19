/** Reviewed telemetry catalog inputs, independent of EXACT_MODELS.
 * Sources: claude-model-aliases.ts; claude-code-provider.test.ts model discovery;
 * codex-cli-provider.ts fallback and helper-routing.test.ts preset fixtures;
 * copilot-cli-provider.ts fallback; antigravity-cli-provider.test.ts models and #4706.
 * Update deliberately when catalog fixtures change; never populate from live catalogs.
 */
export const EXPECTED_MODEL_CATALOGS = {
  claude: ['default', 'best', 'opus', 'sonnet', 'haiku', 'fable', 'opusplan',
    'claude-opus-5-5', 'claude-opus-4-8', 'claude-opus-4.6',
    'claude-sonnet-4.5', 'claude-haiku-4.5',
    'claude-opus-5.5', 'claude-sonnet-5.5', 'claude-haiku-5.5'],
  codex: ['gpt-5.6-sol', 'gpt-5.5', 'gpt-5.4-mini', 'gpt-5', 'gpt-5-mini',
    'gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.1-sol'],
  antigravity: ['default', 'gemini-4-neon-high', 'gemini-4-neon-xhigh',
    'gemini-pro-orchestrator', 'gemini-4-carbon-high', 'gemini-4-hydrogen-high',
    'gemini-pro-orchestrator-neon'],
} as const;
