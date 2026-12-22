/** What agents on other computers are called here. */
import { createSettingsStore, type SettingsCommitPrecondition } from './settings-store';

const NAMES_MAX = 2000;

/** Names of agents on other machines, as their machine told this one. */
const names = createSettingsStore<{ version: number; names: Record<string, string> }>(
  'annex-agent-names.json',
  { version: 1, names: {} },
  undefined,
  { atomic: true, rollBackFailedSaves: true, audit: { key: 'annex_agent_names' } },
);

export function remoteAgentName(address: string): string | undefined {
  return names.get()?.names?.[address];
}

export async function learnNames(learned: Record<string, string>, precondition?: SettingsCommitPrecondition): Promise<void> {
  if (Object.keys(learned).length === 0) return;
  await names.update((file) => {
    const all = { ...(file.names ?? {}), ...learned };
    const keys = Object.keys(all);
    // The oldest go first once there are too many.
    for (const k of keys.slice(0, Math.max(0, keys.length - NAMES_MAX))) delete all[k];
    return { version: 1, names: all };
  }, precondition);
}

/** Remember what an agent on another machine is called, as the person picked it. */
export async function rememberRemoteAgentName(address: string, name: string): Promise<void> {
  if (!name || name.length > 200) return;
  await learnNames({ [address]: name });
}
