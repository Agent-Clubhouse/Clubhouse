/** Closed catalog vocabulary; live/custom catalog strings never expand telemetry cardinality. */
// Claude aliases are deliberate alias buckets, never guessed resolved versions.
export const EXACT_MODELS = [
  'default', 'other', 'opus', 'sonnet', 'haiku', 'best', 'fable', 'opusplan',
  'gemini-4-neon-high', 'gemini-4-neon-xhigh', 'gemini-pro-orchestrator',
  'gemini-4-carbon-high', 'gemini-4-hydrogen-high', 'gemini-pro-orchestrator-neon',
  'claude-opus-4.6', 'claude-opus-4.8', 'claude-opus-5.5', 'claude-opus-5.6',
  'claude-sonnet-4.5', 'claude-sonnet-5.5', 'claude-haiku-4.5', 'claude-haiku-5.5',
  'gpt-5', 'gpt-5-mini', 'gpt-5-codex', 'gpt-5.2-codex', 'gpt-5.3-codex',
  'gpt-5.4-mini', 'gpt-5.5', 'gpt-5.6-sol', 'gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.1-sol',
] as const;
export const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'other'] as const;
export function exactModel(value?: string | null): typeof EXACT_MODELS[number] {
  if (!value || value === 'default') return 'default';
  const normalized = value.toLowerCase().replace(/\[1m\]$/, '').replace(/^(claude-(?:opus|sonnet|haiku)-)(\d+)-(\d+)(?:-\d{8})?$/, '$1$2.$3');
  return EXACT_MODELS.find(id => id === normalized) ?? 'other';
}
export function effortLevel(value?: string | null): typeof EFFORTS[number] {
  return !value ? 'none' : EFFORTS.find(id => id === value) ?? 'other';
}
