/**
 * Scribe tools. The Dispatcher starts, changes, extends, stops and lists its
 * Scribes; a Scribe adds notes to its own file. What a Scribe reads goes
 * through the ordinary connection tools (scribe/scribe-watch.ts).
 */
import {
  DEFAULT_SCRIBE_DURATION_MINUTES, DEFAULT_SCRIBE_WAKE_MINUTES, MAX_SCRIBE_BRIEF_CHARS, MAX_SCRIBE_DURATION_MINUTES,
  MAX_SCRIBE_TARGETS, MAX_SCRIBE_TITLE_CHARS, SCRIBE_WAKE_MINUTES, type ScribeWatch,
} from '../../../../shared/scribe';
import { errorText } from '../../../../shared/error-text';
import { IPC } from '../../../../shared/ipc-channels';
import { broadcastToAllWindows } from '../../../util/ipc-broadcast';
import { samePath } from '../../../util/same-path';
import { knownAgents } from '../../app-event-sources';
import { isNetworkComputer } from '../../annex-agent-call-peers';
import { bindingTargetOf, connectionEnd } from '../../connection-grants';
import { appLog } from '../../log-service';
import * as projectStore from '../../project-store';
import { addScribeNote, MAX_NOTE_CHARS } from '../../scribe/scribe-notes';
import { extendScribe, listScribes, ScribeError, startScribe, stopScribe, updateScribe } from '../../scribe/scribe-service';
import { dispatcherMayRead, isLiveScribe, isWatchable, mayWatch, storedScribes } from '../../scribe/scribe-watch';
import { numberField, objectSchema, stringField, stringListField } from '../input-schema';
import type { ToolGrantDeclaration } from '../tool-grants';
import { registerGlobalTool } from '../tool-registry';
import { errorResult, jsonResult } from '../tool-result';
import type { McpToolResult } from '../types';
import { McpArgError, optionalNumber, optionalString, requireString } from './validation';

const MAX_STALL_MINUTES = 24 * 60;

type Handler = (callerId: string, args: Record<string, unknown>) => Promise<McpToolResult>;

/** `handler`, answering what it throws. */
function answered(tool: string, handler: Handler): Handler {
  return async (callerId, args) => {
    try {
      return await handler(callerId, args);
    } catch (err) {
      // telemetry-exempt: returned to the calling agent; anything unexpected is logged here
      if (!(err instanceof ScribeError || err instanceof McpArgError)) {
        appLog('core:scribe', 'warn', `${tool} failed`, { meta: { agentId: callerId, error: errorText(err) } });
      }
      return errorResult(errorText(err));
    }
  };
}

// ── Reading what to watch ───────────────────────────────────────────────────

function listArg(args: Record<string, unknown>, key: string): string[] | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item.trim())) throw new McpArgError(`${key} must be a list of ids or names`);
  return [...new Set((value as string[]).map((item) => item.trim()))];
}

/** The one of `items` a reference names, by id or name. Its name must fit only one. */
function pick<T extends { id: string; name?: string }>(items: readonly T[], ref: string, what: string): T {
  const byId = items.find((item) => item.id === ref);
  if (byId) return byId;
  const exact = items.filter((item) => item.name === ref);
  const found = exact.length ? exact : items.filter((item) => item.name?.toLowerCase() === ref.toLowerCase());
  if (found.length === 1) return found[0];
  throw new McpArgError(found.length ? `More than one ${what} is named "${ref}". Use an id: ${found.map((item) => item.id).join(', ')}.` : `There is no ${what} "${ref}" you can have watched.`);
}

function agentIds(refs: readonly string[]): string[] {
  const agents = [...knownAgents()].flatMap(([id, agent]) => (isWatchable(agent) && mayWatch(id, agent) ? [{ id, name: agent.name }] : []));
  return [...new Set(refs.map((ref) => pick(agents, ref, 'agent').id))];
}

async function projectIds(refs: readonly string[]): Promise<string[]> {
  const projects = (await projectStore.list()).filter((p) => dispatcherMayRead('project.read', { kind: 'project', projectPath: p.path }));
  return [...new Set(refs.map((ref) => (
    projects.find((p) => samePath(p.path, ref)) ?? pick(projects.map((p) => ({ id: p.id, name: p.displayName || p.name })), ref, 'project')).id))];
}

function remoteAgents(refs: readonly string[]): string[] {
  return [...new Set(refs.map((ref) => {
    const end = connectionEnd(ref);
    if (!end.machineId) throw new McpArgError(`"${ref}" is on this computer. Name it in agents.`);
    if (!isNetworkComputer(end.machineId)) throw new McpArgError(`The computer of "${ref}" is not in this Annex Network.`);
    return bindingTargetOf(end);
  }))];
}

