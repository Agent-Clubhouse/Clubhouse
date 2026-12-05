import { useState, useEffect, useCallback, useRef } from 'react';
import { useUpdateStore } from '../../stores/updateStore';
import { useAgentStore } from '../../stores/agentStore';
import { UpdateGateModal, UpdateGateAgent, type UpdateGateActionState } from './UpdateGateModal';
import { UPDATE_AGENT_ACTION_TIMEOUT_MS, type LiveAgentInfo, type UpdateAgentAction, type UpdateAgentActionResult } from '../../../shared/types';
import { NoticeCard } from '../../components/NoticeCard';
import { Button } from '../../components/Button';
import type { AppUpdateRequest } from '../../../shared/app-update';
import { useDispatcherStore } from '../dispatcher/dispatcherStore';
import { dispatcherRoleDisplayName } from '../../../shared/dispatcher-name';

// Literal class strings so Tailwind can see every variant it needs to generate.
const TONES = {
  warning: {
    bar: 'bg-ctp-peach/10 border-ctp-peach/20 text-ctp-peach',
    muted: 'text-ctp-peach/60',
    primary: 'bg-ctp-peach/20 hover:bg-ctp-peach/30',
    secondary: 'text-ctp-peach/50 hover:text-ctp-peach',
  },
  info: {
    bar: 'bg-ctp-info/10 border-ctp-info/20 text-ctp-info',
    muted: 'text-ctp-info/60',
    primary: 'bg-ctp-info/20 hover:bg-ctp-info/30',
    secondary: 'text-ctp-info/50 hover:text-ctp-info',
  },
} as const;

/**
 * `bar` is the classic full-width strip; `card` is the new chrome's notice
 * card above the sidebar footer (#2014).
 */
