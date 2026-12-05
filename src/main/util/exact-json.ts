/** Internal fingerprint encoding: exact integer literals, without a Number conversion.
 * Existing ordinary JSON values keep their bytes. Never parse this text back
 * into Number identities; persisted consumers retain only the resulting hash. */
export function stringifyWithExactIntegers(value: unknown): string | undefined {
  // The supported desktop Node runtime provides JSON.rawJSON; the project's
  // older TypeScript JSON lib does not declare it yet.
  const json = JSON as typeof JSON & { rawJSON(text: string): unknown };
  return JSON.stringify(value, (_key, item: unknown) => typeof item === 'bigint' ? json.rawJSON(item.toString()) : item);
}
