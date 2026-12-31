/**
 * The settings a template carries: read from an agent, checked, kept, compared key by key and
 * shown as words.
 */
import { ACCESS_LEVELS, accessLabel, isAccessLevel, withAccess } from '../../../shared/agent-access';
import { grantKey, grantTargetLabel, isFixedGrant, isHelperControlRow, normalizeTemplateGrants, type GrantChange, type TemplateGrant } from '../../../shared/agent-grant-changes';
import { GRANT_ACTION_LABELS, type GrantAction } from '../../../shared/agent-grants';
import { isEffortValue } from '../../../shared/agent-helpers';
import { formatContextChoice } from '../../../shared/context-window';
import { errorText } from '../../../shared/error-text';
import { validateExecutionPolicy } from '../../../shared/execution-policy';
import { normalizeIdleSleep } from '../../../shared/idle-sleep';
import type { ManagedTemplateSettings } from '../../../shared/managed-agents-types';
import { validateOrchestrationPatch } from '../../../shared/orchestration-policy';
import { pickTruthy } from '../../../shared/records';
import type { DurableAgentConfig } from '../../../shared/types';
import { carriedAgentGrants } from '../agent-template-grants';
import { agentAccess, getDefaultAccess, getPermissionMode } from '../free-agent-settings';
import { ManagedError } from './managed-errors';

/** An agent's settings as a template carries them. `projectPath` turns a pre-#2761 Free Agent Mode into its level. */
export function settingsOf(agent: DurableAgentConfig, projectPath?: string, grants: readonly GrantChange[] = grantsOf(agent.id)): ManagedTemplateSettings {
  return {
    ...(grants.length > 0 && { grants: grants.map((g) => ({ action: g.action, target: g.target, mode: g.mode })) }),
    ...pickTruthy(agent, ['orchestrator', 'model', 'effort', 'contextWindow', 'sandbox', 'approvalPolicy']),
    ...((agent.access !== undefined || agent.freeAgentMode !== undefined) && { access: agentAccess(agent, projectPath) }),
    ...(agent.orchestration && Object.keys(agent.orchestration).length > 0 && { orchestration: { ...agent.orchestration } }),
    ...(agent.managed && agent.isolateMcps !== undefined && { isolateMcps: agent.isolateMcps }),
    ...(agent.idleSleep !== undefined && { idleSleep: agent.idleSleep }),
    ...(agent.helperTemplateId && { helperTemplateId: agent.helperTemplateId }),
  };
}

/** What an agent carries over its default permissions (#2971); none when they can't be read. */
function grantsOf(agentId: string): GrantChange[] {
  try {
    return carriedAgentGrants(agentId);
  } catch {
    // telemetry-exempt: a template saved without them gets the defaults, which the person sees on the template.
    return [];
  }
}

/**
 * The settings a template keeps: the ones it sets, checked. A `null` (apply
 * only) or a value that isn't one of the setting's is left out, so a saved
 * template never carries one.
 */
export function templateSettingsToKeep(settings: ManagedTemplateSettings): ManagedTemplateSettings {
  validateExecutionPolicy(settings);
  const { effort, contextWindow, idleSleep, helperTemplateId, grants, sandbox, approvalPolicy, isolateMcps, ...rest } = settings;
  const out: ManagedTemplateSettings = withAccess({ ...rest }, getPermissionMode());
  if (typeof isolateMcps === 'boolean') out.isolateMcps = isolateMcps;
  if (sandbox != null) out.sandbox = sandbox;
  if (approvalPolicy != null) out.approvalPolicy = approvalPolicy;
  const kept = normalizeTemplateGrants(grants);
  if (kept?.length) out.grants = kept;
  if (isEffortValue(effort)) out.effort = effort;
  if (typeof contextWindow === 'string' && contextWindow) out.contextWindow = contextWindow;
  const idle = normalizeIdleSleep(idleSleep);
  if (idle !== 'inherit') out.idleSleep = idle;
  if (typeof helperTemplateId === 'string' && helperTemplateId && helperTemplateId.length <= 128) out.helperTemplateId = helperTemplateId;
  return out;
}

/**
 * A template's settings from a push or preview, checked: a value a setting
 * doesn't take refuses the whole call. `null` (back to the default) is
 * dropped, as a saved template never keeps one.
 */
