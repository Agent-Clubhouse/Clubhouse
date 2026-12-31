/**
 * Appearance tools (#2597): update_project and update_agent, for every agent.
 * The rules live in appearance-service, shared with the CLI (#2598); these
 * only say who is asking and turn arguments and refusals into tool results.
 */

import { grantApprovalContext, registerGlobalTool } from '../tool-registry';
import { REMOTE_MANAGEMENT_PROPERTIES } from '../../dispatcher-federation-policy';
import type { McpToolResult } from '../types';
import { isDispatcherAgent } from '../dispatcher-gate';
import { agentRegistry, getAgentCwd } from '../../agent-registry';
import { AppearanceError, renameAgent, resolveAgent, updateAgentAppearance, updateProjectAppearance, type AppearanceActor } from '../../appearance-service';
import { McpArgError, optionalBoolean, optionalString } from './validation';
import { AGENT_COLORS } from '../../../../shared/name-generator';
import { guardedAnswer } from '../guarded-answer';
import { errorResult, jsonResult } from '../tool-result';
import { objectSchema } from '../input-schema';
import { type ToolGrantDeclaration } from '../tool-grants';
import { resolveArgTargets, resolvedAgentGrantTarget } from '../arg-targets';
import { checkToolGrant } from '../grant-check';
import { IsolationReviewRefused, reviewIsolationChange } from '../isolation-review';
import { effectiveIsolateMcps } from '../../../../shared/managed-agents-types';
import { isDisposedAgent } from '../../../../shared/agent-helpers';
import { updateDurableConfig } from '../../agent-config';

function actorFor(agentId: string): AppearanceActor {
  const cwd = getAgentCwd(agentId) ?? agentRegistry.get(agentId)?.projectPath;
  if (isDispatcherAgent(agentId)) return { scope: 'all', agentId, cwd };
  const projectPath = agentRegistry.get(agentId)?.projectPath;
  if (!projectPath) throw new AppearanceError('not_found', 'Clubhouse doesn\'t know this agent.');
  return { scope: 'own', agentId, projectPath, cwd };
}

/** Refuse a setting these tools don't change, rather than ignore it and report success. */
function assertOnly(args: Record<string, unknown>, allowed: readonly string[]): void {
  const unknown = Object.keys(args).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) throw new McpArgError(`This tool can't change ${unknown.join(', ')}. It takes only: ${allowed.join(', ')}.`);
}

function guarded(tool: string, agentId: string, run: () => Promise<unknown>): Promise<McpToolResult> {
  return guardedAnswer(tool, agentId, async () => jsonResult(await run()), { refusals: [AppearanceError, McpArgError] });
}

const COLOR_IDS = AGENT_COLORS.map((c) => c.id);
const IMAGE_DESCRIPTION =
  'Path of an image file: PNG, JPEG, GIF, WebP or SVG, up to 20 MB. Large images are resized. Relative paths start from your working directory. ' +
  'Replaces the emoji. Empty removes the image.';
const EMOJI_DESCRIPTION = 'A single emoji. Replaces the image. Empty removes the emoji.';

const PROJECT_FIELDS = ['project', 'display_name', 'color', 'emoji', 'image_path'] as const;
const DISPLAY_FIELDS = ['name', 'color', 'emoji', 'image_path'] as const;
const AGENT_FIELDS = ['agent_id', 'isolateMcps', ...DISPLAY_FIELDS] as const;
const AGENT_TARGET = { target: 'agent_arg', from: { args: ['agent_id'], missing: 'caller' } } as const;
const DISPLAY_GRANT: ToolGrantDeclaration = { ...AGENT_TARGET, actions: ['agent.display'] };
const CONFIGURE_GRANT: ToolGrantDeclaration = { ...AGENT_TARGET, actions: ['agent.configure'], ifArgs: ['isolateMcps'] };
const UPDATE_GRANTS = [DISPLAY_GRANT, CONFIGURE_GRANT] as const;

async function updateMcpIsolation(agentId: string, args: Record<string, unknown>, value: boolean) {
  const target = await resolveAgent(actorFor(agentId), optionalString(args, 'agent_id'));
  const { config, projectPath } = structuredClone(target);
  if (!config.managed || config.creation?.state === 'creating') throw new McpArgError('Isolate MCPs requires a saved managed agent.');
  const before = effectiveIsolateMcps(config);
  const { isolateMcps: _setting, ...rest } = args;
  const reviewed = { ...rest, agent_id: config.id, agent: config.name, settings: { isolateMcps: value } };
  const targetsFor = async () => {
    const resolved = await resolvedAgentGrantTarget(agentId, config, projectPath);
    return new Map(UPDATE_GRANTS.filter(grant => !grant.ifArgs || grant.ifArgs.some(key => args[key] !== undefined))
      .map(grant => [grant, [resolved]]));
  };
  const contextFor = (targets: Awaited<ReturnType<typeof targetsFor>>) => grantApprovalContext(agentId, 'update_agent',
    { ...reviewed, projectPath, createdAt: config.createdAt, before }, UPDATE_GRANTS, targets);
  const targets = await targetsFor();
  const approval = await reviewIsolationChange(agentId, 'update_agent', reviewed, contextFor(targets),
    checkToolGrant(agentId, UPDATE_GRANTS, args, undefined, targets),
    before && !value ? { action: 'agent.configure', where: config.name } : undefined);
  if ('asked' in approval) return approval;
  let currentTargets = targets;
  await updateDurableConfig(projectPath, config.id, { isolateMcps: value }, undefined, {
    prepare: async () => {
      const current = await resolveAgent(actorFor(agentId), config.id);
      if (current.projectPath !== projectPath || current.config.createdAt !== config.createdAt) throw new McpArgError('The agent changed during review. Read its settings and try again.');
      currentTargets = await targetsFor();
    },
    check: (current) => {
      if ((actorFor(agentId).scope === 'own' && current.id !== agentId) || !current.managed || isDisposedAgent(current)
        || current.createdAt !== config.createdAt || current.name !== config.name || effectiveIsolateMcps(current) !== before
        || JSON.stringify(current.orchestration) !== JSON.stringify(config.orchestration)) throw new McpArgError('The agent changed during review. Read its settings and try again.');
      approval.assertAllowed(checkToolGrant(agentId, UPDATE_GRANTS, args, undefined, currentTargets), contextFor(currentTargets));
    },
  });
  return { id: config.id, isolateMcps: value };
}

