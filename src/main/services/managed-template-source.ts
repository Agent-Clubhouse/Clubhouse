/** Fixed host template sources + original registered consumers. No controller paths or agent API. */
import * as path from 'node:path';
import { app } from 'electron';
import { createHash } from 'node:crypto';
import type { Project, DurableAgentConfig } from '../../shared/types';
import type { AccessLevel } from '../../shared/agent-access';
import { withAccess } from '../../shared/agent-access';
import { isDisposedAgent } from '../../shared/agent-helpers';
import { validateStoredExecutionPolicy } from '../../shared/execution-policy';
import { isListed, type ManagedTemplateSettings } from '../../shared/managed-agents-types';
import { MANAGED_TEMPLATES_PREFIX as PREFIX, isTemplateDraft, type TemplateTarget, type TemplateChange, type HostTemplate, type TemplateConsumer, type TemplateResult, type TemplateSummary } from '../../shared/remote-managed-templates';
import * as config from './agent-config';
import * as projects from './project-store';
import { getBaseDirPath } from './base-dir';
import { managedAgents } from './managed-agents';
import { builtinTemplates } from './managed-agents/builtins';
import { managedStateDir } from './managed-agents/state-store';
import { checkTemplateSettings, pushSettings } from './managed-agents/service';
import { applyManagedSettings } from './managed-agents/agents';
import { requiredTemplateConsumerPolicy } from './managed-agents/template-consumer-policy';
import { readAgentAccessForDisplay, getPermissionMode } from './free-agent-settings';
import { assetCatalogDir } from './asset-catalog/store';
import { readSetupLibraryForDisplay } from './asset-catalog/display-metadata';
import { readTemplatePrimary } from './managed-template-files';
import { grantKey, type TemplateGrant } from '../../shared/agent-grant-changes';
import type { SettingsCommitPrecondition } from './settings-store';
import { HostOperationError } from './annex-host-operations';
import { isRecord } from '../../shared/records';
const fail = (reason: string): never => { throw new HostOperationError(`${PREFIX}_${reason}`); };
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const key = (projectId: string, agentId: string) => JSON.stringify([projectId, agentId]);
export const templateContentRevision = (template: HostTemplate) => hash(template);
const defaults = { root: getBaseDirPath, settingsRoot: () => app.getPath('userData'), stateDir: managedStateDir, catalogDir: assetCatalogDir, registry: () => projects.peekProjectsChecked({ strict: true }), generation: projects.projectRegistryMutationState,
  cached: config.peekCachedDurableConfigs, lease: config.readDurableRegistrationLease, flush: config.flushAgentConfig, service: managedAgents, settings: applyManagedSettings, mode: getPermissionMode,
  access: readAgentAccessForDisplay };
