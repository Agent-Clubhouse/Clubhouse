import { isLegacyFreeAgent, type AccessLevel } from '../../../../shared/agent-access';
import type { QuickAgentDefaults } from '../../../../shared/types';
import { sameSaved } from './sameSaved';

/** The quick agent defaults as their form holds them. */
export interface QuickDraft {
  systemPrompt: string;
  /** One per line. */
  allowedTools: string;
  /** The saved model, or the one picked from the list. */
  model: string;
  /** Custom... was picked or typed into, so `customModel` is the model. */
  custom: boolean;
  customModel: string;
  /** The saved or picked level; unset starts quick agents at the app's Default access. */
  access?: AccessLevel;
  /** Alone it is a legacy save, kept as is unless the level is picked. */
  freeAgentMode?: boolean;
}

export const NO_QUICK_DRAFT: QuickDraft = { systemPrompt: '', allowedTools: '', model: '', custom: false, customModel: '' };

export function quickDraftFrom(saved: QuickAgentDefaults | undefined): QuickDraft {
  return {
    ...NO_QUICK_DRAFT,
    systemPrompt: saved?.systemPrompt || '',
    allowedTools: (saved?.allowedTools || []).join('\n'),
    model: saved?.defaultModel || '',
    access: saved?.access,
    freeAgentMode: saved?.freeAgentMode,
  };
}

export const pickQuickAccess = (access: AccessLevel): Partial<QuickDraft> => ({ access, freeAgentMode: isLegacyFreeAgent(access) || undefined });

/** The model the draft saves; empty for none of its own. */
function draftModel(draft: QuickDraft): string {
  const model = (draft.custom ? draft.customModel : draft.model).trim();
  return model === 'default' ? '' : model;
}

export function sameQuickDraft(a: QuickDraft, b: QuickDraft): boolean {
  return a.systemPrompt === b.systemPrompt && a.allowedTools === b.allowedTools
    && draftModel(a) === draftModel(b) && a.access === b.access && a.freeAgentMode === b.freeAgentMode;
}

export function quickDefaultsFrom(draft: QuickDraft): QuickAgentDefaults {
  const defaults: QuickAgentDefaults = {};
  if (draft.systemPrompt.trim()) defaults.systemPrompt = draft.systemPrompt.trim();
  const tools = draft.allowedTools.split('\n').map((l) => l.trim()).filter(Boolean);
  if (tools.length > 0) defaults.allowedTools = tools;
  const model = draftModel(draft);
  if (model) defaults.defaultModel = model;
  if (draft.access) defaults.access = draft.access;
  if (draft.freeAgentMode) defaults.freeAgentMode = true;
  return defaults;
}

/** Whether the defaults read back are the ones sent. */
export function quickDefaultsSaved(read: QuickAgentDefaults | undefined, sent: QuickAgentDefaults): boolean {
  const { access: readAccess, ...rest } = read ?? {};
  const { access, ...sentRest } = sent;
  // Main fills in the level of a legacy on/off when it reads it (#2761).
  const sameAccess = access === undefined ? sent.freeAgentMode !== undefined || readAccess === undefined : readAccess === access;
  return sameAccess && sameSaved(rest, sentRest);
}