export function checkTemplateSettings(raw: unknown): ManagedTemplateSettings {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new ManagedError('invalid', 'settings must be an object.');
  const s = raw as Record<string, unknown>;
  validateExecutionPolicy(s);
  const bad = (what: string): never => { throw new ManagedError('invalid', `The template's ${what}. Nothing was changed.`); };
  if (s.orchestrator !== undefined && (typeof s.orchestrator !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(s.orchestrator))) bad('CLI isn\'t a CLI id');
  if (s.model !== undefined && (typeof s.model !== 'string' || !s.model || s.model.length > 200)) bad('model isn\'t a model id');
  if (s.contextWindow != null && (typeof s.contextWindow !== 'string' || !s.contextWindow)) bad('contextWindow must be an offered Context choice id or null');
  if (s.effort !== undefined && s.effort !== null && !isEffortValue(s.effort)) bad('effort isn\'t an effort level such as low, medium or high');
  if (s.isolateMcps !== undefined && typeof s.isolateMcps !== 'boolean') bad('Isolate MCPs must be true or false');
  if (s.freeAgentMode !== undefined && typeof s.freeAgentMode !== 'boolean') bad('freeAgentMode must be true or false');
  if (s.access !== undefined && !isAccessLevel(s.access)) bad(`access isn't one of ${ACCESS_LEVELS.join(', ')}`);
  if (s.idleSleep !== undefined && s.idleSleep !== null && s.idleSleep !== 'never'
    && !(typeof s.idleSleep === 'number' && Number.isInteger(s.idleSleep) && s.idleSleep > 0)) bad('auto-sleep must be "never" or whole minutes');
  if (s.helperTemplateId !== undefined && s.helperTemplateId !== null
    && (typeof s.helperTemplateId !== 'string' || s.helperTemplateId.length > 128)) bad('helper template isn\'t a template id');
  if (s.grants !== undefined) {
    // Fixed rows and Helper control's rows are dropped quietly when kept; anything malformed refuses the call.
    const wellFormed = Array.isArray(s.grants)
      && (s.grants as unknown[]).every((g) => normalizeTemplateGrants([g], (g as TemplateGrant)?.action === 'connection.read')?.length === 1 || isDroppedQuietly(g));
    if (!wellFormed) bad('Clubhouse permissions aren\'t a list of an action, a target, and off, ask or allow');
  }
  if (s.orchestration !== undefined) {
    try {
      validateOrchestrationPatch(s.orchestration);
    } catch (err) {
      // telemetry-exempt: refused to the caller with the reason.
      bad(`orchestration is invalid (${errorText(err)})`);
    }
  }
  return templateSettingsToKeep(s as ManagedTemplateSettings);
}

/** A fixed row or a Helper control row: well-formed, but never kept in a template. */
function isDroppedQuietly(g: unknown): boolean {
  const e = g as { action?: GrantAction; target?: TemplateGrant['target'] };
  return !!e?.action && !!e.target && (isFixedGrant(e as TemplateGrant) || isHelperControlRow(e as TemplateGrant));
}

export function flattenSettings(settings: ManagedTemplateSettings): Record<string, unknown> {
  const out: Record<string, unknown> = { isolateMcps: settings.isolateMcps !== false };
  if (settings.sandbox != null) out.sandbox = settings.sandbox;
  if (settings.approvalPolicy != null) out.approvalPolicy = settings.approvalPolicy;
  if (settings.orchestrator !== undefined) out.orchestrator = settings.orchestrator;
  if (settings.model !== undefined) out.model = settings.model;
  if (settings.effort !== undefined && settings.effort !== null) out.effort = settings.effort;
  if (settings.contextWindow != null) out.contextWindow = settings.contextWindow;
  const access = withAccess(settings, getPermissionMode()).access;
  if (access !== undefined) out.access = access;
  for (const [k, v] of Object.entries(settings.orchestration ?? {})) out[`orchestration.${k}`] = v;
  if (settings.idleSleep !== undefined && settings.idleSleep !== null) out.idleSleep = settings.idleSleep;
  if (settings.helperTemplateId) out.helperTemplateId = settings.helperTemplateId;
  // One key per permission, so the push dialog lists each one that changes (#2971).
  for (const g of settings.grants ?? []) if (g.mode !== null) out[`grants.${grantKey(g)}`] = g.mode;
  return out;
}

export function grantByKey(settings: ManagedTemplateSettings | undefined, key: string): TemplateGrant | undefined {
  return settings?.grants?.find((g) => `grants.${grantKey(g)}` === key);
}

/** "Clubhouse permission: Send messages and files (Connected agents)". */
export function grantChangeLabel(g: Pick<TemplateGrant, 'action' | 'target'>): string {
  return `Clubhouse permission: ${GRANT_ACTION_LABELS[g.action] ?? g.action} (${grantTargetLabel(g.target)})`;
}

// ── In words ──

/** A setting's value as the push dialog shows it. Helper templates by name. */
export type SettingLabeler = (key: string, value: unknown) => string;

export function settingLabel(value: unknown): string {
  if (value === undefined || value === null) return 'unset';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

export function labelerFor(templateName: (id: string) => string | undefined): SettingLabeler {
  const unset: Record<string, string> = { effort: 'CLI default', contextWindow: 'CLI default', idleSleep: 'app default', helperTemplateId: 'app default' };
  return (key, value) => {
    if ((value === undefined || value === null) && unset[key]) return unset[key];
    // A template without a level gives agents the Default access (#2998), as creation does.
    if (key === 'access' && (value === undefined || value === null)) return `${accessLabel(getDefaultAccess())} (Default access)`;
    if (key === 'helperTemplateId' && typeof value === 'string') return templateName(value) ?? value;
    if (key === 'contextWindow' && typeof value === 'string') return `${formatContextChoice(value)} (saved for next start)`;
    if (key === 'isolateMcps') return value === false ? 'Off' : 'On';
    if (key === 'idleSleep' && typeof value === 'number') return `${value} min`;
    if (key === 'access' && isAccessLevel(value)) return accessLabel(value);
    if (key.startsWith('grants.')) return value === 'allow' ? 'Allow' : value === 'ask' ? 'Ask first' : value === 'off' ? 'Off' : 'default';
    return settingLabel(value);
  };
}
