/** Save a Context choice through the ordinary durable writer; never start or wake a target. */
import { callGrantIsApproved, grantApprovalContext, registerGlobalTool } from '../tool-registry';
import { resolvedAgentGrantTarget, type ArgTargets } from '../arg-targets';
import { checkToolGrant } from '../grant-check';
import type { ToolGrantDeclaration } from '../tool-grants';
import { bindingManager } from '../binding-manager';
import { mcpCallAccess } from '../mcp-call-gate';
import { callApprovalVersion } from '../../grant-requests';
import { resolveAgentConfigTarget } from '../../agent-config-reader';
import { agentRegistry } from '../../agent-registry';
import { projectRegistryMutationState } from '../../project-store';
import { peekCachedDurableConfigs, updateDurableConfig } from '../../agent-config';
import { isAgentRunning } from '../../agent-system';
import { isDisposedAgent } from '../../../../shared/agent-helpers';
import { hasAsciiControl } from '../../../../shared/ascii-control';
import type { DurableAgentConfig } from '../../../../shared/types';
import { REMOTE_MANAGEMENT_PROPERTIES } from '../../dispatcher-federation-policy';

const TOOL = 'set_agent_context_window';
const GRANT: ToolGrantDeclaration = { actions: ['agent.configure'], target: 'agent_arg', strictTargets: true,
  from: { args: ['agent'], project: 'project', names: 'registered' } };
const refused = () => new Error('Context save authority or target changed. Read settings and request the change again.');

const INPUT_SCHEMA = { type: 'object' as const, additionalProperties: false, properties: {
      agent: { type: 'string', maxLength: 400, description: 'Registered agent id or unique name.' },
      project: { type: 'string', maxLength: 400, description: 'Optional registered project to disambiguate the target.' },
      context_window: { anyOf: [{ type: 'string', minLength: 1, maxLength: 512 }, { type: 'null' }], description: 'Exact offered Context choice id, or null to clear the saved override.' },
      ...REMOTE_MANAGEMENT_PROPERTIES,
    // The registry's flat required check treats null as absent; JSON Schema presence
    // stays explicit in allOf, and the handler independently rejects undefined.
    }, required: ['agent'], allOf: [{ required: ['context_window'] }] };

export function registerAgentContextTools(): void {
  registerGlobalTool('set_agent_context_window', {
    description: 'Save an existing agent’s Context choice for its next start or restart, without waking or restarting it. Use an exact choice id from list_models for its saved CLI/model, or null for CLI default. Ordinary running agents must sleep first, as in Settings; managed agents can save for their next start. A saved choice is not provider activation proof. Existing agent.configure permissions and Ask first apply.',
    inputSchema: INPUT_SCHEMA,
  }, async (callerId, args) => {
    try {
      const choice = args.context_window;
      if (Object.keys(args).some(k => !['agent', 'project', 'context_window'].includes(k))
        || typeof args.agent !== 'string' || !args.agent || args.agent.length > 400
        || args.project !== undefined && (typeof args.project !== 'string' || !args.project || args.project.length > 400)
        || choice !== null && (typeof choice !== 'string' || !choice || choice.length > 512 || hasAsciiControl(choice))) throw refused();
      const originalCaller = agentRegistry.get(callerId), nonce = originalCaller?.nonce;
      const approvalVersion = callApprovalVersion(callerId), bindings = bindingManager.getVersion();
      const registry = projectRegistryMutationState();
      if (registry.pending) throw refused();
      const original = await resolveAgentConfigTarget(args.agent, args.project as string | undefined, { strict: true });
      const scope = (a: DurableAgentConfig) => JSON.stringify([a.id, a.createdAt, a.worktreePath, a.orchestrator, a.model, !!a.managed, a.orchestration, a.creation?.state, a.parentAgentId]);
      const identity = scope(original.agent);
      let targets: ArgTargets = new Map([[GRANT, [await resolvedAgentGrantTarget(callerId, original.agent, original.project.path)]]]);
      const context = grantApprovalContext(callerId, TOOL, args, GRANT, targets);
      const check = (agent: DurableAgentConfig) => {
        const current = projectRegistryMutationState();
        if (current.pending || current.generation !== registry.generation || bindingManager.getVersion() !== bindings
          || agentRegistry.get(callerId) !== originalCaller || agentRegistry.get(callerId)?.nonce !== nonce
          || mcpCallAccess(callerId, originalCaller?.projectPath) === 'closed' || callApprovalVersion(callerId) !== approvalVersion
          || scope(agent) !== identity || isDisposedAgent(agent) || agent.creation?.state === 'creating'
          || !agent.managed && isAgentRunning(agent.id)
          || grantApprovalContext(callerId, TOOL, args, GRANT, targets) !== context
          || !callGrantIsApproved(callerId, TOOL, args, checkToolGrant(callerId, GRANT, args, undefined, targets), context)) throw refused();
      };
      const prepare = async () => {
        const target = await resolveAgentConfigTarget(original.agent.id, original.project.path, { strict: true });
        if (target.project.id !== original.project.id || target.project.path !== original.project.path) throw refused();
        targets = new Map([[GRANT, [await resolvedAgentGrantTarget(callerId, target.agent, target.project.path)]]]);
        check(target.agent);
      };
      const checkPersistedTarget = (primaryVerified = false) => {
        const cached = peekCachedDurableConfigs(original.project.path);
        // A verified primary can confirm a completed save after clean-cache eviction.
        // Native commit checks still require the loaded target.
        if (primaryVerified && cached.state === 'unloaded') return;
        const current = cached.state === 'loaded' ? cached.agents.find(a => a.id === original.agent.id) : undefined;
        if (!current) throw refused();
        check(current);
      };
      await prepare();
      await updateDurableConfig(original.project.path, original.agent.id, { contextWindow: choice as string | null }, undefined,
        { prepare, check, persistence: { prepare, check: checkPersistedTarget } });
      // Verify the strict primary, never a matching unflushed cache value. A later
      // accepted choice or retired caller must not turn into a stale success.
      const persisted = await resolveAgentConfigTarget(original.agent.id, original.project.path, { strict: true });
      check(persisted.agent); checkPersistedTarget(true);
      if ((persisted.agent.contextWindow ?? null) !== choice) throw refused();
      return { content: [{ type: 'text', text: JSON.stringify({ status: 'saved', agentId: original.agent.id, savedDesired: choice, applies: ['launch', 'resume'], activation: 'not_confirmed' }) }] };
    } catch {
      // telemetry-exempt: the closed refusal never copies provider, configuration or filesystem errors.
      return { content: [{ type: 'text', text: 'Context save not confirmed. Check the target, its offered Context choices and permissions, then read saved settings before retrying.' }], isError: true };
    }
  }, { group: 'agentConfiguration', grant: GRANT });
}