export function registerAppearanceTools(): void {
  registerGlobalTool(
    'update_project',
    {
      description:
        'Change how a Clubhouse project looks: display name, color, emoji or image. Set only what should change. ' +
        'It updates in the app at once. You can change your own project; the Dispatcher can change any project.',
      inputSchema: objectSchema({
        project: { type: 'string', description: 'Project name, path or id. Defaults to your own project.' },
        display_name: { type: 'string', description: 'The name to show. Empty goes back to the folder name.' },
        color: { type: 'string', enum: [...COLOR_IDS, 'none'], description: 'The project color. Use none to remove it.' },
        emoji: { type: 'string', description: EMOJI_DESCRIPTION },
        image_path: { type: 'string', description: IMAGE_DESCRIPTION },
        ...REMOTE_MANAGEMENT_PROPERTIES,
      }),
    },
    (agentId, args) => guarded('update_project', agentId, async () => {
      assertOnly(args, PROJECT_FIELDS);
      const project = await updateProjectAppearance(actorFor(agentId), optionalString(args, 'project'), {
        displayName: optionalString(args, 'display_name'),
        color: args.color === 'none' ? '' : optionalString(args, 'color'),
        emoji: optionalString(args, 'emoji'),
        imagePath: optionalString(args, 'image_path'),
      });
      return { project };
    }),
    { grant: { actions: ['project.display'], target: 'project_arg', from: { args: ['project'], missing: 'caller' } } },
  );

  registerGlobalTool(
    'update_agent',
    {
      description:
        'Change an agent\'s color, emoji or image, at any time. Set only what should change. It updates in the app at once. ' +
        'You can change yourself; the Dispatcher can change itself and any other agent. Only the Dispatcher can rename, and only another agent. ' +
        'Managed agents can also change Isolate MCPs for the next launch. Turning it off needs human approval.',
      inputSchema: objectSchema({
        agent_id: { type: 'string', description: 'The agent\'s id. Defaults to you.' },
        name: { type: 'string', description: 'A new name for another agent. Dispatcher only. Its worktree and branch keep their names.' },
        color: { type: 'string', enum: [...COLOR_IDS], description: 'The agent color.' },
        emoji: { type: 'string', description: EMOJI_DESCRIPTION },
        image_path: { type: 'string', description: IMAGE_DESCRIPTION },
        isolateMcps: { type: 'boolean', description: 'Managed agents only. Off allows personal connectors and ambient MCP servers on future launches.' },
        ...REMOTE_MANAGEMENT_PROPERTIES,
      }),
    },
    (agentId, args) => guardedAnswer('update_agent', agentId, async () => {
      assertOnly(args, AGENT_FIELDS);
      const actor = actorFor(agentId);
      const target = optionalString(args, 'agent_id');
      const name = optionalString(args, 'name');
      const isolateMcps = optionalBoolean(args, 'isolateMcps');
      const updates = {
        color: optionalString(args, 'color'),
        emoji: optionalString(args, 'emoji'),
        imagePath: optionalString(args, 'image_path'),
      };
      const looks = Object.values(updates).some((value) => value !== undefined);
      const isolation = isolateMcps !== undefined ? await updateMcpIsolation(agentId, args, isolateMcps) : undefined;
      if (isolation && 'asked' in isolation) return errorResult(isolation.asked);
      if (isolation && !looks && name === undefined) return jsonResult({ agent: isolation });
      if (!isolation) {
        const targets = await resolveArgTargets(agentId, DISPLAY_GRANT, args);
        const check = checkToolGrant(agentId, DISPLAY_GRANT, args, undefined, targets);
        const context = grantApprovalContext(agentId, 'update_agent', args, DISPLAY_GRANT, targets);
        const approval = await reviewIsolationChange(agentId, 'update_agent', args, context, check);
        if ('asked' in approval) return errorResult(approval.asked);
        approval.assertAllowed(checkToolGrant(agentId, DISPLAY_GRANT, args, undefined, targets),
          grantApprovalContext(agentId, 'update_agent', args, DISPLAY_GRANT, targets));
      }
      const renamed = name !== undefined ? await renameAgent(actor, target, name) : undefined;
      const agent = renamed && !looks ? renamed : await updateAgentAppearance(actor, target, updates);
      return jsonResult({ agent: isolation ? { ...agent, isolateMcps } : agent });
    }, { refusals: [AppearanceError, McpArgError, IsolationReviewRefused] }),
    { grant: UPDATE_GRANTS.map(grant => ({ ...grant, askHandledByTool: true })) },
  );
}