export type ManagedTemplateSourceDeps = typeof defaults;
type Primary = ReturnType<typeof readTemplatePrimary>;
interface ProjectSource { project: Project; file: Primary; expected: DurableAgentConfig[]; sameEntry?: () => boolean; accepted: boolean; savedPolicies: Map<string, boolean>; current(): void }
export function createManagedTemplateSource(overrides: Partial<ManagedTemplateSourceDeps> = {}) {
  const deps = { ...defaults, ...overrides };
  return async (target: TemplateTarget, current: () => void) => {
    current(); const root = deps.root(), settingsRoot = deps.settingsRoot(), stateFile = path.join(deps.stateDir(), 'state.json');
    let state = readTemplatePrimary(stateFile, true), grants = readTemplatePrimary(path.join(settingsRoot, 'agent-grants.json'), true);
    const accessFile = readTemplatePrimary(path.join(settingsRoot, 'free-agent-settings.json'), true);
    if (accessFile.value !== null && !isRecord(accessFile.value)) return fail('unavailable');
    const rawMode = isRecord(accessFile.value) ? accessFile.value.defaultMode : undefined;
    if (rawMode !== undefined && rawMode !== 'auto' && rawMode !== 'skip-all') return fail('unavailable');
    const mode = rawMode === 'auto' ? 'auto' : 'skip-all';
    const saved = state.value;
    if (saved !== null && (!isRecord(saved) || saved.version !== 1 || saved.templates !== undefined && !isRecord(saved.templates))) return fail('unavailable');
    const savedTemplates = isRecord(saved) && isRecord(saved.templates) ? saved.templates : {};
    const clean = (raw: unknown, id: string, builtin: boolean): HostTemplate => {
      if (!isRecord(raw)) return fail('unavailable');
      if (isRecord(raw.setup) && raw.setup.plugins !== undefined && (!Array.isArray(raw.setup.plugins) || raw.setup.plugins.length > 0)) return fail('unavailable');
      const setup = isRecord(raw.setup) ? Object.fromEntries(Object.entries(raw.setup).filter(([k]) => k !== 'plugins')) : raw.setup;
      const draft = { name: raw.name, description: raw.description ?? '', setup, settings: raw.settings ?? {} };
      if (!isTemplateDraft(draft)) return fail('unavailable'); validateStoredExecutionPolicy(draft.settings);
      return { id, builtin, ...structuredClone(draft), settings: withAccess(draft.settings, mode) };
    };
    const templates = [...builtinTemplates().filter(isListed).map(t => clean(t, t.id, true)), ...Object.entries(savedTemplates).map(([id, raw]) => clean(raw, id, false))];
    if (new Set(templates.map(t => t.id)).size !== templates.length) return fail('unavailable');
    const template = target.templateId ? templates.find(t => t.id === target.templateId) ?? fail('target_unavailable') : null;
    const checkViewChoices = (incoming: readonly TemplateGrant[] | undefined) => {
      const stored = new Set((template?.settings.grants ?? []).filter(g => g.action === 'connection.read' && g.mode !== null).map(grantKey));
      const sent = new Map((incoming ?? []).filter(g => g.action === 'connection.read').map(g => [grantKey(g), g]));
      if ([...stored].some(key => !sent.has(key)) || [...sent].some(([key, g]) => g.mode === null && !stored.has(key))) return fail('connection_read_update_required');
    };
    const library = await readSetupLibraryForDisplay(deps.catalogDir()); current();
    const generation = deps.generation(), projectSources: ProjectSource[] = [];
    let registryFile: Primary | undefined, consumers: TemplateConsumer[] | null = [];
    if (template) {
      try {
        registryFile = readTemplatePrimary(path.join(root, 'projects.json'));
        const registered = await deps.registry(); current();
        if (generation.pending || !registered.readable || new Set(registered.projects.map(p => p.id)).size !== registered.projects.length) throw new Error('unavailable');
        for (const project of registered.projects) {
          const file = readTemplatePrimary(path.join(project.path, '.clubhouse', 'agents.json'), true);
          const raw = file.value ?? [];
          if (!Array.isArray(raw) || raw.some(a => !isRecord(a) || typeof a.id !== 'string' || typeof a.name !== 'string') || new Set(raw.map(a => a.id)).size !== raw.length) throw new Error('unavailable');
          // The primary policy is independent evidence: a warm cache must never conceal corruption on disk.
          const savedPolicies = new Map(raw.map(agent => {
            try { validateStoredExecutionPolicy(agent); return [agent.id, true] as const; }
            catch { /* telemetry-exempt: retain an unavailable selected policy; never substitute cached defaults. */ return [agent.id, false] as const; }
          }));
          const cache = deps.cached(project.path); if (cache.state === 'too_large') throw new Error('unavailable');
          const source: ProjectSource = { project, file, expected: structuredClone(cache.state === 'loaded' ? cache.agents : raw) as DurableAgentConfig[], sameEntry: cache.state === 'loaded' ? cache.sameEntry : undefined, accepted: false, savedPolicies,
            current() {
              source.file.namespaceCurrent();
              try { source.file.current(); } catch (error) {
                if (!source.accepted) throw error;
                const observed = readTemplatePrimary(path.join(project.path, '.clubhouse', 'agents.json'));
                if (hash(observed.value) !== hash(source.expected)) throw error;
                source.file = observed;
              }
              const latest = deps.cached(project.path);
              if (latest.state === 'too_large' || source.sameEntry && !source.sameEntry()) return fail('stale');
              if (latest.state === 'loaded') {
                if (hash(latest.agents) !== hash(source.expected)) return fail('stale');
                source.sameEntry ??= latest.sameEntry;
              } else if (source.sameEntry) return fail('stale');
            } };
          projectSources.push(source);
          for (const agent of source.expected) if (!isDisposedAgent(agent) && agent.managed?.templateId === template.id) {
            consumers.push({ projectId: project.id, agentId: agent.id, name: agent.name, project: project.displayName || project.name });
          }
        }
      } catch (error) {
        if (error instanceof HostOperationError) throw error;
        consumers = null; projectSources.length = 0; registryFile = undefined;
      }
    }
    const registryCurrent = () => { const now = deps.generation(); if (now.pending || now.generation !== generation.generation) return fail('stale'); registryFile?.current(); };
    let healthy = true;
    const sourceCurrent = () => { if (!healthy) return fail('stale'); state.current(); grants.current(); accessFile.current(); if (!library.receipt.current()) return fail('stale'); registryCurrent(); projectSources.forEach(p => p.current()); };
    sourceCurrent(); current();
    const revision = hash([target, state.signature, grants.signature, accessFile.signature, library.parts, registryFile?.signature, projectSources.map(p => [p.project.id, p.file.signature, p.expected]), consumers]);
    const leaseRows: Array<{ projectId: string; agentId: string; lease: NonNullable<Awaited<ReturnType<typeof deps.lease>>> }> = [];
    const close = async () => { for (const row of leaseRows.splice(0)) await row.lease.close(); };
    const assertLive = () => { current(); sourceCurrent(); if (deps.mode() !== mode) return fail('stale'); for (const row of leaseRows) if (!row.lease.isCurrent()) return fail('stale'); };
    const selectedRows = (change: TemplateChange) => (change.consumers ?? []).map(choice => {
      const selected = consumers?.find(c => key(c.projectId, c.agentId) === key(choice.projectId, choice.agentId));
      const project = projectSources.find(p => p.project.id === choice.projectId), agent = project?.expected.find(a => a.id === choice.agentId);
      if (!selected || !project || !agent || isDisposedAgent(agent) || agent.managed?.templateId !== target.templateId) return fail('invalid');
      return { selected, project, agent };
    });
    const authorizePolicy = (agent: DurableAgentConfig, settings: ManagedTemplateSettings, projectPath: string, authority: (level: AccessLevel) => void) => {
      if (!projectSources.find(p => p.project.path === projectPath)?.savedPolicies.get(agent.id)) return fail('unavailable');
      validateStoredExecutionPolicy(agent);
      const inherited = deps.access(agent, projectPath); if (inherited.state !== 'ok') return fail('unavailable');
      const required = requiredTemplateConsumerPolicy(agent, settings, settings.access ?? inherited.value);
      authority(required); return required;
    };
    return { revision, template, templates: templates.map(t => ({ id: t.id, name: t.name, builtin: t.builtin })), parts: library.parts, consumers,
      templateRevision: template ? templateContentRevision(template) : null, publicationCurrent: sourceCurrent, close,
      async plan(change: TemplateChange, authority: (level: AccessLevel) => void): Promise<TemplateSummary> {
        if (change.action === 'create' && template || change.action !== 'create' && !template || (change.action === 'save' || change.action === 'push') && template?.builtin) return fail('invalid');
        if (!change.draft.name.trim()) return fail('invalid');
        if (templates.some(t => t.name.toLowerCase() === change.draft.name.trim().toLowerCase() && (change.action === 'create' || change.action === 'copy' || t.id !== target.templateId))) return fail('name_taken');
        if (deps.mode() !== mode) return fail('stale');
        checkTemplateSettings(change.draft.settings);
        checkViewChoices(change.draft.settings.grants);
        const svc = deps.service();
        if (change.action !== 'push') { await svc.checkSetup(change.draft.setup); assertLive(); return { action: change.action, draft: structuredClone(change.draft), consumers: [], changes: [], requiredAccess: [] }; }
        if (consumers === null) return fail('unavailable');
        const rows = selectedRows(change), preview = await svc.previewTemplatePush(template!.id, change.draft);
        const changesFor = await svc.pushChangesFor(template!.id, change.draft);
        const requirements = rows.map(({ selected, project, agent }) => {
          const own = changesFor(agent, project.project.path);
          return { projectId: selected.projectId, agentId: agent.id,
            access: authorizePolicy(agent, pushSettings(agent, own.before, checkTemplateSettings(change.draft.settings), own.changes), project.project.path, authority) };
        });
        assertLive();
        return { action: change.action, draft: structuredClone(change.draft), consumers: rows.map(r => r.selected), changes: preview.changes.map(c => c.kind === 'setting' ? `${c.label ?? c.key}: ${c.from} → ${c.to}` : c.kind === 'order' ? 'Reorder instruction blocks' : `${c.kind === 'add' ? 'Add' : 'Remove'} ${c.name}`), requiredAccess: requirements };
      },
      async apply(change: TemplateChange, fence: () => void, authority: (level: AccessLevel) => void) {
        checkViewChoices(change.draft.settings.grants);
        const svc = deps.service(), records: TemplateResult['consumers'] = [], rows = change.action === 'push' ? selectedRows(change) : [];
        let phase: 'setup' | 'settings' = 'setup';
        let attempted = false, committed = false, templateSaved = false, drainFailed = false, templateId = change.action === 'create' || change.action === 'copy' ? undefined : target.templateId;
        const check = () => { fence(); assertLive(); if (drainFailed) return fail('stale'); };
        const applied: Array<{ projectPath: string; agentId: string }> = [];
        const receive = (which: 'state' | 'grants', body: string) => {
          committed = true;
          try {
            const candidate: unknown = JSON.parse(body), prior = which === 'state' ? state : grants; prior.namespaceCurrent();
            const observed = readTemplatePrimary(which === 'state' ? stateFile : path.join(settingsRoot, 'agent-grants.json'));
            if (hash(observed.value) !== hash(candidate)) throw new Error('unconfirmed');
            if (which === 'state') {
              if (!isRecord(candidate) || !isRecord(candidate.templates)) throw new Error('unconfirmed');
              if (!templateId) { const added = Object.keys(candidate.templates).filter(id => !Object.prototype.hasOwnProperty.call(savedTemplates, id)); if (added.length !== 1) throw new Error('unconfirmed'); templateId = added[0]; }
              state = observed;
            } else grants = observed;
          } catch { /* telemetry-exempt: possible native effects remain acknowledged; no adoption of a competing primary. */ healthy = false; }
        };
        const drainProject = async (project: ProjectSource) => {
          check();
          if (project.accepted) {
            try { await deps.flush(project.project.path); }
            // The push service catches individual consumers; do not redrain after a failure.
            catch (error) { drainFailed = true; throw error; }
            check();
          }
        };
        const prepareSharedWrite = async () => {
          check();
          // No owned consumer flush may observe a shared file between its rename
          // and atomic receipt. Drain each accepted project before that write.
          for (const project of projectSources) if (project.accepted) await drainProject(project);
          attempted = true;
        };
        const metadataGuard: SettingsCommitPrecondition = { prepare: prepareSharedWrite, check, atomicCommitted: body => receive('state', body) };
        const grantGuard: SettingsCommitPrecondition = { prepare: prepareSharedWrite, check, atomicCommitted: body => receive('grants', body) };
        // Native config persistence checks only; it never re-enters mutation drains.
        const consumerPersistence: SettingsCommitPrecondition = { prepare: async () => check(), check };
        const guard = (projectPath: string, agentId: string, patch: ManagedTemplateSettings): config.ManagedSetupCommitPrecondition => {
          const project = projectSources.find(p => p.project.path === projectPath), row = records.find(r => r.projectId === project?.project.id && r.agentId === agentId);
          if (!project || !row) return fail('invalid');
          let checked = false; const stage = phase;
          // Finish the prior accepted snapshot before advancing this cache receipt.
          return { persistence: consumerPersistence, prepare: () => drainProject(project), check: agent => { check(); const expected = project.expected.find(a => a.id === agentId); if (!expected || hash(agent) !== hash(expected)) return fail('stale'); authorizePolicy(agent, patch, projectPath, authority); checked = true; attempted = true; },
            accepted: snapshot => {
              if (!checked || snapshot.id !== agentId) { healthy = false; return; }
              committed = true; project.accepted = true; if (stage === 'setup') row.setup = 'saved'; row.persistence = 'unknown'; project.expected = project.expected.map(a => a.id === agentId ? structuredClone(snapshot) : a);
            } };
        };
        try {
          check();
          for (const { selected, project, agent } of rows) {
            const lease = await deps.lease(project.project.path, agent.id, agent.createdAt); if (!lease) return fail('target_unavailable');
            leaseRows.push({ projectId: selected.projectId, agentId: agent.id, lease });
            records.push({ projectId: selected.projectId, agentId: agent.id, setup: 'not_changed', settings: 'not_changed', persistence: 'observed' });
          }
          check();
          if (change.action === 'push') {
            const pushed = await svc.pushTemplate(template!.id, change.draft, rows.map(r => ({ projectPath: r.project.project.path, agentId: r.agent.id })), {
              precondition: (target, patch) => guard(target.projectPath, target.agentId, patch), templatePrecondition: metadataGuard, checkTemplateWrite: check,
              checkSettingsAccess: (target, agent, patch) => { check(); authorizePolicy(agent, patch, target.projectPath, authority); },
            });
            phase = 'settings';
            for (const value of pushed) {
              const project = projectSources.find(p => p.project.path === value.projectPath)!, row = records.find(r => r.projectId === project.project.id && r.agentId === value.agentId)!;
              if (value.failed) { row.setup = 'unknown'; row.settings = 'unknown'; row.persistence = 'unknown'; continue; }
              if (!value.changed) continue;
              row.setup = 'saved'; row.persistence = 'unknown';
              row.settings = 'unknown'; check(); await deps.settings(value.projectPath, value.agentId, value.settings, grantGuard, guard(value.projectPath, value.agentId, value.settings));
              row.settings = 'saved';
              if (Object.keys(value.settings).length > 0) applied.push({ projectPath: value.projectPath, agentId: value.agentId });
            }
          }
          check();
          const savedTemplate = await svc.saveTemplate({ ...change.draft, ...(templateId && { id: templateId }) }, undefined, metadataGuard, applied);
          templateId = savedTemplate.id; check(); templateSaved = true;
          for (const project of projectSources.filter(p => p.accepted)) { check(); await deps.flush(project.project.path); check(); }
          for (const row of records) if (row.setup !== 'unknown' && row.settings !== 'unknown') row.persistence = 'observed';
          const observed = isRecord(state.value) && isRecord(state.value.templates) && templateId ? clean(state.value.templates[templateId], templateId, false) : null;
          if (!observed) return fail('unavailable');
          const result: TemplateResult = { templateId, templateRevision: templateContentRevision(observed), template: 'saved', complete: records.every(r => r.persistence === 'observed'), consumers: records };
          return { applied: true as const, result };
        } catch (error) {
          config.retireUnpersistedAgentConfig(consumerPersistence);
          if (!attempted && !committed) { if (error instanceof HostOperationError) throw error; return fail('not_applied'); }
          return { applied: committed ? true : null, result: { ...(templateId && { templateId }), template: templateSaved ? 'saved' as const : 'unknown' as const, complete: false, consumers: records.map(r => ({ ...r, setup: r.setup === 'not_changed' ? 'not_changed' as const : 'unknown' as const, settings: r.settings === 'not_changed' ? 'not_changed' as const : 'unknown' as const, persistence: 'unknown' as const })) }, error: `${PREFIX}_partial_or_unknown` };
        }
      },
    };
  };
}
