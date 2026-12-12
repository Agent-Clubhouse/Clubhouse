/**
 * Where the group call (#5189) finds the paired-call transport its remote
 * legs use. Main installs it at startup (voice-group-handlers.ts registers
 * it with the IPC handlers), before either way in (a desktop window's group
 * IPC or the phone's group routes) loads the group call service, so both
 * see paired computers from the first call. This module imports nothing, so
 * installing it loads none of the voice stack.
 */
import type { GroupRemoteTransport } from './group-call-service';

type Provider = () => Promise<GroupRemoteTransport>;

let provider: Provider | null = null;
const changed = new Set<() => void>();

/** Install (or with null, remove) the transport provider. */
export function installGroupRemoteTransport(next: Provider | null): void {
  provider = next;
  for (const listener of [...changed]) listener();
}

/** The installed transport provider, or null before main has installed one. */
export function installedGroupRemoteTransport(): Provider | null {
  return provider;
}

/** The group call service forgets what it read from a previous transport. */
export function onGroupRemoteTransportChanged(listener: () => void): () => void {
  changed.add(listener);
  return () => { changed.delete(listener); };
}
