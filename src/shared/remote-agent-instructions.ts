/** Full instruction text only; display prefixes can never be edited as complete files. */
export const AGENT_INSTRUCTIONS_LIMITS = { textBytes: 32 * 1024, encodedBytes: 256 * 1024 } as const;
export function isAgentInstructionsText(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > AGENT_INSTRUCTIONS_LIMITS.textBytes) return false;
  const bytes = new TextEncoder().encode(value);
  return bytes.length <= AGENT_INSTRUCTIONS_LIMITS.textBytes && new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes) === value;
}
