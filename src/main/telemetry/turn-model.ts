/** Fold only bounded model codes and numeric context evidence, never catalog/content. */
import type { ChatEvent } from '../../shared/chat';
import { ATTR, type TelAttr } from '../../shared/telemetry/attributes';
import { exactModel, effortLevel } from '../../shared/telemetry/model-values';
import { providerTelemetryCode } from '../../shared/providers/descriptors';
import { modelFamily } from './spawn-telemetry';

export class TurnModel {
  // Retained only to detect replacements, including different custom ids in the same bucket.
  // Never included in attributes or diagnostics.
  private rawModel?: string | null;
  private model = exactModel();
  private effort = effortLevel();
  private provider = providerTelemetryCode('');
  private used?: number;
  private limit?: number;
  fold(event: ChatEvent): void {
    const valid = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
    if (event.type === 'turn_started') this.used = undefined;
    if (event.type === 'session_started') {
      this.provider = providerTelemetryCode(event.data.provider);
      this.rawModel = event.data.model;
      this.model = exactModel(event.data.model);
    } else if (event.type === 'session_info') {
      if (event.data.model !== undefined) {
        if (event.data.model !== this.rawModel) {
          this.used = undefined;
          this.limit = undefined;
          this.effort = effortLevel();
        }
        this.rawModel = event.data.model;
        this.model = exactModel(event.data.model);
      }
      if (event.data.effort !== undefined) this.effort = effortLevel(event.data.effort);
      const limit = event.data.contextLimits?.effectiveTokens;
      if (valid(limit)) this.limit = limit;
    } else if (event.type === 'model_changed') {
      this.rawModel = event.data.modelId;
      this.model = exactModel(event.data.modelId);
      this.effort = effortLevel(event.data.effort);
      this.used = undefined;
      this.limit = undefined;
    } else if (event.type === 'usage' && !event.data.subagentId && event.data.context) {
      if (valid(event.data.context.used)) this.used = event.data.context.used;
      if (valid(event.data.context.size)) this.limit = event.data.context.size;
    }
  }
  dimensions(): TelAttr[] {
    return [ATTR.orchestrator(this.provider), ATTR.modelFamily(modelFamily(this.model)), ATTR.modelExact(this.model), ATTR.turnEffort(this.effort)];
  }
  attributes(): TelAttr[] {
    return [...this.dimensions(), ...(this.used === undefined ? [] : [ATTR.contextTokens(this.used)]), ...(this.limit === undefined ? [] : [ATTR.contextLimit(this.limit)])];
  }
}
