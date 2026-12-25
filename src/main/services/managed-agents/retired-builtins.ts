import type { AssetPayload, CatalogEntry } from '../../../shared/asset-catalog-types';
import { errorText } from '../../../shared/error-text';
import { isListed, type ManagedAgentSetup, type ManagedHelperChanges, type ManagedTemplate } from '../../../shared/managed-agents-types';
import type { DurableAgentConfig } from '../../../shared/types';
import { canonicalHash } from '../asset-catalog/canonical-hash';
import { AssetCatalogError, removeBuiltinAsset } from '../asset-catalog/store';
import { appLog } from '../log-service';
import { BUILTIN_TEMPLATES, BUILTINS } from './builtin-index';
import type { BuiltinPart } from './builtins';
import { auditManaged } from './managed-audit';
import { freeName } from './part-content';
import type { ManagedAgentsDeps } from './service';
import { listOf, replaceIn } from './setup-lists';
import type { ManagedState } from './state-store';

export interface RetiredBuiltinsHost {
  deps: ManagedAgentsDeps;
  /** The catalog's parts that aren't deleted. */
  liveEntries(): Promise<Record<string, CatalogEntry>>;
  /** The names parts of this kind have, in lowercase. */
  takenNames(kind: string): Promise<Set<string>>;
  writeAgentSetup(projectPath: string, agentId: string, setup: ManagedAgentSetup, opts: { before: DurableAgentConfig; helperChanges?: ManagedHelperChanges }): Promise<ManagedAgentSetup>;
}

/**
 * Built-ins an app update retired become the person's own copies (D99,
 * revising D71). Every agent and custom template that uses a retired
 * built-in part or template switches to a custom copy with the same name
 * and content, marked as coming from a retired built-in, visible and
 * editable in the library. A retired built-in part nothing uses is
 * removed, and a retired built-in template is no longer listed. Runs with
 * every built-in install, so a later update's retirements are handled the
 * same way; once a retired built-in is gone there is nothing left to do.
 * The copy holds the same text, so what an agent is delivered doesn't
 * change. While a project's agents can't be read, the retired parts stay
 * installed, so none of its agents loses one; a later start tries again.
 */
