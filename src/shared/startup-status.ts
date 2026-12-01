/** Informational only: this DTO grants no settings, decision or restart authority. */
export interface StartupStatus {
  version: 1;
  generation: string;
  phase: 'starting' | 'awaiting-safe-mode-choice' | 'ready' | 'blocked';
  decisionRequired: boolean;
  safeMode: boolean | null;
}

export function isStartupStatus(value: unknown): value is StartupStatus {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as StartupStatus;
  return Object.keys(v).length === 5 && Object.keys(v).every(key => ['version', 'generation', 'phase', 'decisionRequired', 'safeMode'].includes(key))
    && v.version === 1 && typeof v.generation === 'string' && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v.generation)
    && ['starting', 'awaiting-safe-mode-choice', 'ready', 'blocked'].includes(v.phase)
    && typeof v.decisionRequired === 'boolean' && (v.safeMode === null || typeof v.safeMode === 'boolean')
    && (v.phase === 'awaiting-safe-mode-choice' ? v.decisionRequired && v.safeMode === null
      : !v.decisionRequired && (v.phase !== 'ready' || v.safeMode !== null));
}