export function UpdateBanner({ variant = 'bar' }: { variant?: 'bar' | 'card' } = {}) {
  const status = useUpdateStore((s) => s.status);
  const dismissed = useUpdateStore((s) => s.dismissed);
  const dismiss = useUpdateStore((s) => s.dismiss);
  const openUpdateDownload = useUpdateStore((s) => s.openUpdateDownload);
  const agents = useAgentStore((s) => s.agents);
  const dispatcher = useDispatcherStore((s) => s.state);
  const [showGate, setShowGate] = useState(false);
  const [simulateMode, setSimulateMode] = useState(false);
  const [gateAgents, setGateAgents] = useState<UpdateGateAgent[]>([]);
  const [actionStates, setActionStates] = useState<Record<string, UpdateGateActionState>>({});
  const [gateLoading, setGateLoading] = useState(true);
  const [gateError, setGateError] = useState<string>();
  const pendingActions = useRef(new Set<string>());
  const stoppingAgents = useRef(new Set<string>());
  const stoppedAgents = useRef(new Set<string>());
  const gateAttempt = useRef(0);
  const refreshSequence = useRef(0);
  const pollRef = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  const [updateRequest, setUpdateRequest] = useState<AppUpdateRequest | null>(null);
  const [requestError, setRequestError] = useState<string>();

  useEffect(() => {
    let changed = false;
    const off = window.clubhouse.app.onAppUpdateRequestChanged((request) => { changed = true; setUpdateRequest(request); });
    window.clubhouse.app.getAppUpdateRequest().then((request) => { if (!changed) setUpdateRequest(request); }).catch(() => {
      // telemetry-exempt: shown beside the existing update banner.
      setRequestError('Could not read the update request.');
    });
    return () => { changed = true; off(); };
  }, []);

  const cancelRequest = async () => {
    if (!updateRequest) return;
    try { setUpdateRequest(await window.clubhouse.app.cancelAppUpdateRequest(updateRequest.requestId)); setRequestError(undefined); }
    catch {
      // telemetry-exempt: shown with the cancel action for retry.
      setRequestError('Could not cancel the update request. Try again.');
    }
  };
  const requestNotice = updateRequest?.state === 'waiting_for_idle' || updateRequest?.state === 'restarting' || updateRequest?.state === 'failed' || requestError ? (
    <div className="rounded-lg border border-surface-0 px-3 py-2 text-sm text-ctp-text" role="status">
      {requestError ?? (updateRequest?.state === 'failed' ? updateRequest.error
        : updateRequest?.state === 'restarting' ? 'Restarting to update Clubhouse.'
          : `Clubhouse will update to ${updateRequest?.version} when all agents are idle. It will wait up to 30 minutes.`)}
      {updateRequest?.state === 'waiting_for_idle' && <Button onClick={() => void cancelRequest()}>Cancel update</Button>}
    </div>
  ) : null;

  const isReady = status.state === 'ready';
  const isApplyError = status.state === 'error' && !!status.artifactUrl;
  const shouldShow = (isReady || isApplyError) && !dismissed;

  const hasFailedBefore = isReady && status.applyAttempted;
  const useWarningStyle = isApplyError || hasFailedBefore;

  const runningAgents = Object.values(agents).filter((a) => a.status === 'running');
  const hasRunningAgents = runningAgents.length > 0;

  const refreshGateAgents = useCallback(async () => {
    const attempt = gateAttempt.current;
    const sequence = ++refreshSequence.current;
    try {
      const live = await window.clubhouse.app.getLiveAgentsForUpdate();
      if (attempt !== gateAttempt.current || sequence !== refreshSequence.current) return;
      setGateAgents((previous) => {
        // resumeStrategy comes from the main process, which derives it from the
        // provider's session capability — the same source the capture path uses.
        const next = live.filter((a: LiveAgentInfo) => !stoppedAgents.current.has(a.agentId)).map((a: LiveAgentInfo) => ({
          ...a,
          agentName: a.dispatcherRole === 'work' ? dispatcherRoleDisplayName('work')
            : agents[a.agentId]?.name && agents[a.agentId].name !== a.agentId ? agents[a.agentId].name
              : a.dispatcherRole === 'chat' ? dispatcherRoleDisplayName('chat', dispatcher?.config?.name) : a.agentId,
        }));
        const ids = new Set(next.map((a) => a.agentId));
        return [...next, ...previous.filter((a) => !ids.has(a.agentId)
          && (pendingActions.current.has(a.agentId) || stoppingAgents.current.has(a.agentId)))];
      });
      setActionStates((previous) => Object.fromEntries(Object.entries(previous).filter(([id, state]) =>
        state.action === 'kill' || pendingActions.current.has(id) || live.some((a: LiveAgentInfo) => a.agentId === id && a.isWorking),
      )));
      setGateError(undefined);
    } catch {
      if (attempt !== gateAttempt.current || sequence !== refreshSequence.current) return;
      // telemetry-exempt: The gate displays the lookup failure with a retry action.
      setGateError('Could not check active agents.');
    } finally {
      if (attempt === gateAttempt.current && sequence === refreshSequence.current) setGateLoading(false);
    }
  }, [agents, dispatcher]);

  const openGate = () => {
    gateAttempt.current++;
    pendingActions.current = new Set();
    stoppingAgents.current = new Set();
    stoppedAgents.current = new Set();
    setGateAgents([]);
    setActionStates({});
    setGateError(undefined);
    setGateLoading(true);
    setShowGate(true);
  };

  const cancelGate = () => {
    gateAttempt.current++;
    setShowGate(false);
    setSimulateMode(false);
  };

  useEffect(() => {
    if (showGate) {
      setGateLoading(true);
      refreshGateAgents();
      pollRef.current = setInterval(refreshGateAgents, 2000);
    }
    return () => { if (pollRef.current) clearInterval(pollRef.current); };
  }, [showGate, refreshGateAgents]);

  // Dev-only: listen for Debug > Simulate Update Restart menu
  useEffect(() => {
    if (!window.clubhouse.app.onDevSimulateUpdateRestart) return;
    return window.clubhouse.app.onDevSimulateUpdateRestart(() => {
      const running = Object.values(useAgentStore.getState().agents).filter((a) => a.status === 'running');
      if (running.length > 0) {
        setSimulateMode(true);
        openGate();
      } else {
        // No agents — go straight to capture + relaunch
        window.clubhouse.app.devSimulateUpdateRestart({ agentNames: {} });
      }
    });
  }, []);

  const handleRestart = async () => {
    if (hasRunningAgents) {
      openGate();
      return;
    }
    // The restart stops what the main process lists, which can include agents this
    // window doesn't show, such as the Dispatcher controller (#4703). A failed check opens the gate.
    let live: LiveAgentInfo[] | null;
    try { live = await window.clubhouse.app.getLiveAgentsForUpdate(); }
    catch {
      // telemetry-exempt: the gate opens and shows the lookup failure with a retry action.
      live = null;
    }
    if (!live || live.length > 0) {
      openGate();
      return;
    }
    // No agents — go straight to restart with session capture
    window.clubhouse.app.confirmUpdateRestart({ agentNames: {} });
  };

  const handleGateConfirm = async () => {
    const agentNames: Record<string, string> = {};
    const agentMeta: Record<string, { kind: string; mission?: string; model?: string; worktreePath?: string }> = {};
    for (const a of gateAgents) {
      agentNames[a.agentId] = a.agentName;
      const storeAgent = agents[a.agentId];
      if (storeAgent) {
        agentMeta[a.agentId] = {
          kind: storeAgent.kind || 'durable',
          mission: storeAgent.mission,
          model: storeAgent.model,
          worktreePath: storeAgent.worktreePath,
        };
      }
    }
    setShowGate(false);
    if (simulateMode) {
      setSimulateMode(false);
      await window.clubhouse.app.devSimulateUpdateRestart({ agentNames, agentMeta });
    } else {
      await window.clubhouse.app.confirmUpdateRestart({ agentNames, agentMeta });
    }
  };

  const handleGateResolve = async (agentId: string, action: UpdateAgentAction) => {
    if (pendingActions.current.has(agentId)) return;
    const attempt = gateAttempt.current;
    pendingActions.current.add(agentId);
    if (action === 'kill') stoppingAgents.current.add(agentId);
    setActionStates((prev) => ({ ...prev, [agentId]: { action, status: 'pending' } }));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = new Promise<UpdateAgentActionResult>((resolve) => {
        timer = setTimeout(() => resolve({
          status: 'timeout', isWorking: true,
          message: action === 'interrupt'
            ? 'Interrupt did not respond in time. Try again or choose Stop now.'
            : 'Stop now did not respond in time. Try again.',
        }), UPDATE_AGENT_ACTION_TIMEOUT_MS + 2000);
      });
      const result = await Promise.race([window.clubhouse.app.resolveWorkingAgent(agentId, action), deadline]);
      if (attempt !== gateAttempt.current) return;
      if (result.status === 'resolved') {
        if (action === 'kill') {
          stoppedAgents.current.add(agentId);
          stoppingAgents.current.delete(agentId);
          setGateAgents((prev) => prev.filter((a) => a.agentId !== agentId));
        }
        setActionStates((prev) => {
          const next = { ...prev };
          delete next[agentId];
          return next;
        });
      } else {
        setActionStates((prev) => ({ ...prev, [agentId]: { action, status: result.status, message: result.message } }));
      }
    } catch {
      if (attempt !== gateAttempt.current) return;
      // telemetry-exempt: The row displays the request failure with retry and stop actions.
      setActionStates((prev) => ({
        ...prev, [agentId]: { action, status: 'error', message: 'The request failed. Try again or choose Stop now.' },
      }));
    } finally {
      clearTimeout(timer);
      if (attempt === gateAttempt.current) pendingActions.current.delete(agentId);
    }
    void refreshGateAgents();
  };

  // When in simulate mode, render only the gate modal (no banner needed)
  if (!shouldShow) {
    return <>{requestNotice}{showGate ? (
      <UpdateGateModal
        agents={gateAgents}
        actionStates={actionStates}
        loading={gateLoading}
        error={gateError}
        onRetry={refreshGateAgents}
        onCancel={cancelGate}
        onConfirm={handleGateConfirm}
        onResolveAgent={handleGateResolve}
      />
    ) : null}</>;
  }

  const gate = showGate && (
    <UpdateGateModal
      agents={gateAgents}
      actionStates={actionStates}
      loading={gateLoading}
      error={gateError}
      onRetry={refreshGateAgents}
      onCancel={cancelGate}
      onConfirm={handleGateConfirm}
      onResolveAgent={handleGateResolve}
    />
  );

  if (variant === 'card') {
    const version = status.availableVersion ? `v${status.availableVersion}` : undefined;
    const later = <Button kind="quiet" onClick={dismiss} data-testid="update-dismiss-btn">Later</Button>;
    const download = (kind: 'primary' | 'ghost') => (
      <Button kind={kind} onClick={openUpdateDownload} data-testid="update-manual-download-btn">Download manually</Button>
    );
    return (
      <>
        {requestNotice}
        {isApplyError ? (
          <NoticeCard tone="error" title="Update failed" meta={version} testId="update-banner"
            actions={<>{download('primary')}{later}</>}>
            <span data-testid="update-error-message">{status.error || 'It could not be installed.'}</span>
          </NoticeCard>
        ) : hasFailedBefore ? (
          <NoticeCard tone="warning" title="Update did not apply" meta={version} testId="update-banner"
            actions={<>
              <Button kind="primary" onClick={() => void handleRestart()} data-testid="update-restart-btn">Try again</Button>
              {status.artifactUrl && download('ghost')}
              {later}
            </>}>
            <span data-testid="update-retry-message">Restart to try installing it again.</span>
          </NoticeCard>
        ) : (
          <NoticeCard tone="success" title="Update ready" meta={version} testId="update-banner"
            actions={<>
              <Button kind="primary" onClick={() => void handleRestart()} data-testid="update-restart-btn">Restart</Button>
              {status.artifactUrl && download('ghost')}
              {later}
            </>}>
            {status.releaseMessage
              ? <span data-testid="update-release-message">{status.releaseMessage}</span>
              : 'Restart to finish installing. Agent sessions resume, not interrupted turns.'}
          </NoticeCard>
        )}
        {gate}
      </>
    );
  }

  const tone = TONES[useWarningStyle ? 'warning' : 'info'];

  return (
    <>
      {requestNotice}
      <div
        className={`flex-shrink-0 flex items-center gap-3 px-4 py-2 border-b ${tone.bar} text-sm`}
        data-testid="update-banner"
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="flex-shrink-0">
          <circle cx="12" cy="12" r="10" />
          <line x1="12" y1="16" x2="12" y2="12" />
          <line x1="12" y1="8" x2="12.01" y2="8" />
        </svg>

        {isApplyError ? (
          <span className="flex-1" data-testid="update-error-message">
            Update{status.availableVersion ? ` v${status.availableVersion}` : ''} failed to install
            {status.error ? <span className="opacity-60 ml-1">&mdash; {status.error}</span> : ''}
          </span>
        ) : hasFailedBefore ? (
          <span className="flex-1" data-testid="update-retry-message">
            Update v{status.availableVersion} did not apply successfully
          </span>
        ) : (
          <span className="flex-1">
            Update v{status.availableVersion} is ready
            {status.releaseMessage ? (
              <span className={`${tone.muted} ml-1`} data-testid="update-release-message">&mdash; {status.releaseMessage}</span>
            ) : '.'}
          </span>
        )}

        {isApplyError ? (
          <>
            <button onClick={openUpdateDownload} className={`px-3 py-1 text-xs rounded ${tone.primary} transition-colors cursor-pointer`} data-testid="update-manual-download-btn">Download manually</button>
            <button onClick={dismiss} className={`${tone.secondary} transition-colors cursor-pointer px-1`} data-testid="update-dismiss-btn">x</button>
          </>
        ) : hasFailedBefore ? (
          <>
            {status.artifactUrl && (
              <button onClick={openUpdateDownload} className={`px-3 py-1 text-xs rounded ${tone.primary} transition-colors cursor-pointer`} data-testid="update-manual-download-btn">Download manually</button>
            )}
            <button onClick={() => void handleRestart()} className={`${tone.secondary} transition-colors cursor-pointer px-2 text-xs`} data-testid="update-restart-btn">Try again</button>
            <button onClick={dismiss} className={`${tone.secondary} transition-colors cursor-pointer px-1`} data-testid="update-dismiss-btn">x</button>
          </>
        ) : (
          <>
            <button onClick={() => void handleRestart()} className={`px-3 py-1 text-xs rounded ${tone.primary} transition-colors cursor-pointer`} data-testid="update-restart-btn">Restart to update</button>
            {status.artifactUrl && (
              <button onClick={openUpdateDownload} className={`${tone.secondary} transition-colors cursor-pointer px-2 text-xs`} data-testid="update-manual-download-btn">Download manually</button>
            )}
            <button onClick={dismiss} className={`${tone.secondary} transition-colors cursor-pointer px-1`} data-testid="update-dismiss-btn">x</button>
          </>
        )}
      </div>

      {gate}
    </>
  );
}