export async function adoptRetiredBuiltins(host: RetiredBuiltinsHost): Promise<void> {
  const retiredParts = [...BUILTINS.values()].filter((p) => p.retired);
  const retiredTemplates = [...BUILTIN_TEMPLATES.values()].filter((t) => t.retired);
  if (retiredParts.length === 0 && retiredTemplates.length === 0) return;

  const { deps } = host;
  const { state } = deps;
  const { agents, incomplete } = await savedAgents(deps);
  const current = new Map(agents.map(({ projectPath, agent }) => [`${projectPath}\0${agent.id}`, { projectPath, agent }]));
  const s0 = await state.read();
  const copies: Record<string, string> = { ...(s0.retiredCopies ?? {}) };

  // ── Templates first, so a template copy's parts are switched with the rest below ──
  for (const t of retiredTemplates) {
    const madeFrom = agents.filter(({ agent }) => agent.managed?.templateId === t.id);
    const helperOf = agents.filter(({ agent }) => agent.helperTemplateId === t.id);
    const s = await state.read();
    const inTemplates = Object.values(s.templates).some((x) => x.settings.helperTemplateId === t.id);
    const isDefault = s.defaultHelperTemplateId === t.id;
    if (madeFrom.length === 0 && helperOf.length === 0 && !inTemplates && !isDefault) continue;
    let copyId = copies[t.id] && s.templates[copies[t.id]] ? copies[t.id] : null;
    if (!copyId) {
      copyId = await copyTemplate(deps, t);
      copies[t.id] = copyId;
    }
    await state.update((st) => {
      for (const x of Object.values(st.templates)) if (x.settings.helperTemplateId === t.id) x.settings.helperTemplateId = copyId!;
      if (st.defaultHelperTemplateId === t.id) st.defaultHelperTemplateId = copyId!;
    });
    for (const { projectPath, agent } of madeFrom) {
      const fresh = await deps.getAgent(projectPath, agent.id);
      if (!fresh?.managed || fresh.managed.templateId !== t.id) continue;
      await rewriteSetup(host, projectPath, fresh, { ...fresh.managed, templateId: copyId! }, t.id, copyId!);
    }
    for (const { projectPath, agent } of helperOf) await deps.setHelperTemplate?.(projectPath, agent.id, copyId);
    appLog('core:managed', 'info', 'A retired built-in template became a custom copy', { meta: { builtinId: t.id, copyId, agents: madeFrom.length + helperOf.length } });
  }

  // ── Parts ──
  const live = await host.liveEntries();
  const listed = [...BUILTIN_TEMPLATES.values()].filter((t) => isListed(t));
  for (const part of retiredParts) {
    // A built-in template still offered can't change, so the part it lists stays installed.
    if (listed.some((t) => listOf(t.setup, part.kind).includes(part.id))) {
      appLog('core:managed', 'warn', 'A retired built-in part is still in a built-in template; it stays', { meta: { id: part.id } });
      continue;
    }
    const entry = live[part.id];
    const users = [...current.values()].filter(({ agent }) => agent.managed && listOf(agent.managed, part.kind).includes(part.id));
    const s = await state.read();
    const inTemplates = Object.values(s.templates).some((t) => listOf(t.setup, part.kind).includes(part.id));
    if (users.length > 0 || inTemplates) {
      const copyId = await copyPart(host, part, entry, live, copies[part.id], s.parts);
      copies[part.id] = copyId;
      for (const { projectPath, agent } of users) {
        const fresh = await deps.getAgent(projectPath, agent.id);
        if (!fresh?.managed || !listOf(fresh.managed, part.kind).includes(part.id)) continue;
        await rewriteSetup(host, projectPath, fresh, replaceIn(fresh.managed, part.id, copyId), part.id, copyId);
      }
      await state.update((st) => {
        for (const t of Object.values(st.templates)) t.setup = replaceIn(t.setup, part.id, copyId);
      });
      appLog('core:managed', 'info', 'A retired built-in part became a custom copy', { meta: { builtinId: part.id, copyId, agents: users.length } });
    }
    if (entry && !incomplete) {
      try {
        await removeBuiltinAsset(deps.catalog, { assetId: part.id, expectedRevision: entry.headRevision });
        await auditManaged('managed.part.deleted', part.id);
      } catch (err) {
        // telemetry-exempt: logged with the catalog's code; it stays installed and hidden, and a later start tries again.
        appLog('core:managed', 'warn', 'A retired built-in part could not be removed; it stays hidden', { meta: { id: part.id, code: err instanceof AssetCatalogError ? err.code : 'unknown' } });
      }
    }
  }
}

/** Every saved agent, and whether some project or its agents couldn't be read. */
async function savedAgents(deps: ManagedAgentsDeps): Promise<{ agents: Array<{ projectPath: string; agent: DurableAgentConfig }>; incomplete: boolean }> {
  // "No agents" and "couldn't read them" differ here: a project that couldn't be read keeps the retired parts.
  const registered = deps.listProjectsChecked ? await deps.listProjectsChecked() : { projects: await deps.listProjects(), readable: true };
  let incomplete = !registered.readable;
  const agents: Array<{ projectPath: string; agent: DurableAgentConfig }> = [];
  for (const project of registered.projects) {
    try {
      const read = deps.listAgentsChecked ? await deps.listAgentsChecked(project.path) : { agents: await deps.listAgents(project.path), readable: true };
      if (!read.readable) incomplete = true;
      for (const agent of read.agents) agents.push({ projectPath: project.path, agent });
    } catch (err) {
      // telemetry-exempt: logged below with the other unreadable projects; the retired parts stay installed.
      incomplete = true;
      appLog('core:managed', 'warn', 'Could not read a project\'s agents while adopting retired built-ins', { meta: { error: errorText(err) } });
    }
  }
  if (incomplete) appLog('core:managed', 'warn', 'Some projects or their agents could not be read; retired built-ins stay installed until they can', { meta: { projects: registered.projects.length } });
  return { agents, incomplete };
}

