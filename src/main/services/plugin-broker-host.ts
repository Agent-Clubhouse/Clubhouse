/**
 * Host-state broker methods for isolated community plugins (#4939 step 6).
 *
 * DORMANT: registered only by `installPluginIsolatedRuntime()`, which is a
 * no-op unless the unpackaged dev/E2E isolated runtime gate is on.
 *
 * Two kinds of method live here:
 * - `broker-host` methods (ui notices and dialogs, commands, events,
 *   navigation, badges, window title). Main validates the params against a
 *   strict allow-list schema and `PluginBroker.forwardToHost` stamps the
 *   `pluginId` from the port binding. Any `pluginId` (or other unknown field)
 *   in the params is dropped here, so the host never sees a caller-supplied
 *   identity.
 * - `broker-main` methods (`logging.*`, `sounds.*`) handled directly in main.
 *
 * Command IDs are bare names (no `:`), so the host's `${pluginId}:${commandId}`
 * namespace is always the port's own; a plugin cannot name another plugin's
 * command.
 *
 * Nothing here answers an approval. `ui.showConfirm`, `ui.showInput` and
 * `ui.showApprovalDialog` are rendered by the host and resolve only from a
 * trusted host click or key press.
 */
import type { LogLevel } from '../../shared/types';
import type { PluginPermission } from '../../shared/plugin-types';
import { pluginDiagNamespace } from '../../shared/telemetry/diag';
import { appLog } from './log-service';
import * as soundService from './sound-service';
import type { PluginBroker, PluginBrokerMethodDefinition } from './plugin-broker';

/** Bare command ID: no `:` so a plugin can never address another plugin's namespace. */
export const ISOLATED_COMMAND_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Host event names the plugin event bus emits (`agent:completed`, `agent:status-changed`, ...). */
export const ISOLATED_EVENT_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}:[a-z][a-z0-9-]{0,63}$/;

export const PLUGIN_BROKER_HOST_LIMITS = {
  MAX_NOTICE_CHARS: 2_000,
  MAX_DIALOG_TEXT_CHARS: 4_000,
  MAX_INPUT_DEFAULT_CHARS: 10_000,
  MAX_LABEL_CHARS: 200,
  MAX_APPROVAL_ACTIONS: 8,
  MAX_COMMAND_ARGS: 16,
  MAX_BINDING_CHARS: 100,
  MAX_ID_CHARS: 256,
  MAX_LOG_MESSAGE_CHARS: 8_000,
  /** Host dialogs wait on a person; the host caps open dialogs per frame. */
  DIALOG_TIMEOUT_MS: 30 * 60_000,
  /** Above the host's in-frame command timeout (60 s), so the host answers first. */
  COMMAND_EXECUTE_TIMEOUT_MS: 75_000,
} as const;

function asPlainObject(raw: unknown): Record<string, unknown> {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Params must be an object');
  }
  const proto = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) {
    throw new Error('Params must be a plain object');
  }
  return raw as Record<string, unknown>;
}

function requireString(value: unknown, maxChars: number, { allowEmpty = false } = {}): string {
  if (typeof value !== 'string') throw new Error('Expected a string');
  if (!allowEmpty && value.length === 0) throw new Error('Expected a non-empty string');
  if (value.length > maxChars) throw new Error('String too long');
  return value;
}

function optionalString(value: unknown, maxChars: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  return requireString(value, maxChars, { allowEmpty: true });
}

function optionalBoolean(value: unknown): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') throw new Error('Expected a boolean');
  return value;
}

export function requireCommandId(value: unknown): string {
  if (typeof value !== 'string' || !ISOLATED_COMMAND_ID_PATTERN.test(value)) {
    throw new Error('Invalid command ID');
  }
  return value;
}

function requireEventName(value: unknown): string {
  if (typeof value !== 'string' || !ISOLATED_EVENT_NAME_PATTERN.test(value)) {
    throw new Error('Invalid event name');
  }
  return value;
}

function requireId(value: unknown): string {
  const id = requireString(value, PLUGIN_BROKER_HOST_LIMITS.MAX_ID_CHARS);
  if (/[\0\r\n]/.test(id)) throw new Error('Invalid ID');
  return id;
}

function noParams(raw: unknown): Record<string, never> {
  asPlainObject(raw);
  return {};
}

