/** Local manifest only. Extend each schema and its result projection together. */
export interface ReviewedTool {
  readonly name: string;
  readonly schema: 'empty';
  readonly grant: 'allow' | 'ask' | 'deny';
  readonly actor: boolean;
  readonly target: boolean;
  readonly action: boolean;
  readonly serviceScope: boolean;
}

export function publicName(name: string): boolean {
  return typeof name === 'string' && /^[a-z][a-z0-9_]{0,31}$/.test(name)
    && !name.includes('__') && !name.endsWith('_') && name !== 'constructor';
}

export function permittedTools(manifest: readonly ReviewedTool[]): readonly string[] {
  if (!Array.isArray(manifest) || manifest.length > 64) throw new Error('Unsupported manifest');
  const names = new Set<string>();
  const allowed: string[] = [];
  for (const tool of manifest) {
    const { name, schema, grant, actor, target, action, serviceScope } = tool;
    if (!publicName(name) || names.has(name)) throw new Error('Unsupported tool');
    names.add(name);
    if (schema === 'empty' && grant === 'allow' && actor === true && target === true
      && action === true && serviceScope === true) allowed.push(name);
  }
  return Object.freeze(allowed.sort());
}

export function emptyArguments(input: unknown): boolean {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const prototype = Object.getPrototypeOf(input);
  return (prototype === null || prototype === Object.prototype) && Reflect.ownKeys(input).length === 0;
}

/** Bound replay memory without evicting a still usable request ID. */
export class RequestIds {
  readonly #seen = new Set<string | number>();

  take(id: unknown): boolean {
    if (typeof id !== 'string' && typeof id !== 'number') return false;
    if (typeof id === 'string' ? !/^[\w.:-]{1,128}$/.test(id) : !Number.isSafeInteger(id) || id < 0) return false;
    if (this.#seen.size >= 4096 || this.#seen.has(id)) return false;
    this.#seen.add(id);
    return true;
  }
}
