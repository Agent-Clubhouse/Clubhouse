type Later<Fn> = Fn extends (...args: infer Args) => infer Result ? (...args: Args) => Promise<Awaited<Result>> : never;

/**
 * These functions of a module, or of an object, which `load` finds only when one of them is called:
 * listing them loads nothing. Each is looked up on every call, and gets just what it was called with.
 */
export function lazyFunctions<Module extends object, Name extends keyof Module>(
  load: () => Module | PromiseLike<Module>,
  ...names: Name[]
): { [Key in Name]: Later<Module[Key]> } {
  const later = (name: Name) => async (...args: unknown[]): Promise<unknown> => {
    const module = await load();
    return (module[name] as unknown as (...given: unknown[]) => unknown).apply(module, args);
  };
  return Object.fromEntries(names.map((name) => [name, later(name)])) as unknown as { [Key in Name]: Later<Module[Key]> };
}
