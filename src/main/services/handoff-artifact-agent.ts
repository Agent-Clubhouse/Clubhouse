/** Local agent file authority. The UI Files sandbox applies; provider-native sandboxes are not mirrored. */
import * as path from 'path';
import { agentRegistry } from './agent-registry';
import { getDurableConfig } from './agent-config';
import { getAgentGrantRevision } from './agent-grants-store';
import { callApprovalVersion } from './grant-requests';
import { assertAllowedPath } from './path-sandbox';
import { listPeers, getPeer } from './annex-peers';
import { artifactHost, artifactPeerOwner } from './handoff-artifact-host';
import { HandoffArtifactError } from './handoff-artifact-errors';
import type { ArtifactAgentSourceAuthority } from './handoff-artifact-selections';
import { isDispatcherAgent, isTrackedDispatcherChat } from './clubhouse-mcp/dispatcher-gate';
import { checkToolGrant } from './clubhouse-mcp/grant-check';
import { callGrantIsApproved, grantApprovalContext } from './clubhouse-mcp/tool-registry';

export const ARTIFACT_SEND_GRANT = { actions: ['handoff.send_file'], target: 'app' } as const;
const refuse = (): never => { throw new HandoffArtifactError('refused'); };

/** Native absolute source, including Windows drives/UNC, without device namespaces or alternate streams. */
export function isArtifactSourcePath(value: unknown, native: Pick<typeof path, 'isAbsolute' | 'parse' | 'sep'> = path): value is string {
  if (typeof value !== 'string' || !value || value.length > 32_768 || value.includes('\0') || !native.isAbsolute(value)) return false;
  if (native.sep === '/' && value.includes('\\')) return false;
  if (native.sep === '\\') {
    if (/^[\\/]{2}[?.][\\/]/.test(value) || /^[\\/](?![\\/])/.test(value)) return false;
    if (value.slice(native.parse(value).root.length).includes(':')) return false;
  }
  return true;
}

/** Saved desktop membership is sufficient; a running remote Dispatcher is not an endpoint requirement. */
export function resolveArtifactComputer(reference: string): { machine: string; current(): void } {
  const key = reference.trim().toLowerCase();
  const matches = listPeers().filter(peer => peer.fingerprint.toLowerCase() === key || peer.alias.toLowerCase() === key);
  if (matches.length !== 1) return refuse();
  const machine = matches[0].fingerprint, owner = artifactPeerOwner(matches[0]);
  if (!owner) return refuse();
  const current = () => { if (artifactPeerOwner(getPeer(machine)) !== owner) return refuse(); };
  current(); return { machine, current };
}

/** Continuity of this exact positive check; no new approval consumption or durable agent authority. */
export async function captureArtifactAgentAuthority(agentId: string, args: Record<string, unknown>): Promise<ArtifactAgentSourceAuthority> {
  const registration = agentRegistry.get(agentId);
  if (!registration || isTrackedDispatcherChat(agentId)) return refuse();
  const stable = structuredClone(args), targets = new Map();
  const context = grantApprovalContext(agentId, 'send_file_to_computer', stable, ARTIFACT_SEND_GRANT, targets);
  const check = checkToolGrant(agentId, ARTIFACT_SEND_GRANT, stable, undefined, targets);
  if (!callGrantIsApproved(agentId, 'send_file_to_computer', stable, check, context)) return refuse();
  const nonce = registration.nonce, revision = getAgentGrantRevision(agentId), version = callApprovalVersion(agentId);
  const dispatcher = isDispatcherAgent(agentId);
  const current = () => {
    if (agentRegistry.get(agentId) !== registration || registration.nonce !== nonce
      || getAgentGrantRevision(agentId) !== revision || callApprovalVersion(agentId) !== version
      || isTrackedDispatcherChat(agentId) || isDispatcherAgent(agentId) !== dispatcher
      || grantApprovalContext(agentId, 'send_file_to_computer', stable, ARTIFACT_SEND_GRANT, targets) !== context) return refuse();
  };
  current();
  const config = await getDurableConfig(registration.projectPath, agentId); current();
  return { actor: dispatcher ? 'dispatcher' : 'agent', name: config?.name ?? (dispatcher ? 'Dispatcher' : agentId), current,
    async authorizeSource(resolvedSource) {
      current();
      try { await assertAllowedPath(resolvedSource, { redactPath: true }); } catch { /* telemetry-exempt: a disallowed source path is a closed refusal */ return refuse(); }
      current();
    } };
}

export async function sendCallerArtifact(agentId: string, args: Record<string, unknown>) {
  const authority = await captureArtifactAgentAuthority(agentId, args);
  if (!isArtifactSourcePath(args.path) || typeof args.machine !== 'string' || !args.machine.trim()) return refuse();
  const destination = resolveArtifactComputer(args.machine);
  const current = () => { authority.current(); destination.current(); };
  current();
  return artifactHost().offerAgentFile({ ...authority, current }, args.path, destination.machine);
}
