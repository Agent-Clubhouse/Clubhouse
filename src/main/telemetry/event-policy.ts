/** Event-instance policy, kept outside the exported attribute schema. */
export type EventExportPolicy = 'local-only' | 'exportable';

/** Only a newly produced event may derive policy from its optional live flag. */
export function eventExportPolicy(localOnly: unknown): EventExportPolicy {
  return localOnly === undefined || localOnly === false ? 'exportable' : 'local-only';
}

/** Recorded events must carry affirmative provenance; absent or newer policies are withheld. */
export function isExportableEventPolicy(policy: unknown): policy is 'exportable' {
  return policy === 'exportable';
}