/** A custom copy of a retired template, recorded as that. Returns its id. */
async function copyTemplate({ state }: ManagedAgentsDeps, t: ManagedTemplate): Promise<string> {
  const id = `template-${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
  await state.update((st) => {
    const taken = new Set([...BUILTIN_TEMPLATES.values(), ...Object.values(st.templates)].filter((x) => isListed(x)).map((x) => x.name.toLowerCase()));
    st.templates[id] = {
      id, name: freeName(t.name, taken), description: t.description, builtin: false,
      setup: structuredClone(t.setup), settings: structuredClone(t.settings),
      updatedAt: new Date().toISOString(), fromRetiredBuiltin: t.id,
    };
    st.retiredCopies = { ...(st.retiredCopies ?? {}), [t.id]: id };
  });
  await auditManaged('managed.template.saved', id);
  return id;
}

/** The custom copy of a retired part: the `recorded` one while it still has the same text, else one made now. Returns its id. */
async function copyPart(host: RetiredBuiltinsHost, part: BuiltinPart, entry: CatalogEntry | undefined, live: Record<string, CatalogEntry>, recorded: string | undefined, known: ManagedState['parts']): Promise<string> {
  const { catalog, state } = host.deps;
  // What agents get now: the installed text, or the shipped text when it was never installed here.
  const payload = entry ? await catalog.readRevision(entry.id, entry.headRevision) : part.payload;
  let copyId = recorded && live[recorded] ? recorded : null;
  // An older build installed the built-in again and something uses it (D100): the earlier copy is
  // the one only while it still has that text, so an edited copy never changes another agent's text.
  if (copyId) {
    const copied = await catalog.readRevision(copyId, live[copyId].headRevision).catch((): null => null);
    if (!copied || canonicalHash(copied) !== canonicalHash(payload)) copyId = null;
  }
  if (copyId) return copyId;
  // A copy made before the app stopped, and never recorded: it is this one, so it isn't made twice.
  const cutShort = (await state.read()).retiredPending?.[part.id];
  const orphan = cutShort && Object.values(live).find((e) => e.kind === part.kind && e.source.kind !== 'builtin'
    && e.name === cutShort.name && e.createdAt >= cutShort.at && !known[e.id]);
  let made = false;
  if (orphan) {
    copyId = orphan.id;
  } else {
    const name = freeName(part.name, await host.takenNames(part.kind));
    // The intent first: the catalog commits the copy before managed state can say what it is.
    await state.update((st) => { st.retiredPending = { ...(st.retiredPending ?? {}), [part.id]: { name, at: new Date().toISOString() } }; });
    copyId = (await catalog.createAsset({ kind: part.kind, name, payload: payload as AssetPayload })).id;
    made = true;
  }
  const id = copyId;
  await state.update((st) => {
    st.parts[id] = { ...(part.description && { description: part.description }), fromRetiredBuiltin: part.id };
    st.retiredCopies = { ...(st.retiredCopies ?? {}), [part.id]: id };
    if (st.retiredPending) delete st.retiredPending[part.id];
  });
  if (made) await auditManaged('managed.part.created', id);
  return id;
}

/**
 * Write an agent's setup with a retired built-in swapped for its copy. What
 * start_helper changed (D91) follows the swap, so the line in Details stays.
 */
async function rewriteSetup(host: RetiredBuiltinsHost, projectPath: string, agent: DurableAgentConfig, next: ManagedAgentSetup, from: string, to: string): Promise<void> {
  const before = agent.managed!;
  const swap = (ids: string[]) => ids.map((x) => (x === from ? to : x));
  const helperChanges = before.helperChanges && { added: swap(before.helperChanges.added), removed: swap(before.helperChanges.removed) };
  const written = await host.writeAgentSetup(projectPath, agent.id, next, { before: agent, ...(helperChanges && { helperChanges }) });
  await host.deps.onSetupRemapped?.(projectPath, agent, before, written);
}
