import { createHash } from 'node:crypto';
import { nativeImage } from 'electron';
import type { DurableAgentConfig } from '../../shared/types';
import { isDisposedAgent } from '../../shared/agent-helpers';
import { mediaDimensions, sniffMediaType } from '../../shared/chat/media';
import { AGENT_ICON_LIMITS as LIMIT, AGENT_ICON_ERROR_PREFIX as PREFIX, AGENT_ICON_PNG_PREFIX, isAgentIconTarget,
  type AgentIconSummary, type AgentIconTarget, type AgentIconView } from '../../shared/remote-agent-icon';
import { isRevision } from '../../shared/remote-host-operation';
import * as config from './agent-config';
import * as projects from './project-store';
import { isAgentRunning } from './agent-system';
import { AnnexHostOperations, HostOperationError, type HostOperationAdapter } from './annex-host-operations';
import { isRecord } from '../../shared/records';

const fail = (reason: string): never => { throw new HostOperationError(`${PREFIX}_${reason}`); };
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** The request as parsed. A set carries decoded, validated PNG bytes; the host never sees a path. */
export type AgentIconRequest =
  | { target: AgentIconTarget; revision: string; action: 'set'; bytes: Buffer; dataUrl: string }
  | { target: AgentIconTarget; revision: string; action: 'remove' };

/** The same check the crop dialog's output must pass: a bounded, well-formed PNG. */
export function parseAgentIconChange(raw: unknown): AgentIconRequest {
  if (!isRecord(raw) || !isAgentIconTarget(raw.target) || !isRevision(raw.revision)) return fail('invalid');
  const keys = Object.keys(raw);
  if (raw.action === 'remove') {
    if (keys.length !== 3) return fail('invalid');
    return { target: raw.target, revision: raw.revision, action: 'remove' };
  }
  if (raw.action !== 'set' || keys.length !== 4 || typeof raw.image !== 'string') return fail('invalid');
  const dataUrl = raw.image;
  if (dataUrl.length > LIMIT.dataUrlChars) return fail('too_large');
  if (!dataUrl.startsWith(AGENT_ICON_PNG_PREFIX)) return fail('unsupported_image');
  const base64 = dataUrl.slice(AGENT_ICON_PNG_PREFIX.length);
  if (!base64 || base64.length % 4 !== 0 || !BASE64.test(base64)) return fail('invalid_image');
  const bytes = Buffer.from(base64, 'base64');
  const size = sniffMediaType(bytes) === 'image/png' ? mediaDimensions(bytes, 'image/png') : undefined;
  if (!size) return fail('invalid_image');
  if (size.width > LIMIT.maxPixels || size.height > LIMIT.maxPixels) return fail('too_large');
  return { target: raw.target, revision: raw.revision, action: 'set', bytes, dataUrl };
}

// Resolved when used: importing the route must not read native state.
const defaults = {
  projects: () => projects.peekProjectsChecked({ strict: true }),
  agents: (projectPath: string) => config.peekDurableConfigsChecked(projectPath),
  running: (agentId: string) => isAgentRunning(agentId),
  readIcon: (filename: string) => config.readAgentIconData(filename),
  save: (projectPath: string, agentId: string, dataUrl: string) => config.saveAgentIcon(projectPath, agentId, dataUrl),
  remove: (projectPath: string, agentId: string) => config.removeAgentIcon(projectPath, agentId),
  /** Whether Electron can decode the bytes into a non-empty image: the signature and header alone say little about the rest. */
  decodes: (bytes: Buffer): boolean => {
    const image = nativeImage.createFromBuffer(bytes);
    if (image.isEmpty()) return false;
    const { width, height } = image.getSize();
    return width > 0 && height > 0;
  },
};
export type AgentIconHostDeps = typeof defaults;

