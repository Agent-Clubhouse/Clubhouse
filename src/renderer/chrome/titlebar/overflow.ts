/** Put a tab at the front of a project's most-recently-used list, capped. */
export function touchMru(mru: readonly string[], tabId: string, cap = 20): string[] {
  return [tabId, ...mru.filter((id) => id !== tabId)].slice(0, cap);
}
