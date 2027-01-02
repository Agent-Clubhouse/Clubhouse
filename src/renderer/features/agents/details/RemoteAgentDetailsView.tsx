import { EvidenceDisclosure } from './EvidenceDisclosure';
import { RemoteHelperRequests } from '../../annex/RemoteHelperRequests';
import { createPortal } from 'react-dom';
import { RemoteHelpersCard } from './RemoteHelpersCard';
import { useNow } from '../../../hooks/useNow';
import { RemoteSessionHistory } from './RemoteSessionHistory';
import { RemoteConnectionsCard } from './RemoteConnectionsCard';
import { RemoteActionsCard } from './RemoteActionsCard';
/** Remote container: host reads and shared presentation only; no local config, git or action hooks. */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { RemoteAgentDetails, RemoteDetailsCardId } from '../../../../shared/remote-agent-details';
import type { ControllerReadResult } from '../../../../shared/controller-chat';
import { DISPATCHER_PROJECT_ID } from '../../../../shared/dispatcher-types';
import { useAnnexClientStore } from '../../../stores/annexClientStore';
import { parseNamespacedId } from '../../../stores/remoteProjectStore';
import { textRole } from '../../../components/typography';
import { Button } from '../../../components/Button';
import { CardNote, CardRow, DetailsCard, UsageBar } from './DetailsCard';
import { containingDetailsCard, useAgentDetailsStore, useDetailsCardState, type CardId } from './detailsStore';
import { RemoteSettingsCard, type RemoteSettingsResult } from './RemoteSettingsCard';
import type { AgentDetailsProps } from './AgentDetails';
import { SubagentList, subagentSummary } from '../chat/AgentMapPanel';
import { buildAgentMap, formatCost, formatDuration, formatTokens } from '../chat/view-model';
import { contextAndLimits, DRIVER_LABELS, limitLabel, limitName } from '../chat/ChatHeader';
import { describeSleep, formatAgo } from '../states/format';
import { OtherMachinesList, otherMachinesSummary } from '../../dispatcher/OtherMachinesList';
import { reportedSkillsFor } from './reported-skills';
import { RemoteSkillsMcpEvidence } from './RemoteSkillsMcpEvidence';
import { SelectedManagedPartsPage } from './SelectedManagedPartsPage';
import { useRemoteDetailsChat } from './useRemoteDetailsChat';
import { RemoteCanvasesCard } from './RemoteCanvasesCard';
import { RemoteChangesCard } from './RemoteChangesCard';
import { Evidence } from './RemoteDetailsEvidence';
import { RemoteQuickSettingsCard } from './RemoteQuickSettingsCard';
import { admittedProviderLabel } from '../../../../shared/provider-display';
import { ProviderEvidenceNotes } from './ProviderEvidenceNotes';
import { remoteDetailsAddress } from './remote-details-address';

type Result = ControllerReadResult<RemoteAgentDetails> | { status: 'loading' };
function resultMessage(status: Result['status']): string {
  switch (status) {
    case 'ok': return '';
    case 'loading': return 'Loading details from the host…';
    case 'offline': return 'Host offline. Reconnect to read current details.';
    case 'unavailable': return 'This host does not share these details, or the agent is no longer available. The host may need an update.';
    case 'forbidden': return 'The host does not allow this details read.';
    case 'rate_limited': return 'The host is busy. Try again shortly.';
    case 'error': return 'Couldn’t read details from the host. Try again.';
  }
}