function minutesArg(args: Record<string, unknown>, key: string, min: number, max: number): number | undefined {
  const value = optionalNumber(args, key);
  if (value !== undefined && !(Number.isInteger(value) && value >= min && value <= max)) throw new McpArgError(`${key} must be a whole number from ${min} to ${max}`);
  return value;
}

function textArg(args: Record<string, unknown>, key: 'title' | 'brief', max: number): string | undefined {
  const value = optionalString(args, key)?.trim();
  if (value && value.length > max) throw new McpArgError(`${key} can have at most ${max} characters`);
  return value || undefined;
}

/** The parts of a watch the call gives, checked. What it leaves out is left out. */
async function readWatch(args: Record<string, unknown>): Promise<Partial<ScribeWatch>> {
  const [agents, projects, remote] = [listArg(args, 'agents'), listArg(args, 'projects'), listArg(args, 'remoteAgents')];
  if ((agents?.length ?? 0) + (projects?.length ?? 0) + (remote?.length ?? 0) > MAX_SCRIBE_TARGETS) throw new McpArgError(`A Scribe can watch at most ${MAX_SCRIBE_TARGETS} agents and projects`);
  const title = textArg(args, 'title', MAX_SCRIBE_TITLE_CHARS)?.replace(/\s+/g, ' ');
  const brief = textArg(args, 'brief', MAX_SCRIBE_BRIEF_CHARS);
  const wakeMinutes = SCRIBE_WAKE_MINUTES.find((minutes) => minutes === args.wakeMinutes);
  if (args.wakeMinutes !== undefined && !wakeMinutes) throw new McpArgError(`wakeMinutes must be one of: ${SCRIBE_WAKE_MINUTES.join(', ')}`);
  const stallMinutes = minutesArg(args, 'stallMinutes', 0, MAX_STALL_MINUTES);
  return {
    ...(title && { title }), ...(brief && { brief }), ...(wakeMinutes && { wakeMinutes }),
    ...(stallMinutes !== undefined && { stallMinutes }),
    ...(agents && { agentIds: agentIds(agents) }),
    ...(projects && { projectIds: await projectIds(projects) }),
    ...(remote && { remoteAgents: remoteAgents(remote) }),
  };
}

// ── The tools ───────────────────────────────────────────────────────────────

const WATCH_FIELDS = {
  title: stringField('A short name for the Scribe.'),
  brief: stringField('What to look for, and what is worth telling you at once.'),
  agents: stringListField('Agents on this computer to watch, by id or unique name.'),
  projects: stringListField('Projects to watch, by id, name or path: every agent in them, new ones too.'),
  remoteAgents: stringListField('Agents on paired computers to watch, as agentId@machine. This connects the Scribe to them for reading; the other computer checks each read.'),
  wakeMinutes: { type: 'number', enum: SCRIBE_WAKE_MINUTES, description: `Minutes between its checks. Default ${DEFAULT_SCRIBE_WAKE_MINUTES}.` },
  stallMinutes: numberField('Tell you when a watched agent makes no progress for this many minutes, even if the Scribe itself hangs. On a paired computer: when it waits that long for an answer or a permission. 0 or left out: no alerts.', { minimum: 0, maximum: MAX_STALL_MINUTES }),
};
const SCRIBE_ID = stringField('The Scribe’s id, from start_scribe or list_scribes.');

const OBSERVE: ToolGrantDeclaration = { actions: ['agent.observe'], target: 'app' };
/** What the caller needs on everything it names: to read it itself, and for another computer's agent also to connect to it. */
const WATCHED: readonly ToolGrantDeclaration[] = [
  OBSERVE,
  { actions: ['agent.read'], target: 'agent_arg', allowRemote: true, strictTargets: true, ifArgs: ['agents', 'remoteAgents'], from: { args: ['agents', 'remoteAgents'], names: 'registered' } },
  { actions: ['project.read'], target: 'project_arg', ifArgs: ['projects'], from: { args: ['projects'] } },
  { actions: ['connection.manage'], target: 'agent_arg', allowRemote: true, ifArgs: ['remoteAgents'], from: { args: ['remoteAgents'], names: 'registered' } },
];

