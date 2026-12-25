/** The parts and templates Clubhouse ships, by id, retired ones included. */
import { isListed } from '../../../shared/managed-agents-types';
import type { CatalogEntry } from '../../../shared/asset-catalog-types';
import { builtinParts, builtinTemplates, DEFAULT_HELPER_TEMPLATE_ID, type BuiltinPart } from './builtins';
import type { ManagedState } from './state-store';

export const BUILTINS = new Map(builtinParts().map((p) => [p.id, p]));
export const BUILTIN_TEMPLATES = new Map(builtinTemplates().map((t) => [t.id, t]));

export function builtinPart(id: string): BuiltinPart | undefined {
  return BUILTINS.get(id);
}

/** A retired built-in part (D71): its name is free for new parts, since nothing lists it. */
export function isRetiredBuiltin(entry: CatalogEntry): boolean {
  return entry.source.kind === 'builtin' && BUILTINS.get(entry.id)?.retired === true;
}

/** The saved default while that template is still offered, else Clubhouse's own. */
export function defaultHelperTemplateIn(s: ManagedState): string {
  const id = s.defaultHelperTemplateId;
  if (id && ((BUILTIN_TEMPLATES.has(id) && isListed(BUILTIN_TEMPLATES.get(id)!)) || s.templates[id])) return id;
  return DEFAULT_HELPER_TEMPLATE_ID;
}
