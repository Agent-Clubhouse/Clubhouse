import { useEffect, useRef, useState } from 'react';
import type { Agent } from '../../../shared/types';
import { ICON_SOURCE_MAX_BYTES } from '../../../shared/icon-limits';
import { AGENT_ICON_LIMITS, type AgentIconAdmission, type AgentIconChange, type AgentIconReceipt, type AgentIconTarget, type AgentIconView } from '../../../shared/remote-agent-icon';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { parseNamespacedId } from '../../stores/remoteProjectStore';
import { useRemoteHumanLifetime } from '../actions/remoteHumanLifetime';
import { ImageCropDialog } from '../../components/ImageCropDialog';
import { Button } from '../../components/Button';
import { Field } from './agentSettingsUi';
import { AgentAvatar } from './AgentAvatar';
import { ReviewedOperationError, describeReceipt, describeRefusal, runReviewedOperation, type ReviewedAdmission } from '../remote/reviewed-operation';

/**
 * Agent icon upload and removal on a selected host. This is the one shared path: the setup editor
 * (#3993) mounts this field, or calls the same four port methods. The image is chosen and cropped on
 * this computer, exactly as the local Choose image button does, and only the cropped PNG is sent.
 */
export interface AgentIconPort {
  read(host: string, target: AgentIconTarget): Promise<AgentIconView>;
  review(host: string, change: AgentIconChange): Promise<AgentIconAdmission>;
  submit(host: string, target: AgentIconTarget, admission: ReviewedAdmission): Promise<AgentIconReceipt>;
  status(host: string, target: AgentIconTarget, operation: string): Promise<AgentIconReceipt>;
}
const port: AgentIconPort = {
  read: (h, t) => window.clubhouse.annexClient.agentIconRead(h, t),
  review: (h, c) => window.clubhouse.annexClient.agentIconReview(h, c),
  submit: (h, t, a) => window.clubhouse.annexClient.agentIconSubmit(h, t, a),
  status: (h, t, o) => window.clubhouse.annexClient.agentIconOutcome(h, t, o),
};

interface Intent { operation: string; receipt?: AgentIconReceipt }
/** The last operation per agent, kept across remounts so a lost reply can still be checked. Never resubmitted. */
const intents = new Map<string, Intent>();
export function clearAgentIconIntentsForTesting() { intents.clear(); }

const readFile = (file: File) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('unreadable'));
  reader.onerror = () => reject(new Error('unreadable'));
  reader.readAsDataURL(file);
});