export function registerScribeTools(): void {
  registerGlobalTool('start_scribe', {
    description:
      'Start a Scribe: a helper of yours that watches agents for a set time, takes notes and tells you what matters. It can only read. ' +
      'It counts toward your helper limit and starts like start_helper does. Not for work that changes anything: use start_helper.',
    inputSchema: objectSchema({
      ...WATCH_FIELDS,
      durationMinutes: numberField(`How long it runs. Default ${DEFAULT_SCRIBE_DURATION_MINUTES}, at most ${MAX_SCRIBE_DURATION_MINUTES} (7 days).`, { minimum: 5, maximum: MAX_SCRIBE_DURATION_MINUTES }),
      provider: stringField('The CLI it runs on, or "auto". Left out: chosen as for an easy task.'),
    }, ['title', 'brief']),
  }, answered('start_scribe', async (callerId, args) => {
    const watch = await readWatch(args);
    const { title, brief, agentIds: agents = [], projectIds: projects = [], remoteAgents: remote = [], wakeMinutes = DEFAULT_SCRIBE_WAKE_MINUTES, stallMinutes } = watch;
    if (!title || !brief) throw new McpArgError('title and brief are required');
    if (!agents.length && !projects.length && !remote.length) throw new McpArgError('Name at least one of agents, projects or remoteAgents to watch');
    return startScribe(callerId, {
      title, brief, agentIds: agents, projectIds: projects, remoteAgents: remote, wakeMinutes, ...(stallMinutes && { stallMinutes }),
      durationMinutes: minutesArg(args, 'durationMinutes', 5, MAX_SCRIBE_DURATION_MINUTES) ?? DEFAULT_SCRIBE_DURATION_MINUTES,
    }, optionalString(args, 'provider'));
  }), { group: 'dispatcher', grant: [...WATCHED, { actions: ['agent.create'], target: 'my_helpers', askHandledByTool: true }] });

  registerGlobalTool('update_scribe', {
    description: 'Change a running Scribe of yours. Give only what changes; a list replaces the one it had.',
    inputSchema: objectSchema({ scribeId: SCRIBE_ID, ...WATCH_FIELDS }, ['scribeId']),
  }, answered('update_scribe', async (callerId, args) => jsonResult(await updateScribe(callerId, requireString(args, 'scribeId'), await readWatch(args)))),
  { group: 'dispatcher', grant: WATCHED });

  registerGlobalTool('extend_scribe', {
    description: 'Give a running Scribe of yours more time, up to 7 days from now.',
    inputSchema: objectSchema({ scribeId: SCRIBE_ID, addMinutes: numberField('Minutes to add.', { minimum: 1, maximum: MAX_SCRIBE_DURATION_MINUTES }) }, ['scribeId', 'addMinutes']),
  }, answered('extend_scribe', async (callerId, args) => {
    const addMinutes = minutesArg(args, 'addMinutes', 1, MAX_SCRIBE_DURATION_MINUTES);
    if (!addMinutes) throw new McpArgError('addMinutes is required');
    return jsonResult(await extendScribe(callerId, requireString(args, 'scribeId'), addMinutes));
  }), { group: 'dispatcher', grant: OBSERVE });

  registerGlobalTool('stop_scribe', {
    description: 'Stop a Scribe of yours now. Its alerts and connections go with it; its notes stay.',
    inputSchema: objectSchema({ scribeId: SCRIBE_ID }, ['scribeId']),
  }, answered('stop_scribe', async (callerId, args) => {
    const { removed } = await stopScribe(requireString(args, 'scribeId'), callerId);
    return jsonResult({ state: 'stopped', ...(!removed && { note: 'Its agent could not be removed yet. Clubhouse tries again every minute.' }) });
  }), { group: 'dispatcher', grant: OBSERVE });

  registerGlobalTool('list_scribes', {
    description: 'List your running Scribes: what each watches, when it ends, and the file its notes are in.',
    inputSchema: objectSchema({}),
  }, answered('list_scribes', async () => jsonResult({ scribes: await listScribes() })), { group: 'dispatcher', grant: OBSERVE });

  registerGlobalTool('add_scribe_note', {
    description: `Add a note to your own notes file. Clubhouse adds the time and removes secrets. At most ${MAX_NOTE_CHARS} characters.`,
    inputSchema: objectSchema({ text: stringField('The note, as Markdown.') }, ['text']),
  }, answered('add_scribe_note', async (callerId, args) => {
    // From its saved row, not the call: a Scribe that has ended writes nothing more.
    const row = (await storedScribes()).find(({ id }) => id === callerId);
    if (!row || !isLiveScribe(row)) throw new ScribeError('Only a running Scribe can add notes.');
    await addScribeNote(callerId, row.scribeRun.title, requireString(args, 'text'));
    // Settings offers the file once there is one.
    broadcastToAllWindows(IPC.SCRIBE.CHANGED);
    return jsonResult({ saved: true });
  }), { group: 'scribe', grant: OBSERVE });
}