export function RemoteAgentDetailsView({ agent, chat, onShowInStream, missedSubagentId, helpersOnly = false, readEnabled = true, inlineTarget }: AgentDetailsProps & { helpersOnly?: boolean; readEnabled?: boolean; inlineTarget?: HTMLElement | null }) {
  const address = remoteDetailsAddress(agent.id);
  const project = parseNamespacedId(agent.projectId);
  const satellite = useAnnexClientStore((s) => s.satellites.find((sat) => sat.id === address?.satelliteId));
  const host = satellite?.alias || satellite?.snapshot?.machine?.name || 'the other machine';
  const connected = satellite?.state === 'connected';
  const snapshot = satellite?.snapshot;
  const snapshotUnavailable = satellite?.snapshotUnavailable;
  const dispatcher = !!address && (snapshot?.dispatcher?.agent?.id === address.agentId || project?.agentId === DISPATCHER_PROJECT_ID);
  const readAdmitted = readEnabled && (!helpersOnly || !dispatcher && !snapshotUnavailable);
  const [retry, setRetry] = useState(0);
  const [selectedSub, setSelectedSub] = useState<string | null>(null);
  const setOpen = useAgentDetailsStore((s) => s.setOpen);
  const focus = useAgentDetailsStore((s) => s.focus);
  const transport = useRef({ connected, snapshotUnavailable, readEnabled: readAdmitted, generation: 0 });
  if (transport.current.connected !== connected || transport.current.snapshotUnavailable !== snapshotUnavailable || transport.current.readEnabled !== readAdmitted) transport.current = { connected, snapshotUnavailable, readEnabled: readAdmitted, generation: transport.current.generation + 1 };
  const refreshKey = `${agent.id}:${agent.status}:${retry}:${chat?.sessionId ?? ''}:${chat?.nativeSessionId ?? ''}:${chat?.workspaceRevision ?? 0}:${transport.current.generation}`;
  // Equal snapshots keep their object across broadcasts, so a new receipt or epoch must start its own read.
  const admission = `${satellite?.connectionGeneration ?? 0}:${satellite?.snapshotReceipt ?? ''}`;
  const lifecycle = agent.status === 'sleeping' || agent.status === 'error' ? agent.status : 'awake';
  const boundary = `${agent.id}:${agent.kind}:${dispatcher}:${lifecycle}:${chat?.sessionId ?? ''}:${chat?.nativeSessionId ?? ''}:${transport.current.generation}:${admission}`;
  const inFlight = useRef<Promise<unknown> | null>(null);
  const queuedAt = useRef<number | null>(null);
  const [read, setRead] = useState<{ boundary: string; key: string; snapshot: typeof snapshot; admission: string; result: Result } | null>(null);
  const satelliteId = address?.satelliteId;
  const agentId = address?.agentId;
  useEffect(() => {
    if (!readAdmitted || !connected || !satelliteId || !agentId) return;
    let active = true;
    // One visible Details or inline-helper surface owns this read. Coalesce rapid host snapshots/tool events.
    queuedAt.current ??= Date.now();
    const timer = setTimeout(async () => {
      if (inFlight.current) await inFlight.current;
      if (!active) return;
      queuedAt.current = null;
      const request = Promise.resolve().then(() => window.clubhouse.annexClient.agentDetails(satelliteId, agentId)).then(
        (result) => { if (active) setRead({ boundary, key: refreshKey, snapshot, admission, result }); },
        // telemetry-exempt: a retryable display status, never host error text.
        () => { if (active) setRead({ boundary, key: refreshKey, snapshot, admission, result: { status: 'error' } }); },
      );
      inFlight.current = request;
      await request;
      if (inFlight.current === request) inFlight.current = null;
    }, Math.min(150, Math.max(0, 1000 - (Date.now() - queuedAt.current))));
    return () => { active = false; clearTimeout(timer); };
  }, [readAdmitted, connected, snapshotUnavailable, satelliteId, agentId, refreshKey, snapshot, admission, boundary]);
  const received: Result = !readAdmitted ? { status: 'loading' } : !address ? { status: 'unavailable' } : !connected ? { status: 'offline' }
    : read?.boundary === boundary && !snapshotUnavailable ? read.result : { status: 'loading' };
  const result: Result = received.status === 'ok' && received.value.agentId !== agentId ? { status: 'error' } : received;
  const details = result.status === 'ok' ? result.value : null;
  const { openCards, setOpenCards, toggleCard } = useDetailsCardState(agent.id, helpersOnly && (details?.helperPage?.pendingCount ?? 0) > 0);
  // Inline helpers never hydrate provider/transcript data outside this selected read-only surface.
  const hydrated = useRemoteDetailsChat(agent.id, helpersOnly || !readEnabled ? null : details, connected, snapshot, transport.current.generation);
  const runKey = `${agent.id}:${details?.providerId ?? ''}:${details?.sessionId ?? ''}:${details?.nativeSessionId ?? ''}:${details?.spawnedAt ?? ''}:${transport.current.generation}:${details?.providerEvidence?.runId ?? ''}`;
  const suspectRun = useRef<string | null>(null);
  const retriedRun = useRef<string | null>(null);
  const refreshedProviderReport = useRef<string | null>(null);
  useEffect(() => {
    if (!hydrated.providerRefreshSeq || !hydrated.providerRefreshIdentity) return;
    const report = `${hydrated.providerRefreshIdentity}:${hydrated.providerRefreshSeq}`;
    if (refreshedProviderReport.current === report) return;
    refreshedProviderReport.current = report;
    setRetry((n) => n + 1);
  }, [hydrated.providerRefreshSeq, hydrated.providerRefreshIdentity]);
  if (hydrated.stopped && details?.running) suspectRun.current = runKey;
  if (hydrated.chat || details && !details.running) suspectRun.current = null;
  const runtimeUnconfirmed = !!details?.running && suspectRun.current === runKey;
  useEffect(() => {
    if (!hydrated.stopped || !details?.running || retriedRun.current === runKey) return;
    retriedRun.current = runKey;
    setRetry((n) => n + 1);
  }, [hydrated.stopped, details?.running, runKey]);
  const status = details?.status ?? agent.status;
  const asleep = status === 'sleeping' || status === 'error';
  const card = (id: RemoteDetailsCardId) => details?.cards.find((c) => c.id === id);
  const settingsResult: RemoteSettingsResult = result.status === 'ok'
    ? result.value.settings ? { status: 'ok', value: result.value.settings } : { status: 'error' }
    : result;
  // Retained chat is historical while disconnected and is never presented as a current host read.
  const session = details && connected && !asleep && details.running ? hydrated.chat : undefined;
  const quickProvider = agent.kind === 'quick' && !runtimeUnconfirmed ? details?.cards.find((c) => c.id === 'settings')?.rows.find((r) => r.label === 'CLI' || asleep && r.label === 'Last CLI')?.value : undefined;
  const reportedProvider = admittedProviderLabel(session?.provider,
    details?.providerLabel ? { id: details.providerId, label: details.providerLabel } : agent.kind === 'quick' && quickProvider ? { id: details?.providerId, label: quickProvider } : undefined,
    details?.settings ? { id: details.settings.providerId, label: details.settings.provider } : undefined);
  const lastProvider = card('session')?.rows.find((r) => r.label === 'Last CLI')?.value ?? (agent.kind === 'quick' ? quickProvider : undefined) ?? 'Not recorded for the last session';
  const provider = asleep ? lastProvider : runtimeUnconfirmed ? 'Current CLI not confirmed' : details?.sessionId && !session && !asleep ? 'Current CLI evidence unavailable' : reportedProvider ?? details?.providerLabel ?? quickProvider ?? details?.settings?.provider ?? 'Not reported by host';
  const map = useMemo(() => {
    if (!session) return null;
    const value = buildAgentMap({ items: session.items, subagents: session.subagents, capabilities: session.capabilities, state: session.state });
    if (hydrated.evidence) for (const node of value.nodes) if (!node.items.length && !node.startTs) delete node.durationMs;
    return value;
  }, [session, hydrated.evidence]);
  const showSubagents = !dispatcher && !!map && map.mode !== 'none';
  const requested = focus?.agentId === agent.id ? containingDetailsCard(focus.card) : null;
  const available = new Set<CardId>(['settings', 'connections', 'actions']);
  if (dispatcher) available.add('other-machines');
  else {
    for (const id of ['changes', 'session', 'skills-mcp', 'canvases'] as const) available.add(id);
    if (agent.kind === 'durable') available.add('orchestrate');
    if (agent.kind === 'durable' && !agent.parentAgentId) available.add('dispatcher');
    if (showSubagents) available.add('subagents');
  }
  for (const c of details?.cards ?? []) if (c.state === 'not-applicable') available.delete(c.id);
  const focusTarget = requested && available.has(requested) ? requested : dispatcher ? 'actions' : 'session';
  const handled = useRef<{ key: string; targets: Set<CardId>; fulfilled: boolean } | null>(null);
  useEffect(() => {
    if (!focus || focus.agentId !== agent.id) return;
    const key = `${agent.id}:${focus.nonce}`;
    if (handled.current?.key !== key) handled.current = { key, targets: new Set(), fulfilled: false };
    const request = handled.current;
    // Try fallback cards once while waiting; fulfilling the requested card is final
    // for this request, including across snapshot invalidation and rehydration.
    if (request.fulfilled || request.targets.has(focusTarget)) return;
    request.targets.add(focusTarget);
    request.fulfilled = focusTarget === requested;
    if (focusTarget === 'settings') useAgentDetailsStore.getState().setSettingsOpen(true);
    else if (focusTarget) setOpenCards((s) => new Set(s).add(focusTarget));
    if (focus.subagentId) setSelectedSub(focus.subagentId);
  }, [focus, agent.id, focusTarget, requested, setOpenCards]);
  const open = (id: CardId) => openCards.has(id);
  const basic = (id: RemoteDetailsCardId, title: string) => {
    const c = card(id);
    if (c?.state === 'not-applicable') return null;
    return <DetailsCard key={id} id={id} title={c?.title ?? title} summary={c?.summary || resultMessage(result.status)} open={open(id)} onToggle={() => toggleCard(id)}>
      {c ? <Evidence card={c} /> : <CardNote>{resultMessage(result.status)}</CardNote>}
    </DetailsCard>;
  };
  const sessionCard = card('session');
  const sessionRows = sessionCard?.rows.map((r) => r.label === 'Ended' && /^\d{4}-\d{2}-\d{2}T/.test(r.value) && Number.isFinite(Date.parse(r.value)) ? { ...r, value: formatAgo(Date.parse(r.value)) } : r);
  const lastSummary = ['Ended', 'Duration', 'Cost'].map((label) => sessionRows?.find((r) => r.label === label)?.value).filter((value) => value && value !== 'Not reported').join(' · ');
  const usage = session?.capabilities?.usage === 'none' ? undefined : session?.usage;
  const stats = usage?.session;
  const cost = stats?.costUsd !== undefined ? formatCost(stats.costUsd, stats.costIsEstimate) : null;
  const tokenStats = stats?.tokens ?? usage?.turnTotal;
  const tokens = tokenStats?.total ?? (tokenStats?.input !== undefined || tokenStats?.output !== undefined ? (tokenStats.input ?? 0) + (tokenStats.output ?? 0) : undefined);
  const spawnedAt = details?.spawnedAt;
  const clockActive = !dispatcher && !runtimeUnconfirmed && !!details?.running && status === 'running' && spawnedAt != null;
  const { ctx, ctxPct, limits } = contextAndLimits(session, agent.model, details?.providerId ?? agent.orchestrator);
  const skillReport = reportedSkillsFor(agent, session, details ? { orchestrator: details.providerId } : undefined);
  // An older host without the Details read (404/405, unavailable) still shares its snapshot under the same receipt; denials stay withheld.
  const otherMachines = dispatcher && (result.status === 'ok' || result.status === 'unavailable') && connected && !satellite?.needsPairing && !snapshotUnavailable
    && satellite?.snapshotReceipt && !snapshot?.sessionPaused ? snapshot?.dispatcherPresence?.remotes : undefined;
  if (!readEnabled) return null;
  if (helpersOnly) {
    if (!inlineTarget || dispatcher || agent.kind !== 'durable') return null;
    const helpers = details?.helperPage, policy = card('orchestrate');
    const unknown = !details || !helpers || helpers.state === 'unavailable' || helpers.liveCount === null || helpers.disposedCount === null || helpers.pendingCount === null || policy?.state === 'error' || policy?.state === 'unsupported';
    const waitingForAnswer = snapshot?.helperRequests?.some((request) => request.requester.agentId === agentId) === true;
    const relevant = waitingForAnswer || unknown || !!helpers?.liveCount || !!helpers?.disposedCount || !!helpers?.pendingCount || policy?.rows.some((r) => r.label === 'Orchestration' && r.value === 'On');
    if (!relevant || policy?.state === 'not-applicable' && !waitingForAnswer) return null;
    return createPortal(<section className="w-full mt-[30px] text-left flex flex-col gap-2" aria-label={`${agent.name} orchestration`} data-testid="sleeping-remote-orchestration">
      <CardNote>Helpers and policy read from the selected host.</CardNote>
      {address && <RemoteHelperRequests satelliteId={address.satelliteId} requesterId={address.agentId} />}
      {snapshotUnavailable && <CardNote>The host snapshot is unavailable. Helper details are withheld until it is current.</CardNote>}
      <RemoteHelpersCard agent={agent} details={details} status={result.status} freshnessKey={refreshKey} open={open('orchestrate')} onToggle={() => toggleCard('orchestrate')} onRefused={() => setRetry((n) => n + 1)} />
    </section>, inlineTarget);
  }
  return <aside className="w-[340px] flex-shrink-0 min-h-0 overflow-y-auto flex flex-col gap-2 pt-2.5 pb-3 pr-3.5 pl-1" data-testid="agent-details" aria-label={`${agent.name} details`}
    onKeyDown={(e) => { if (e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); setOpen(false); } }}>
    <div className={`flex items-center gap-2 px-1 ${textRole.help}`}><span className={textRole.subheading}>Details</span><span className="truncate">{agent.name}</span><button type="button" className="ml-auto" aria-label="Hide details" data-testid="agent-details-close" onClick={() => setOpen(false)}>×</button></div>
    <div className={`px-1 ${textRole.help}`} role="status" data-testid="remote-details-freshness">
      {!address ? 'The remote agent identity is unavailable. Select it again after the host refreshes.' : details ? <>Read from {host} at {new Date(details.readAt).toLocaleTimeString()}. Read-only.</> : resultMessage(result.status)}
      {snapshotUnavailable && ' The host snapshot is unavailable; retained data may be stale.'}
      {details?.providerEvidenceState === 'unavailable' && <p>The host has no current runtime display report. Earlier session values are withheld. <Button kind="ghost" onClick={() => setRetry((n) => n + 1)}>Refresh CLI reports</Button></p>}
      {details?.providerEvidenceState === 'unsupported' && details.sessionId && <p>This host runtime does not share current CLI display reports.</p>}
      {hydrated.waiting && <p>{hydrated.loading ? 'Refreshing CLI evidence from the host…' : 'Current CLI evidence has not been refreshed. Retained session data is withheld.'}</p>}
      <EvidenceDisclosure label="Source and freshness">
      {hydrated.partial && <p>{hydrated.evidence ? 'Only part of the host transcript is loaded. Display reports from this runtime open are read separately; earlier stream activity may be missing.' : 'Only part of the host transcript is loaded. Earlier CLI reports and subagent activity may be missing.'}</p>}
      {hydrated.evidence && <p>CLI facts observed on the host since this runtime opened, read at {new Date(hydrated.evidence.readAt).toLocaleTimeString()}. {hydrated.evidence.completeFromStart ? 'This runtime open was observed from its start; resumed session history is separate.' : 'A native session changed; earlier facts were cleared.'}</p>}
      {hydrated.evidence && <ProviderEvidenceNotes evidence={hydrated.evidence} />}
      </EvidenceDisclosure>
      {['error', 'rate_limited', 'unavailable'].includes(result.status) && <Button kind="ghost" onClick={() => setRetry((n) => n + 1)}>Refresh</Button>}
    </div>
    {agent.kind === 'quick' ? <RemoteQuickSettingsCard card={card('settings')} session={session} runtimeUnconfirmed={runtimeUnconfirmed} message={resultMessage(result.status)} /> : <RemoteSettingsCard agent={{ ...agent, status }} chat={session} currentProvider={details?.providerLabel ? { id: details.providerId, label: details.providerLabel } : undefined} runtimeUnconfirmed={runtimeUnconfirmed} result={settingsResult} onRetry={() => setRetry((n) => n + 1)}>{card('settings') && <Evidence card={card('settings')!} />}</RemoteSettingsCard>}

    {!dispatcher && <RemoteChangesCard agent={agent} details={details} status={result.status} freshnessKey={refreshKey} open={open('changes')} onToggle={() => toggleCard('changes')} />}
    {!dispatcher && agent.kind === 'durable' && !agent.parentAgentId && basic('dispatcher', 'Dispatcher')}
    {address && !dispatcher && agent.kind === 'durable' && <RemoteHelperRequests satelliteId={address.satelliteId} requesterId={address.agentId} />}
    {!dispatcher && agent.kind === 'durable' && <RemoteHelpersCard agent={agent} details={details} status={result.status} freshnessKey={refreshKey} open={open('orchestrate')} onToggle={() => toggleCard('orchestrate')} onRefused={() => setRetry((n) => n + 1)} />}
    {showSubagents && session && map && <DetailsCard id="subagents" title="Subagents" summary={subagentSummary(map)} open={open('subagents')} onToggle={() => toggleCard('subagents')}>
      {(!connected || asleep || snapshotUnavailable) && <CardNote>Last loaded session snapshot. Current subagent status is not confirmed.</CardNote>}
      {hydrated.evidence && !hydrated.evidence.values.subagents && <CardNote>No subagent report has arrived in this runtime open. Earlier session activity is separate.</CardNote>}
      {hydrated.evidence && hydrated.partial && <CardNote>CLI-reported subagents include this runtime’s earlier reports. Tool activity and timings still depend on the loaded transcript and may be incomplete.</CardNote>}
      <SubagentList agent={agent} state={session} map={map} selected={selectedSub} onSelect={setSelectedSub} onShowInStream={(id) => onShowInStream?.(id)} missedSubagentId={missedSubagentId} />
    </DetailsCard>}
    <RemoteConnectionsCard agent={agent} details={details} status={result.status} freshnessKey={refreshKey} dispatcher={dispatcher} open={open('connections')} onToggle={() => toggleCard('connections')} />
    {dispatcher && <DetailsCard id="other-machines" title="Other computers" summary={otherMachines ? otherMachinesSummary(otherMachines) : 'not shared here'} open={open('other-machines')} onToggle={() => toggleCard('other-machines')}>
      {otherMachines ? <OtherMachinesList compact remotes={otherMachines} /> : <CardNote>{host}’s Other computers list is unavailable until its current snapshot and Details access are confirmed. Earlier private peers are withheld.</CardNote>}
    </DetailsCard>}
    <RemoteActionsCard agent={agent} details={details} status={result.status} freshnessKey={refreshKey} open={open('actions')} readable={!snapshotUnavailable && !runtimeUnconfirmed}
      message={resultMessage(result.status)} onToggle={() => toggleCard('actions')} onRefused={() => setRetry((n) => n + 1)} />
    {!dispatcher && <DetailsCard id="skills-mcp" title="Skills and MCP" summary={asleep ? 'last session evidence' : 'connections and session reports'} open={open('skills-mcp')} onToggle={() => toggleCard('skills-mcp')}>
      {runtimeUnconfirmed && <CardNote>The session stopped or reported an error after the host read. Current MCP status is unconfirmed.</CardNote>}
      <RemoteSkillsMcpEvidence card={card('skills-mcp')} setup={details?.settings?.setup} live={session?.mcpServers ?? null} skills={skillReport}
        outgoingWires={agent.kind === 'durable' && !snapshotUnavailable && !runtimeUnconfirmed && details?.connectionPageOnly !== true ? details?.outgoingWires : undefined}
        evidence={hydrated.evidence} currentRun={!!details?.running && !asleep && !runtimeUnconfirmed} sessionAvailable={!!session} message={resultMessage(result.status)} />
      <SelectedManagedPartsPage agent={agent} details={details} status={result.status} freshnessKey={refreshKey} open={open('skills-mcp')} readable={!snapshotUnavailable && !runtimeUnconfirmed} onRefused={() => setRetry((n) => n + 1)} />
    </DetailsCard>}
    {!dispatcher && <RemoteSessionDetailsCard
      asleep={asleep}
      clockActive={clockActive}
      spawnedAt={spawnedAt}
      cost={cost}
      lastSummary={lastSummary}
      open={open('session')}
      onToggle={() => toggleCard('session')}
      renderChildren={(runningFor) => (
        <>
          <CardRow label="Runs on">{provider}{session?.driver ? ` · ${DRIVER_LABELS[session.driver] ?? session.driver}${session.cliVersion ? ` ${session.cliVersion}` : ''}` : agent.executionMode === 'pty' ? ' · Terminal' : ''}</CardRow>
          {!asleep && <CardRow label="Usage">{cost !== null || tokens !== undefined ? [cost, tokens !== undefined ? `${formatTokens(tokens)} tokens` : null].filter(Boolean).join(' · ') : session ? 'Not reported in the loaded session snapshot' : agent.executionMode === 'pty' && details?.settings?.runtime === 'terminal' ? 'Not reported in the Terminal view' : 'Current usage is not available from the host'}</CardRow>}
          {hydrated.evidence?.values.turnTotal && !hydrated.evidence.values.sessionUsage?.tokens && <EvidenceDisclosure>
          {hydrated.evidence?.values.turnTotal && !hydrated.evidence.values.sessionUsage?.tokens && <CardNote>Token sums cover completed turns observed since this runtime opened. Earlier resumed session usage is separate.</CardNote>}
          </EvidenceDisclosure>}
          {runningFor !== null && <CardRow label="Running">{runningFor}</CardRow>}
          {ctx && ctxPct !== null && <section aria-label="Context window" data-testid="details-session-context"><CardRow label="Context window" labelWidth="wide">{ctxPct}% of {formatTokens(ctx.size)}{ctx.window === 'input' ? ' input' : ''}</CardRow><div className={`pr-3.5 pl-[33px] py-1 ${textRole.compact}`}><UsageBar pct={ctxPct} /><p>{formatTokens(ctx.used)} of {formatTokens(ctx.size)} {ctx.window === 'input' ? 'input ' : ''}tokens</p>{ctx.window === 'input' && <p>{provider} reports the room left for input after its output reserve, so its own total can be larger.</p>}<p>{provider} compacts the session on its own near the limit.</p></div></section>}
          {limits.length > 0 && <CardRow label="Plan limits"><span className="flex flex-col gap-1">{limits.map((l) => <span key={l.window}>{limitName(l.window)} {limitLabel(l)}{l.resetsAt ? ` · resets ${new Date(l.resetsAt).toLocaleString()}` : ''}</span>)}</span></CardRow>}
          {asleep && !details && agent.lastSleep && <><CardNote>Last loaded host snapshot; these sleep fields may be stale.</CardNote><CardRow label="Ended">{formatAgo(Date.parse(agent.lastSleep.at))}</CardRow><CardRow label="Why">{describeSleep(agent.lastSleep)}</CardRow></>}
          {runtimeUnconfirmed && <CardNote>Current run state is not confirmed. Refreshing the host’s lifecycle evidence.</CardNote>}
          {sessionCard ? <Evidence card={{ ...sessionCard, rows: (sessionRows ?? []).filter((r) => !runtimeUnconfirmed || r.label !== 'Status') }} /> : <CardNote>{resultMessage(result.status)}</CardNote>}
          <RemoteSessionHistory agent={agent} details={details} ready={!!session && !runtimeUnconfirmed} generation={transport.current.generation} />
        </>
      )}
    />}
    {!dispatcher && <RemoteCanvasesCard agent={agent} details={details} status={result.status} freshnessKey={refreshKey} open={open('canvases')} readable={!snapshotUnavailable && !runtimeUnconfirmed}
      message={resultMessage(result.status)} onToggle={() => toggleCard('canvases')} onRefused={() => setRetry((n) => n + 1)} />}
  </aside>;
}

function RemoteSessionDetailsCard({
  asleep,
  clockActive,
  spawnedAt,
  cost,
  lastSummary,
  open,
  onToggle,
  renderChildren,
}: {
  asleep: boolean;
  clockActive: boolean;
  spawnedAt: number | undefined;
  cost: string | null;
  lastSummary: string;
  open: boolean;
  onToggle: () => void;
  renderChildren: (runningFor: string | null) => ReactNode;
}) {
  const now = useNow(clockActive);
  const runningFor = clockActive && spawnedAt != null ? formatDuration(now - spawnedAt) : null;
  const sessionSummary = [runningFor, cost].filter(Boolean).join(' · ');
  return (
    <DetailsCard id="session" title={asleep ? 'Last session' : 'Session'} summary={asleep ? lastSummary : sessionSummary} open={open} onToggle={onToggle}>
      {renderChildren(runningFor)}
    </DetailsCard>
  );
}
