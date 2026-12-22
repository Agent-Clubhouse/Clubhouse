import { canonical } from '../../shared/canonical';
import { evaluateGrant, widerOrSame, type Grant, type GrantCaller } from '../../shared/agent-grants';
import type { HandoffAgent } from '../../shared/handoffs';
import type { McpToolResult } from './clubhouse-mcp/types';
import type { HandoffByHandApproval, HandoffByHandNeed } from './handoff-by-hand';
import { createManagedAgent, prepareManagedAgentCreation } from './managed-agents/agents';
import { managedAgents } from './managed-agents';
import { withDispatcherCatalogWrites } from './asset-catalog/store';
import { createDispatcherManagedAgent } from './clubhouse-mcp/dispatcher-bootstrap';
import { localHandoffAgent } from './handoff-host';
import * as fs from 'node:fs';
import { captureReadOnlyProjectWitness } from './read-only-agent-target-witness';
import { withHandoffControlAuthority } from './handoff-control-authority';
import { sameExactFileIdentity } from '../util/exact-file-identity';
import { compactResult } from './clubhouse-mcp/tool-result';

const refused = (): McpToolResult => compactResult({ code: 'helper_creation_refused' }, true);
interface Context {
  agentId: string; projectPath: string; caller: GrantCaller; grants: Grant[];
  intent: Record<string, unknown>; owner: string; current(): void; approve: HandoffByHandApproval;
}

/** Only a receiving handoff can enter this builder. There is no phone tool or
 * general managed-agent endpoint. Exact review covers effective template data.
 */
export async function createReceivingHelperByHand(context: Context, project: { id: string; path: string; name: string }, name: string): Promise<McpToolResult | HandoffAgent> {
  const { agentId, caller, grants, approve } = context;
  const projectWitness = captureReadOnlyProjectWitness(project);
  const root = fs.realpathSync(project.path), anchor = fs.statSync(root, { bigint: true });
  const current = () => {
    context.current();
    const stat = fs.statSync(root, { bigint: true });
    if (!projectWitness.current() || !stat.isDirectory() || !sameExactFileIdentity(stat, anchor)
      || fs.realpathSync(project.path) !== root) throw new Error('Receiving project changed.');
  };
  current();
  const templateId = await managedAgents().defaultHelperTemplateId();
  const input = { name, color: 'indigo', templateId, deferDispatcherConnection: true as const,
    settings: { orchestration: { connectToDispatcher: false } } };
  const checkAccess = (level: Parameters<NonNullable<Parameters<typeof prepareManagedAgentCreation>[2]>>[0]) => {
    if (evaluateGrant({ caller, action: 'agent.grant', target: { kind: 'project', projectPath: project.path }, change: { access: level } }, grants).outcome === 'refuse') throw new Error('Helper Access exceeds actor authority.');
  };
  const prepare = async () => {
    const prepared = await prepareManagedAgentCreation(project.path, input, checkAccess);
    if (prepared.settings.grants) {
      const rank = { off: 0, ask: 1, allow: 2 };
      prepared.settings.grants = prepared.settings.grants.map(g => {
        if (g.mode === null || g.mode === 'off') return g;
        const target = project.path !== context.projectPath && g.target.kind === 'project' && g.target.project === 'own'
          ? { kind: 'project' as const, project: 'any' as const } : g.target;
        const mode = grants.filter(h => h.action === g.action && widerOrSame(h.target, target))
          .reduce<'off' | 'ask' | 'allow'>((best, h) => rank[h.mode] > rank[best] ? h.mode : best, 'off');
        return rank[mode] >= rank[g.mode] ? g : { ...g, mode };
      });
    }
    current();
    return prepared;
  };
  const prepared = await prepare();
  const creationArgs = { handoff: context.intent, project: project.path, name, templateId, prepared, connectToDispatcher: true };
  const needs: HandoffByHandNeed[] = [
    { action: 'agent.create', target: { kind: 'project', projectPath: project.path } },
    { action: 'agent.grant', target: { kind: 'project', projectPath: project.path } },
    { action: 'connection.bootstrap', target: { kind: 'agent', relations: ['created_by_me'] } },
  ];
  const authorize = () => approve('handoff.by_hand.create_receiving_helper', creationArgs, needs,
    'Create this managed receiving helper asleep, with the shown effective setup and settings. Connect only this new helper to the Dispatcher in both directions: read, message and wake on; clear and compact off. No agent starts before handoff apply.');
  if (!await authorize()) return refused();
  const assertCurrent = async () => {
    current();
    if (!await authorize()) throw new Error('Helper grants changed.');
    if (canonical(await prepare()) !== canonical(prepared) || await managedAgents().defaultHelperTemplateId() !== templateId) throw new Error('Helper setup changed.');
    current();
  };
  await assertCurrent();
  const made = await createDispatcherManagedAgent(agentId, { ...creationArgs, handoffOwner: context.owner }, project, [],
    () => withHandoffControlAuthority(current, () => withDispatcherCatalogWrites(agentId, () => createManagedAgent(project.path, input, checkAccess, prepared))), {}, {
      assertCurrent, assertConsent: current, assertFilesystem: current, preserveOnFailure: true,
      withCommitScope: (_created, work) => work(), handoffByHand: { approved: authorize },
    });
  current();
  if (made.isError) return made;
  for (const block of made.content) {
    if (block.type !== 'text') continue;
    const value = JSON.parse(block.text);
    if (typeof value.id === 'string' && value.status === 'sleeping') return localHandoffAgent(value.id);
  }
  return refused();
}
