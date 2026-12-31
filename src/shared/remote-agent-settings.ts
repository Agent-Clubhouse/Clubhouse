import { isBoolean, isString, listOf, nullable, oneOf, openRecord, optional, text, type Checked } from './shapes';
/** Bounded display evidence only. No instructions, MCP definitions, env values, paths or grants. */
export const REMOTE_SETTINGS_MAX_BYTES = 64 * 1024;
const display = text(1024);
const names = nullable(listOf(display, 100));
/** Whose settings they are is the caller's to check. */
export const isAnyAgentsSettings = openRecord({
  version: oneOf(1), agentId: isString, readOnly: oneOf(true), provider: display,
  /** Configured next-start provider, absent on older hosts. */
  providerId: optional(text(1024, 1)),
  model: display,
  /** The host's next-start runtime; live runtime comes from chat/snapshot evidence. */
  runtime: oneOf('chat', 'terminal'),
  access: display, executionPolicy: display, isolateMcps: optional(isBoolean), autoSleep: nullable(display), context: nullable(display),
  setup: openRecord({
    state: oneOf('ok', 'error'), managed: isBoolean, template: nullable(display), instructions: display, skills: names, mcps: names,
    updatedBy: optional(display), updatedAt: optional(display), waiting: optional(isBoolean),
  }),
});
export type RemoteAgentSettings = Checked<typeof isAnyAgentsSettings>;

/** Treat malformed/new contracts as unavailable, never as local defaults. */
export const isRemoteAgentSettings = (value: unknown, agentId: string): value is RemoteAgentSettings =>
  isAnyAgentsSettings(value) && value.agentId === agentId;
