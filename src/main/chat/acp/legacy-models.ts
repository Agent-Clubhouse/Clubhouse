/**
 * The older public ACP model extension, opted into by an agent's launch spec.
 * It is deliberately separate from the pinned stable 2.12 schema/methods.
 * https://github.com/agentclientprotocol/kotlin-sdk/blob/master/acp/src/commonMain/kotlin/com/agentclientprotocol/agent/AgentSession.kt
 */
import type { ChatModelOption } from '../../../shared/chat/events';

export const ACP_LEGACY_SET_MODEL = 'session/set_model';
export interface LegacyModelInfo { modelId: string; name: string; description?: string | null }
export interface LegacySessionModelState { currentModelId: string; availableModels: LegacyModelInfo[] }
/** Null is client uncertainty after an unconfirmed change, never an invented default. */
export interface LegacyModelFacts { currentModelId: string | null; availableModels: LegacyModelInfo[] }

export function readLegacyModels(value: unknown): LegacyModelFacts | undefined {
  if (value == null) return undefined;
  const state = value as Partial<LegacySessionModelState>;
  if (typeof state.currentModelId !== 'string' || !state.currentModelId || !Array.isArray(state.availableModels)) {
    throw new Error('The agent reported invalid legacy model state');
  }
  const seen = new Set<string>();
  const availableModels = state.availableModels.map((model) => {
    if (!model || typeof model.modelId !== 'string' || !model.modelId || typeof model.name !== 'string' || seen.has(model.modelId)) {
      throw new Error('The agent reported invalid legacy model choices');
    }
    seen.add(model.modelId);
    return { modelId: model.modelId, name: model.name, ...(typeof model.description === 'string' && { description: model.description }) };
  });
  return { currentModelId: state.currentModelId, availableModels };
}

export function legacyModelChoices(state: LegacyModelFacts): ChatModelOption[] {
  return state.availableModels.map((model) => ({ id: model.modelId, label: model.name || model.modelId, ...(model.description && { description: model.description }) }));
}
