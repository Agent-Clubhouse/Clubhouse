/**
 * Project selected scalar metadata out of a provider JSON record. Walk the
 * syntax of skipped fields without decoding their values or copying subtrees
 * (messages, prompts, tool data). Files and input lines have separate limits.
 */
type Selection = { readonly [key: string]: true | Selection };
export type UsageJson = { [key: string]: string | number | boolean | null | UsageJson };

export function readUsageJson(input: string, selection: Selection): UsageJson {
  // eslint-disable-next-line no-control-regex -- JSON disallows literal C0 control characters in strings.
  const scalar = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[Ee][+-]?[0-9]+)?|true|false|null/y;
  const white = /[ \r\n\t]*/y;
  let at = 0;
  const invalid = (): never => { throw new Error('Invalid usage history JSON.'); };
  const space = () => { white.lastIndex = at; white.test(input); at = white.lastIndex; };

  function literal(decode: boolean): string | number | boolean | null | undefined {
    scalar.lastIndex = at;
    // A sticky test advances over the token without constructing a match array.
    if (!scalar.test(input)) return invalid();
    const from = at;
    at = scalar.lastIndex;
    return decode && at - from <= 256 ? JSON.parse(input.slice(from, at)) : undefined;
  }

  function value(select: true | Selection | undefined, depth: number): UsageJson[string] | undefined {
    if (depth > 80) return invalid();
    space();
    const start = input[at];
    if (start !== '{' && start !== '[') return literal(select === true);
    const array = start === '[';
    const shape = !array && typeof select === 'object' ? select : undefined;
    const result: UsageJson | undefined = shape ? Object.create(null) : undefined;
    const end = array ? ']' : '}';
    at++;
    space();
    if (input[at] === end) { at++; return result; }
    for (;;) {
      let key: string | undefined;
      if (!array) {
        if (input[at] !== '"') return invalid();
        const decoded = literal(shape !== undefined);
        if (typeof decoded === 'string' && shape && Object.prototype.hasOwnProperty.call(shape, decoded)) key = decoded;
        space();
        if (input[at++] !== ':') return invalid();
      }
      const item = value(key === undefined ? undefined : shape?.[key], depth + 1);
      if (key !== undefined && result) {
        // Duplicate selected keys make the provider evidence ambiguous.
        if (Object.prototype.hasOwnProperty.call(result, key)) return invalid();
        result[key] = item ?? null;
      }
      space();
      const delimiter = input[at++];
      if (delimiter === end) return result;
      if (delimiter !== ',') return invalid();
      space();
    }
  }

  const projected = value(selection, 0);
  space();
  if (at !== input.length || projected === null || typeof projected !== 'object') return invalid();
  return projected;
}
