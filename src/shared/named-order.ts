/** The items `ids` names, in that order, then any others as they were. */
export function inNamedOrder<T extends { id: string }>(items: readonly T[], ids: readonly string[]): T[] {
  const rest = new Map(items.map((item) => [item.id, item]));
  const named: T[] = [];
  for (const id of ids) {
    const item = rest.get(id);
    if (item) named.push(item);
    rest.delete(id);
  }
  return [...named, ...rest.values()];
}