export interface ShowConfirmParams {
  readonly message: string;
  readonly options?: { readonly destructive?: boolean; readonly confirmLabel?: string };
}

export interface ShowApprovalParams {
  readonly options: {
    readonly title: string;
    readonly summary: string;
    readonly actions: ReadonlyArray<{
      readonly label: string;
      readonly value: string;
      readonly style?: 'primary' | 'danger' | 'default';
    }>;
  };
}

export interface BadgeSetParams {
  readonly badge: {
    readonly key: string;
    readonly type: 'count' | 'dot';
    readonly value?: number;
    readonly target: { readonly tab: string } | { readonly appPlugin: true };
  };
}

const APPROVAL_ACTION_STYLES = new Set(['primary', 'danger', 'default']);

function validateApprovalOptions(raw: unknown): ShowApprovalParams['options'] {
  const obj = asPlainObject(raw);
  const L = PLUGIN_BROKER_HOST_LIMITS;
  const title = requireString(obj.title, L.MAX_LABEL_CHARS);
  const summary = requireString(obj.summary, L.MAX_DIALOG_TEXT_CHARS, { allowEmpty: true });
  if (!Array.isArray(obj.actions) || obj.actions.length === 0 || obj.actions.length > L.MAX_APPROVAL_ACTIONS) {
    throw new Error('Approval dialog requires 1-8 actions');
  }
  const seen = new Set<string>();
  const actions = obj.actions.map((rawAction) => {
    const action = asPlainObject(rawAction);
    const label = requireString(action.label, L.MAX_LABEL_CHARS);
    const value = requireString(action.value, L.MAX_LABEL_CHARS);
    if (seen.has(value)) throw new Error('Duplicate approval action value');
    seen.add(value);
    const style = action.style;
    if (style !== undefined && (typeof style !== 'string' || !APPROVAL_ACTION_STYLES.has(style))) {
      throw new Error('Invalid approval action style');
    }
    return {
      label,
      value,
      ...(style !== undefined ? { style: style as 'primary' | 'danger' | 'default' } : {}),
    };
  });
  return { title, summary, actions };
}

function validateBadge(raw: unknown): BadgeSetParams['badge'] {
  const obj = asPlainObject(raw);
  const key = requireString(obj.key, PLUGIN_BROKER_HOST_LIMITS.MAX_LABEL_CHARS);
  if (obj.type !== 'count' && obj.type !== 'dot') throw new Error('Invalid badge type');
  let value: number | undefined;
  if (obj.value !== undefined) {
    if (typeof obj.value !== 'number' || !Number.isFinite(obj.value)) throw new Error('Invalid badge value');
    value = obj.value;
  }
  const target = asPlainObject(obj.target);
  let safeTarget: BadgeSetParams['badge']['target'];
  if (typeof target.tab === 'string') {
    safeTarget = { tab: requireString(target.tab, PLUGIN_BROKER_HOST_LIMITS.MAX_LABEL_CHARS) };
  } else if (target.appPlugin === true) {
    safeTarget = { appPlugin: true };
  } else {
    throw new Error('Invalid badge target');
  }
  return { key, type: obj.type, ...(value !== undefined ? { value } : {}), target: safeTarget };
}

/** Structured-clone-safe, bounded command args (the broker's size estimator still applies). */
function validateCommandArgs(raw: unknown): unknown[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > PLUGIN_BROKER_HOST_LIMITS.MAX_COMMAND_ARGS) {
    throw new Error('Invalid command args');
  }
  return raw.slice();
}

type HostDefinition = PluginBrokerMethodDefinition<unknown, unknown>;

function hostMethod<TParams>(
  method: string,
  permissions: readonly PluginPermission[],
  validateParams: (raw: unknown) => TParams,
  hostForwardTimeoutMs?: number,
): HostDefinition {
  return {
    method,
    route: 'broker-host',
    permissions,
    validateParams: validateParams as (raw: unknown) => unknown,
    ...(hostForwardTimeoutMs !== undefined ? { hostForwardTimeoutMs } : {}),
  };
}