export function createAgentIconHost(overrides: Partial<AgentIconHostDeps> = {}) {
  const deps: AgentIconHostDeps = { ...defaults, ...overrides };
  async function resolve(target: AgentIconTarget, current: () => void) {
    const registry = await deps.projects(); current();
    const matches = registry.projects.filter(p => p.id === target.projectId);
    if (!registry.readable || matches.length !== 1 || target.projectId === 'dispatcher') return fail('target_unavailable');
    const inventory = await deps.agents(matches[0].path); current();
    const selected = inventory.agents.filter((a: Readonly<DurableAgentConfig>) => a.id === target.agentId);
    if (!inventory.readable || selected.length !== 1) return fail('target_unavailable');
    const agent = selected[0];
    if (isDisposedAgent(agent) || agent.creation?.state === 'creating') return fail('target_unavailable');
    return { project: matches[0], agent };
  }
  async function view(target: AgentIconTarget, current: () => void): Promise<AgentIconView> {
    const { project, agent } = await resolve(target, current);
    const image = agent.icon ? await deps.readIcon(agent.icon) : null; current();
    const running = deps.running(agent.id);
    return { version: 1, target: structuredClone(target),
      revision: hash([project.path, agent.id, agent.createdAt ?? null, agent.icon ?? null, agent.emoji ?? null, image ? hash(image) : null]),
      hasImage: !!agent.icon && !!image, emoji: agent.emoji ?? null, editable: !running, ...(running && { reason: 'agent_running' as const }) };
  }
  const adapter: HostOperationAdapter<AgentIconRequest, AgentIconTarget, AgentIconSummary> = {
    parse: parseAgentIconChange,
    async prepare(request, current) {
      // Decoded here, before the host saves anything a paired viewer would be served.
      if (request.action === 'set' && !deps.decodes(request.bytes)) return fail('invalid_image');
      const before = await view(request.target, current);
      if (before.revision !== request.revision) return fail('stale');
      if (!before.editable) return fail('agent_running');
      if (request.action === 'remove' && !before.hasImage) return fail('no_image');
      const summary: AgentIconSummary = request.action === 'set'
        ? { action: 'set', bytes: request.bytes.length, digest: createHash('sha256').update(request.bytes).digest('hex') }
        : { action: 'remove', bytes: 0, digest: null };
      return { subject: structuredClone(request.target), summary, close: async () => undefined,
        async apply(fence) {
          fence();
          const latest = await view(request.target, fence);
          if (latest.revision !== request.revision) return fail('stale');
          if (!latest.editable) return fail('agent_running');
          const { project, agent } = await resolve(request.target, fence);
          fence();
          try {
            if (request.action === 'set') await deps.save(project.path, agent.id, request.dataUrl);
            else await deps.remove(project.path, agent.id);
          } catch {
            // telemetry-exempt: reported to the controller as a typed outcome_unknown result.
            // The writer may have removed the old file or updated the record before failing.
            return { applied: null, error: `${PREFIX}_outcome_unknown` };
          }
          try {
            const after = await resolve(request.target, () => undefined);
            const matches = request.action === 'set' ? after.agent.icon === `${agent.id}.png` : !after.agent.icon;
            return matches ? { applied: true } : { applied: null, error: `${PREFIX}_outcome_unknown` };
          } catch { return { applied: null, error: `${PREFIX}_outcome_unknown` }; /* telemetry-exempt: the re-read failure is reported as a typed outcome_unknown result */ }
        } };
    },
  };
  return { view, adapter };
}

/** `onSettled` lets annex-server refresh snapshots and tell host windows, which cannot see a same-named replaced file. */
export function createAnnexAgentIcons(onSettled: (target: AgentIconTarget) => void, overrides: Partial<AgentIconHostDeps> = {}) {
  const host = createAgentIconHost(overrides);
  return { read: host.view, operations: new AnnexHostOperations(PREFIX, host.adapter, { onSettled: receipt => { if (receipt.applied !== false) onSettled(receipt.subject); } }) };
}
