/** Main-only capability for the group wake's own registration transition. */
import type { AgentRegistration } from './agent-registry';

export interface GroupWakeRegistrationFence {
  beforeRegister(next: Readonly<AgentRegistration>): void;
  registered(record: AgentRegistration): void;
}
const trusted = new WeakSet<object>();
export function createGroupWakeRegistrationFence(beforeRegister: (next: Readonly<AgentRegistration>) => void, registered: (record: AgentRegistration) => void): GroupWakeRegistrationFence {
  const fence = Object.freeze({ beforeRegister, registered });
  trusted.add(fence);
  return fence;
}
export function assertGroupWakeRegistrationFence(fence: GroupWakeRegistrationFence | undefined): void {
  if (fence !== undefined && (!fence || !trusted.has(fence))) throw new Error('untrusted_group_wake_registration');
}
export function registerGroupWake(fence: GroupWakeRegistrationFence | undefined, next: AgentRegistration, register: () => AgentRegistration, retire?: (record: AgentRegistration) => void): AgentRegistration {
  assertGroupWakeRegistrationFence(fence);
  fence?.beforeRegister(next);
  const record = register();
  try { fence?.registered(record); }
  catch (error) {
    // Registration rejection must not leave this call installed or remove a concurrent replacement.
    retire?.(record);
    throw error;
  }
  return record;
}