/** Every `broker-host` method this step forwards to the trusted host renderer. */
export function buildPluginBrokerHostDefinitions(): HostDefinition[] {
  const L = PLUGIN_BROKER_HOST_LIMITS;
  const commandOnly = (raw: unknown) => ({ commandId: requireCommandId(asPlainObject(raw).commandId) });
  const eventOnly = (raw: unknown) => ({ event: requireEventName(asPlainObject(raw).event) });
  const agentOnly = (raw: unknown) => ({ agentId: requireId(asPlainObject(raw).agentId) });

  return [
    // ── ui (notifications) ─────────────────────────────────────────────
    hostMethod('ui.showNotice', ['notifications'], (raw) => ({
      message: requireString(asPlainObject(raw).message, L.MAX_NOTICE_CHARS, { allowEmpty: true }),
    })),
    hostMethod('ui.showError', ['notifications'], (raw) => ({
      message: requireString(asPlainObject(raw).message, L.MAX_NOTICE_CHARS, { allowEmpty: true }),
    })),
    hostMethod<ShowConfirmParams>('ui.showConfirm', ['notifications'], (raw) => {
      const obj = asPlainObject(raw);
      const message = requireString(obj.message, L.MAX_DIALOG_TEXT_CHARS, { allowEmpty: true });
      if (obj.options === undefined || obj.options === null) return { message };
      const opts = asPlainObject(obj.options);
      const destructive = optionalBoolean(opts.destructive);
      const confirmLabel = optionalString(opts.confirmLabel, L.MAX_LABEL_CHARS);
      return {
        message,
        options: {
          ...(destructive !== undefined ? { destructive } : {}),
          ...(confirmLabel !== undefined ? { confirmLabel } : {}),
        },
      };
    }, L.DIALOG_TIMEOUT_MS),
    hostMethod('ui.showInput', ['notifications'], (raw) => {
      const obj = asPlainObject(raw);
      const prompt = requireString(obj.prompt, L.MAX_DIALOG_TEXT_CHARS, { allowEmpty: true });
      const defaultValue = optionalString(obj.defaultValue, L.MAX_INPUT_DEFAULT_CHARS);
      return { prompt, ...(defaultValue !== undefined ? { defaultValue } : {}) };
    }, L.DIALOG_TIMEOUT_MS),
    hostMethod<ShowApprovalParams>('ui.showApprovalDialog', ['notifications'], (raw) => ({
      options: validateApprovalOptions(asPlainObject(raw).options),
    }), L.DIALOG_TIMEOUT_MS),

    // ── commands ───────────────────────────────────────────────────────
    hostMethod('commands.register', ['commands'], commandOnly),
    hostMethod('commands.registerWithHotkey', ['commands'], (raw) => {
      const obj = asPlainObject(raw);
      const commandId = requireCommandId(obj.commandId);
      const title = requireString(obj.title, L.MAX_LABEL_CHARS);
      const defaultBinding = requireString(obj.defaultBinding, L.MAX_BINDING_CHARS, { allowEmpty: true });
      let global: boolean | undefined;
      if (obj.options !== undefined && obj.options !== null) {
        global = optionalBoolean(asPlainObject(obj.options).global);
      }
      return { commandId, title, defaultBinding, ...(global !== undefined ? { options: { global } } : {}) };
    }),
    hostMethod('commands.unregister', ['commands'], commandOnly),
    hostMethod('commands.execute', ['commands'], (raw) => {
      const obj = asPlainObject(raw);
      return { commandId: requireCommandId(obj.commandId), args: validateCommandArgs(obj.args) };
    }, L.COMMAND_EXECUTE_TIMEOUT_MS),
    hostMethod('commands.clearBinding', ['commands'], commandOnly),

    // ── events ─────────────────────────────────────────────────────────
    hostMethod('events.on', ['events'], eventOnly),
    hostMethod('events.off', ['events'], eventOnly),

    // ── navigation ─────────────────────────────────────────────────────
    hostMethod('navigation.focusAgent', ['navigation'], agentOnly),
    hostMethod('navigation.setExplorerTab', ['navigation'], (raw) => ({
      tabId: requireId(asPlainObject(raw).tabId),
    })),
    hostMethod('navigation.popOutAgent', ['navigation'], agentOnly),
    hostMethod('navigation.toggleSidebar', ['navigation'], noParams),
    hostMethod('navigation.toggleAccessoryPanel', ['navigation'], noParams),

    // ── badges ─────────────────────────────────────────────────────────
    hostMethod<BadgeSetParams>('badges.set', ['badges'], (raw) => ({
      badge: validateBadge(asPlainObject(raw).badge),
    })),
    hostMethod('badges.clear', ['badges'], (raw) => ({
      key: requireString(asPlainObject(raw).key, L.MAX_LABEL_CHARS),
    })),
    hostMethod('badges.clearAll', ['badges'], noParams),

    // ── window (no permission, as in-process) ──────────────────────────
    hostMethod('window.setTitle', [], (raw) => ({
      title: requireString(asPlainObject(raw).title, L.MAX_LABEL_CHARS, { allowEmpty: true }),
    })),
    hostMethod('window.resetTitle', [], noParams),
  ];
}

