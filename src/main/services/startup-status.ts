import { randomUUID } from 'crypto';
import type { StartupStatus } from '../../shared/startup-status';

const generation = randomUUID();
let phase: StartupStatus['phase'] = 'starting';
let safeMode: boolean | null = null;
export function readStartupStatus(): StartupStatus {
  return { version: 1, generation, phase, safeMode, decisionRequired: phase === 'awaiting-safe-mode-choice' };
}
export function awaitStartupChoice(): void { phase = 'awaiting-safe-mode-choice'; safeMode = null; }
export function recordStartupChoice(value: boolean): void { phase = 'starting'; safeMode = value; }
export function markStartupReady(): void { if (safeMode !== null && phase === 'starting') phase = 'ready'; }
export function blockStartup(): void { phase = 'blocked'; }
