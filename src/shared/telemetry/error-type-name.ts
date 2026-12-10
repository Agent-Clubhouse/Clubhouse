/**
 * What to call an `Error` in `exception.type`. Packaged builds minify, so
 * `constructor.name` is a letter there and comes last. No imports: the main
 * and renderer facades both use this.
 */

/** Letters and digits only, so a message, a path or an app id can't pass. */
const TYPE_NAME = /^[A-Z][A-Za-z0-9]{0,63}$/;
/** A fixed code word such as `not_found` or `ECONNRESET`: no digits, so no ids. */
const CODE_WORD = /^(?=.{1,64}$)(?:[a-z]+(?:_[a-z]+)*|[A-Z]+(?:_[A-Z]+)*)$/;
const IDENTIFIER = /^[A-Za-z_$][\w$.]{0,63}$/;

const matching = (value: unknown, pattern: RegExp): string | undefined =>
  typeof value === 'string' && pattern.test(value) ? value : undefined;

/**
 * In order: a `name` of its own; a `telemetryName` (for classes whose messages
 * people see, where setting `name` would change `String(error)`); a subclass's
 * `code`; the constructor name.
 */
export function stableErrorTypeName(error: Error): string {
  const { name, telemetryName, code } = error as Error & { telemetryName?: unknown; code?: unknown };
  return (name === 'Error' ? undefined : matching(name, TYPE_NAME))
    ?? matching(telemetryName, TYPE_NAME)
    ?? (Object.getPrototypeOf(error) === Error.prototype ? undefined : matching(code, CODE_WORD))
    ?? matching(error.constructor?.name, IDENTIFIER)
    ?? 'Error';
}
