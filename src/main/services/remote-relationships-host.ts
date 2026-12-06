/** Host-local adapters for the person's existing connection writers. No agent impersonation. */
import { app } from 'electron';
import * as path from 'node:path';
import { lstatSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { canonical } from '../../shared/canonical';
import { isDisposedAgent } from '../../shared/agent-helpers';
import { CONNECTION_SWITCHES, WAKE_TOOL, localToolsFromAllow, normalizeConnectionDirection, type AgentAddress, type ConnectionDirection } from '../../shared/connection-grants';
import type { DurableAgentConfig } from '../../shared/types';
import type { RelationshipAction, RelationshipDirection, RelationshipSelection, RelationshipView } from '../../shared/remote-relationships';
import { RELATIONSHIP_LIMITS as LIMIT } from '../../shared/remote-relationships';
import * as projects from './project-store';
import * as agents from './agent-config';
import { bindingManager } from './clubhouse-mcp/binding-manager';
import { getConnectionGuidanceSourceVersion } from './persisted-bindings';
import { listConnectionSources } from './connection-sources';
import { addCardConnection, removeCardConnection } from './connection-card';
import { readLocalDirectionTools, removeUserLink } from './connection-grants';
import { getConnectionDirection, setConnectionTools, type ConnectionCommitPrecondition } from './connection-grants-store';
import { assertEditableConnection } from './dispatcher-federation-policy';
import { RelationshipError, type RelationshipDependencies } from './remote-relationships';
import type { SettingsCommitPrecondition } from './settings-store';

interface Endpoint { projectId: string; projectName: string; projectPath: string; config: DurableAgentConfig }
interface Original {
  selection: RelationshipSelection;
  projectGeneration: number; configGeneration: number; bindingVersion: number;
  files: Map<string, string>;
  directions: Map<string, ConnectionDirection | undefined>;
  switches: Map<string, { disabledTools: string[]; enabledTools: string[] }>;
  sources: Map<string, string>;
  view: Omit<RelationshipView, 'epoch' | 'readToken'>;
}
const key = (from: string, to: string) => JSON.stringify([from, to]);
const digest = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex');
function stamp(file: string): string {
  try {
    const link = lstatSync(file), s = statSync(file);
    return `${link.dev}:${link.ino}:${link.ctimeMs}:${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
  }
  catch (error) {
    // telemetry-exempt: absence is a version; all other failures refuse the operation.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent';
    throw new RelationshipError('relationship_metadata_unreadable');
  }
}

export class HostRelationshipDependencies implements RelationshipDependencies {
  private readonly originals = new Map<string, Original>();
  async read(selection: RelationshipSelection): Promise<Omit<RelationshipView, 'epoch' | 'readToken'>> {
    const registry = projects.projectRegistryMutationState();
    const configGeneration = agents.agentConfigGeneration(), bindingVersion = bindingManager.getVersion();
    if (registry.pending) throw new RelationshipError('relationship_registry_changing');
    const userData = app.getPath('userData');
    const files = new Map(['connection-grants.json', 'connection-card.json', 'orchestrator-connections.json', 'dispatcher-connections.json']
      .map(name => { const file = path.join(userData, name); return [file, stamp(file)]; }));
    const listed = await projects.peekProjectsChecked({ strict: true });
    if (!listed.readable || listed.projects.length > 200) throw new RelationshipError('relationship_registry_unavailable');
    const catalog: Endpoint[] = [];
    for (const project of listed.projects) {
      const file = path.join(project.path, '.clubhouse', 'agents.json');
      files.set(file, stamp(file));
      const configs = await agents.peekDurableConfigsChecked(project.path, { strict: true });
      if (!configs.readable) throw new RelationshipError('relationship_agents_unavailable');
      for (const config of configs.agents) if (!isDisposedAgent(config) && config.creation?.state !== 'creating') catalog.push({ projectId: project.id, projectName: project.name, projectPath: project.path, config });
      if (catalog.length > 5000) throw new RelationshipError('relationship_catalog_too_large');
    }
    const counts = new Map<string, number>();
    for (const a of catalog) counts.set(a.config.id, (counts.get(a.config.id) ?? 0) + 1);
    const duplicates = new Set([...counts].filter(([, count]) => count !== 1).map(([id]) => id));
    const selected = catalog.find(a => a.projectId === selection.projectId && a.config.id === selection.agentId);
    if (!selected || duplicates.has(selection.agentId)) throw new RelationshipError('relationship_agent_unavailable');
    const endpoints = new Map(catalog.filter(a => !duplicates.has(a.config.id)).map(a => [a.config.id, a]));
    const sources = await listConnectionSources(selection.agentId);
    const directions = new Map<string, ConnectionDirection | undefined>();
    const switches = new Map<string, { disabledTools: string[]; enabledTools: string[] }>();
    const sourceVersions = new Map<string, string>();
    const rows: RelationshipDirection[] = [];
    for (const pair of sources.pairs) {
      if (pair.agentId.includes('@') || pair.targetId.includes('@')) continue;
      const from = endpoints.get(pair.agentId), to = endpoints.get(pair.targetId);
      const stored = getConnectionDirection({ agentId: pair.agentId }, { agentId: pair.targetId });
      const id = key(pair.agentId, pair.targetId);
      directions.set(id, structuredClone(stored));
      const live = bindingManager.getBindingsForAgent(pair.agentId).find(binding => binding.targetKind === 'agent' && binding.targetId === pair.targetId);
      switches.set(id, { disabledTools: [...(stored?.disabledTools ?? live?.disabledTools ?? [])], enabledTools: [...(stored ? stored.enabledTools ?? [] : live?.enabledTools ?? [])] });
      sourceVersions.set(id, getConnectionGuidanceSourceVersion(pair.agentId, pair.targetId));
      const inheritedWake = pair.sources.some(s => s.kind === 'helper' || s.kind === 'dispatcher_auto' || s.kind === 'dispatcher_federation');
      const personal = !!from && !!to && !pair.sources.some(s => s.kind === 'dispatcher_federation');
      const editable = personal && pair.bound && !pair.inspection;
      rows.push({ fromId: pair.agentId, toId: pair.targetId, fromName: from?.config.name ?? pair.agentId, toName: to?.config.name ?? pair.targetId,
        sources: [...new Set(pair.sources.map(s => s.kind))], bound: pair.bound,
        allow: editable ? readLocalDirectionTools(pair.agentId, pair.targetId).allowed : [], editableTools: editable, editableWake: editable && !inheritedWake,
        removable: personal ? [ ...(stored?.cardLink && pair.sources.some(s => s.kind === 'card_link') ? ['card_link' as const] : []),
          ...(stored?.link && pair.sources.some(s => s.kind === 'user_link') ? ['user_link' as const] : []) ] : [],
        ...(!editable && { note: 'This relationship is managed by its own source. Its inventory remains available above.' }) });
    }
    const connected = new Set(rows.flatMap(row => [row.fromId, row.toId]));
    const candidates = catalog.filter(a => a.config.id !== selection.agentId && !duplicates.has(a.config.id) && !connected.has(a.config.id))
      .map(a => ({ id: a.config.id, projectId: a.projectId, projectName: a.projectName, name: a.config.name }));
    // A saved tool-only entry may exist without a currently connected source.
    // Pin it too: connecting must compare that exact entry under the store lock.
    for (const candidate of candidates.slice(0, LIMIT.candidates)) for (const [from, to] of [[selection.agentId, candidate.id], [candidate.id, selection.agentId]]) {
      const id = key(from, to);
      if (!directions.has(id)) directions.set(id, structuredClone(getConnectionDirection({ agentId: from }, { agentId: to })));
    }
    const view: Omit<RelationshipView, 'epoch' | 'readToken'> = { version: 1, selection: { ...selection }, revision: '', agentName: selected.config.name,
      directions: rows.slice(0, LIMIT.rows), candidates: candidates.slice(0, LIMIT.candidates), complete: rows.length <= LIMIT.rows && candidates.length <= LIMIT.candidates,
      unreadable: [...sources.unreadable] };
    view.revision = digest({ view, registry: registry.generation, configGeneration, bindingVersion,
      files: [...files], stored: [...directions], switches: [...switches], sourceVersions: [...sourceVersions] });
    const original: Original = { selection: { ...selection }, projectGeneration: registry.generation, configGeneration, bindingVersion,
      files, directions, switches, sources: sourceVersions, view };
    this.check(original, false);
    if (this.originals.size >= 64) this.originals.delete(this.originals.keys().next().value!);
    this.originals.set(view.revision, original);
    return structuredClone(view);
  }
  private original(view: RelationshipView): Original {
    const original = this.originals.get(view.revision);
    if (!original || canonical(original.selection) !== canonical(view.selection)) throw new RelationshipError('relationship_read_expired');
    return original;
  }
  private check(original: Original, committed: boolean) {
    const registry = projects.projectRegistryMutationState();
    if (registry.pending || registry.generation !== original.projectGeneration || agents.agentConfigGeneration() !== original.configGeneration) throw new RelationshipError('relationship_target_changed');
    if (!committed && bindingManager.getVersion() !== original.bindingVersion) throw new RelationshipError('relationship_revision_changed');
    for (const [file, version] of original.files) {
      if (committed && path.basename(file) === 'connection-grants.json') continue;
      if (stamp(file) !== version) throw new RelationshipError('relationship_revision_changed');
    }
    if (!committed) for (const [id, version] of original.sources) {
      const [from, to] = JSON.parse(id) as [string, string];
      if (getConnectionGuidanceSourceVersion(from, to) !== version) throw new RelationshipError('relationship_revision_changed');
    }
  }
  async prepare(view: RelationshipView): Promise<void> { this.check(this.original(view), false); }
  async commit(selection: RelationshipSelection, action: RelationshipAction, view: RelationshipView, fence: SettingsCommitPrecondition): Promise<{ changed: boolean }> {
    const original = this.original(view);
    if (canonical(selection) !== canonical(original.selection)) throw new RelationshipError('relationship_target_changed');
    const expected = new Map(original.directions);
    let committed = false;
    const guarded: ConnectionCommitPrecondition = {
      prepare: async () => { this.check(original, committed); await fence.prepare(); },
      check: () => { this.check(original, committed); fence.check(); },
      direction: (from: AgentAddress, to: AgentAddress, current) => {
        assertEditableConnection(from, to);
        if (from.machineId || to.machineId || canonical(current ?? null) !== canonical(expected.get(key(from.agentId, to.agentId)) ?? null)) throw new RelationshipError('relationship_direction_changed');
        this.check(original, committed); fence.check();
      },
      committed: written => {
        for (const direction of written) {
          const normalized = normalizeConnectionDirection(direction);
          if (!normalized || canonical(getConnectionDirection(direction.from, direction.to) ?? null) !== canonical(normalized)) throw new RelationshipError('relationship_direction_changed');
          expected.set(key(direction.from.agentId, direction.to.agentId), structuredClone(normalized));
        }
        committed = true;
      },
    };
    if (action.kind === 'connect') {
      await addCardConnection({ agentId: selection.agentId, targetId: action.targetId, targetKind: 'agent', twoWay: action.twoWay,
        allow: action.allow, allowBack: action.allowBack }, guarded, { restrictToOrdinaryAgents: true });
    } else if (action.kind === 'set-tools') {
      const tools = localToolsFromAllow(action.allow);
      const prior = original.switches.get(key(action.fromId, action.toId));
      // The person's known switches do not erase newer/unknown stored or source defaults.
      const disabled = [...tools.disabledTools, ...(prior?.disabledTools.filter(tool => !CONNECTION_SWITCHES.some(known => known.tool === tool)) ?? [])];
      const enabled = [...tools.enabledTools, ...(prior?.enabledTools.filter(tool => tool !== WAKE_TOOL) ?? [])];
      await setConnectionTools({ agentId: action.fromId }, { agentId: action.toId }, disabled, enabled, guarded);
    } else if (action.source === 'card_link') await removeCardConnection(action.fromId, action.toId, guarded, { restrictToCardDirections: true });
    else await removeUserLink(action.fromId, action.toId, guarded);
    if (committed) {
      this.check(original, true);
      fence.check();
    }
    return { changed: committed };
  }
}