export function AgentIconField({ agent, host, target, generation, connected, disabled = false, api = port }: {
  agent: Agent; host: string; target: AgentIconTarget; generation: string; connected: boolean; disabled?: boolean; api?: AgentIconPort;
}) {
  const key = JSON.stringify([host, target.projectId, target.agentId]), lifetime = JSON.stringify([key, generation, connected]);
  const [view, setView] = useState<AgentIconView>();
  const [crop, setCrop] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string>();
  const [error, setError] = useState<string>();
  const [, render] = useState(0);
  const owner = useRef({ lifetime, token: Symbol() });
  if (owner.current.lifetime !== lifetime) owner.current = { lifetime, token: Symbol() };
  const token = owner.current.token;
  const live = (t: symbol) => owner.current.token === t;
  const intent = intents.get(key);

  const read = async (t = token) => {
    try { const next = await api.read(host, target); if (live(t)) setView(next); return next; }
    catch {
      // telemetry-exempt: no host path or private error is shown.
      if (live(t)) { setView(undefined); setError('Icon controls are unavailable for this host or agent. Read again after reconnecting or updating the host.'); }
    }
  };
  useEffect(() => {
    setView(undefined); setCrop(undefined); setBusy(false); setMessage(undefined); setError(undefined);
    if (connected) void read(token);
  }, [lifetime]);

  const apply = async (change: AgentIconChange) => {
    if (busy || disabled || !connected || !live(token)) return;
    const t = token;
    setBusy(true); setError(undefined); setMessage(undefined);
    try {
      const { admission, receipt } = await runReviewedOperation({
        review: () => api.review(host, change), submit: a => api.submit(host, target, a), status: op => api.status(host, target, op),
        current: () => live(t), admitted: a => { intents.set(key, { operation: a.operation }); },
      });
      intents.set(key, { operation: admission.operation, receipt }); render(n => n + 1);
      if (live(t)) setMessage(describeReceipt(receipt, 'icon'));
      if (receipt.state === 'settled' && receipt.applied !== null) await read(t);
    } catch (reason) {
      if (!live(t)) return;
      if (reason instanceof ReviewedOperationError && reason.posted) {
        setError('The host did not confirm the icon change. Check its original outcome; it will not be sent again.');
      } else setError(describeRefusal(reason instanceof ReviewedOperationError ? reason.code : undefined, 'icon'));
      await read(t);
    } finally { if (live(t)) setBusy(false); }
  };
  const checkOriginal = async () => {
    if (!intent || busy || !live(token)) return;
    const t = token;
    setBusy(true); setError(undefined);
    try {
      const receipt = await api.status(host, target, intent.operation);
      intents.set(key, { operation: intent.operation, receipt });
      if (live(t)) setMessage(describeReceipt(receipt, 'icon'));
      if (receipt.state === 'settled' && receipt.applied !== null) await read(t);
    } catch {
      // telemetry-exempt: an unavailable outcome is not evidence of non-application.
      if (live(t)) setError('The original outcome is unavailable. Nothing was sent again.');
    } finally { if (live(t)) setBusy(false); }
  };
  const choose = async (file: File | undefined) => {
    if (!file) return;
    setError(undefined); setMessage(undefined);
    if (!file.type.startsWith('image/') || file.size > ICON_SOURCE_MAX_BYTES) { setError('Choose an image file of 20 MB or less.'); return; }
    try { setCrop(await readFile(file)); } catch { setError('That image could not be read.'); }
  };
  const confirmCrop = (png: string) => {
    setCrop(undefined);
    if (!view) return;
    if (png.length > AGENT_ICON_LIMITS.dataUrlChars) { setError('That image is too large to send. Choose a smaller one.'); return; }
    void apply({ target, revision: view.revision, action: 'set', image: png });
  };
  const locked = disabled || !connected || busy;
  const editable = !!view?.editable;
  const pending = intent && (!intent.receipt || intent.receipt.state === 'pending' || intent.receipt.applied === null);
  return <Field label="Icon" help="An image in place of the initials. The image is chosen here and saved on the host.">
    <div className="flex flex-wrap items-center gap-2 text-xs" aria-label="Agent icon">
      <AgentAvatar agent={agent} size="xs" />
      <input id={`remote-icon-file-${agent.id}`} type="file" accept="image/*" className="sr-only" aria-label="Choose agent image file" disabled={locked || !editable}
        onChange={e => { const file = e.target.files?.[0]; e.target.value = ''; void choose(file); }} />
      <Button disabled={locked || !editable} onClick={() => document.getElementById(`remote-icon-file-${agent.id}`)?.click()}>Choose image…</Button>
      {view?.hasImage && <Button kind="quiet" disabled={locked || !editable} onClick={() => void apply({ target, revision: view.revision, action: 'remove' })}>Remove</Button>}
      {view && !view.editable && <span>Sleep the agent to change its icon.</span>}
      {!view && <span>{connected ? 'Reading or unavailable on this host.' : 'Host offline.'}</span>}
      {pending && <Button kind="quiet" disabled={locked} onClick={() => void checkOriginal()}>Check original icon outcome</Button>}
    </div>
    {error && <p role="alert" className="text-xs text-ctp-error mt-1">{error}</p>}
    {message && <p role="status" className="text-xs text-ctp-subtext0 mt-1">{message}</p>}
    {crop && <ImageCropDialog imageDataUrl={crop} maskShape="circle" onConfirm={confirmCrop} onCancel={() => setCrop(undefined)} />}
  </Field>;
}

export function RemoteAgentIcon({ agent, disabled }: { agent: Agent; disabled: boolean }) {
  const address = parseNamespacedId(agent.id), project = parseNamespacedId(agent.projectId);
  const host = address?.satelliteId ?? '', generation = useRemoteHumanLifetime(host);
  const selected = useAnnexClientStore(s => s.satellites.find(p => p.fingerprint === host));
  if (!address || !project || project.satelliteId !== host) return null;
  return <AgentIconField agent={agent} host={host} target={{ projectId: project.agentId, agentId: address.agentId }} generation={generation}
    connected={selected?.state === 'connected' && !selected.needsPairing} disabled={disabled} />;
}