const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error', 'fatal'];

export interface PluginBrokerHostDeps {
  readonly log?: typeof appLog;
  readonly listSoundPacks?: () => Promise<Array<{ id: string; name: string; source: string }>>;
}

/** `broker-main` methods for logging and sounds, mirroring the in-process APIs. */
export function buildPluginBrokerMainHostStateDefinitions(deps: PluginBrokerHostDeps = {}): HostDefinition[] {
  const log = deps.log ?? appLog;
  const listSoundPacks = deps.listSoundPacks ?? (() => soundService.getAllSoundPacks());

  const definitions: HostDefinition[] = LOG_LEVELS.map((level): HostDefinition => ({
    method: `logging.${level}`,
    route: 'broker-main',
    permissions: ['logging'],
    validateParams: (raw) => {
      const obj = asPlainObject(raw);
      const message = requireString(obj.message, PLUGIN_BROKER_HOST_LIMITS.MAX_LOG_MESSAGE_CHARS, { allowEmpty: true });
      const meta = obj.meta === undefined || obj.meta === null ? undefined : asPlainObject(obj.meta);
      return { message, ...(meta ? { meta } : {}) };
    },
    handler: (ctx, params) => {
      const { message, meta } = params as { message: string; meta?: Record<string, unknown> };
      // Same namespace and cut rule as `createLoggingAPI` (#2403): a cut namespace
      // keeps the whole id in meta, and the plugin's own meta.pluginId wins.
      const ns = pluginDiagNamespace(ctx.pluginId);
      const cut = ns !== `plugin:${ctx.pluginId}`;
      const finalMeta = cut ? { pluginId: ctx.pluginId, ...meta } : meta;
      log(ns, level, message, {
        ...(ctx.projectId !== undefined ? { projectId: ctx.projectId } : {}),
        ...(finalMeta ? { meta: finalMeta } : {}),
      });
      return undefined;
    },
  }));

  definitions.push(
    {
      method: 'sounds.registerPack',
      route: 'broker-main',
      permissions: ['sounds'],
      validateParams: (raw) => {
        const name = optionalString(asPlainObject(raw).name, PLUGIN_BROKER_HOST_LIMITS.MAX_LABEL_CHARS);
        return name !== undefined ? { name } : {};
      },
      handler: (ctx, params) => {
        // As in-process: packs are discovered from the plugin's sounds/ directory;
        // registration only records the call.
        const { name } = params as { name?: string };
        log(pluginDiagNamespace(ctx.pluginId), 'info', `Sound pack registered: ${name || ctx.pluginId}`);
        return undefined;
      },
    },
    {
      method: 'sounds.unregisterPack',
      route: 'broker-main',
      permissions: ['sounds'],
      validateParams: noParams,
      handler: (ctx) => {
        log(pluginDiagNamespace(ctx.pluginId), 'info', 'Sound pack unregistered');
        return undefined;
      },
    },
    {
      method: 'sounds.listPacks',
      route: 'broker-main',
      permissions: ['sounds'],
      validateParams: noParams,
      handler: async () => (await listSoundPacks()).map((p) => ({ id: p.id, name: p.name, source: p.source })),
    },
  );

  return definitions;
}

/**
 * Register the step 6 host-state methods on `broker`. Idempotent: skips
 * methods that are already registered.
 */
export function registerPluginBrokerHostMethods(broker: PluginBroker, deps: PluginBrokerHostDeps = {}): void {
  for (const definition of [
    ...buildPluginBrokerHostDefinitions(),
    ...buildPluginBrokerMainHostStateDefinitions(deps),
  ]) {
    if (!broker.hasMethod(definition.method)) {
      broker.registerMethod(definition);
    }
  }
}
