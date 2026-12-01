/** Main-only capability for the group wake's own registration transition. */
import type { AgentRegistration } from './agent-registry';

export interface GroupWakeRegistrationFence {
  beforeRegister(): void;
  registered(record: AgentRegistration): void;
}
const trusted = new WeakSet<object>();
export function createGroupWakeRegistrationFence(beforeRegister: () => void, registered: (record: AgentRegistration) => void): GroupWakeRegistrationFence {
  const fence = Object.freeze({ beforeRegister, registered });
  trusted.add(fence);
  return fence;
}
export function assertGroupWakeRegistrationFence(fence: GroupWakeRegistrationFence | undefined): void {
  if (fence !== undefined && (!fence || !trusted.has(fence))) throw new Error('untrusted_group_wake_registration');
}
export function registerGroupWake(fence: GroupWakeRegistrationFence | undefined, register: () => AgentRegistration): AgentRegistration {
  assertGroupWakeRegistrationFence(fence);
  fence?.beforeRegister();
  const record = register();
  fence?.registered(record);
  return record;
}
