/** Provider preferences for helper Auto. All instants are UTC epoch milliseconds. */
export interface HelperAutoRule {
  id: string;
  provider: 'claude-code' | 'codex-cli' | 'copilot-cli';
  startMs: number;
  endMs: number;
  createdAtMs: number;
  /** IANA zone used only to display the window. */
  zone: string;
}

export function isHelperAutoRule(value: unknown): value is HelperAutoRule {
  if (!value || typeof value !== 'object') return false;
  const r = value as HelperAutoRule;
  if (typeof r.id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(r.id)
    || !['claude-code', 'codex-cli', 'copilot-cli'].includes(r.provider)
    || ![r.startMs, r.endMs, r.createdAtMs].every((n) => Number.isSafeInteger(n) && Math.abs(n) <= 8.64e15)
    || r.startMs >= r.endMs || typeof r.zone !== 'string') return false;
  try { new Intl.DateTimeFormat('en', { timeZone: r.zone }); } catch { return false; }
  return true;
}

export function helperAutoRuleStatus(rule: HelperAutoRule, now: number): 'Scheduled' | 'Active' | 'Expired' {
  return now < rule.startMs ? 'Scheduled' : now < rule.endMs ? 'Active' : 'Expired';
}

/** Equal creation instants prefer the lexicographically greater stable ID. */
export function activeHelperAutoRule(rules: readonly HelperAutoRule[], now: number): HelperAutoRule | undefined {
  return rules.filter((r) => isHelperAutoRule(r) && helperAutoRuleStatus(r, now) === 'Active')
    .sort((a, b) => b.createdAtMs - a.createdAtMs || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))[0];
}
