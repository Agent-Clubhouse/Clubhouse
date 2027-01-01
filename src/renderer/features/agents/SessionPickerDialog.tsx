import { providerSessionHistory } from '../../../shared/providers/descriptors';
import { ANTIGRAVITY_CLI_TRANSCRIPT_UNAVAILABLE } from './antigravity-transcript';
import { useState, useEffect, useCallback, useRef } from 'react';
import { DISPATCHER_CONTROLLER_NAME } from '../../../shared/dispatcher-name';
import { useDispatcherStore } from '../dispatcher/dispatcherStore';
import { textRole } from '../../components/typography';
import { Modal } from '../../components/Modal';
import { Button } from '../../components/Button';
import { Spinner } from '../../components/Spinner';
import { inputClass } from './agentSettingsUi';
import { formatAgo } from './states/format';
import type { SessionListEntry } from '../../../shared/types';
import { errorText } from '../../../shared/error-text';
import { tel } from '../../telemetry';

const RECENT_COUNT = 5;

export interface SessionPickerRemoteTarget {
  satelliteId: string;
  agentId: string;
  projectId: string;
}

interface SessionPickerDialogProps {
  agentId: string;
  projectPath?: string;
  orchestrator?: string;
  remoteTarget?: SessionPickerRemoteTarget;
  onResume: (sessionId: string) => void | Promise<void>;
  onClose: () => void;
}

/** Outside the row, so it runs when the field appears and not on every key. */
const focusField = (field: HTMLInputElement | null) => { field?.focus(); };

function SessionRow({ session, displayTitle, idx, editValue, onEdit, onRename, onResume, busy, selected }: {
  session: SessionListEntry;
  displayTitle?: string;
  idx: number;
  /** The name being typed, while this session is being renamed. */
  editValue: string | undefined;
  /** Null stops renaming. */
  onEdit: (value: string | null) => void;
  onRename: () => void;
  onResume: () => void;
  busy: boolean;
  selected: boolean;
}) {
  return (
    <div
      data-testid={`session-entry-${idx}`}
      data-selected={selected || undefined}
      aria-current={selected ? true : undefined}
      className={`flex items-center gap-3 px-3 py-2 rounded-lg hover:bg-surface-1 group transition-colors ${selected ? 'bg-surface-1' : ''}`}
    >
      <div className="flex-1 min-w-0">
        {editValue !== undefined ? (
          <form
            onSubmit={(e) => { e.preventDefault(); onRename(); }}
            className="flex items-center gap-2"
          >
            <input
              ref={focusField}
              type="text"
              value={editValue}
              onChange={(e) => onEdit(e.target.value)}
              placeholder="Enter a name..."
              className={`flex-1 bg-surface-1 border border-surface-2 rounded px-2 py-1 ${textRole.control} focus-ring`}
              onBlur={onRename}
              onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); onEdit(null); } }}
            />
          </form>
        ) : (
          <>
            <div className="flex items-center gap-2">
              <span className={`${textRole.label} truncate`}>
                {displayTitle ?? (session.friendlyName || `Session ${session.sessionId.slice(0, 8)}`)}
              </span>
              {idx === 0 && (
                <span className={`${textRole.compact} px-1.5 py-0.5 rounded-full bg-ctp-accent/20 text-ctp-accent shrink-0`}>
                  latest
                </span>
              )}
            </div>
            <div className={`${textRole.caption} mt-0.5`}>
              {formatAgo(Date.parse(session.lastActiveAt))}
              <span className="mx-1 opacity-50">·</span>
              <span className="font-mono opacity-60">{session.sessionId.slice(0, 12)}...</span>
              {session.blocked && (
                <>
                  <span className="mx-1 opacity-50">·</span>
                  <span data-testid={`session-blocked-${idx}`}>Kept failing, won't resume</span>
                </>
              )}
            </div>
          </>
        )}
      </div>

      {editValue === undefined && (
        <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity shrink-0">
          <button
            disabled={busy}
            onClick={() => onEdit(session.friendlyName || '')}
            title="Rename"
            className="p-1 rounded text-ctp-subtext0 hover:text-ctp-text hover:bg-surface-2 cursor-pointer transition-colors"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
            </svg>
          </button>
          <button
            disabled={busy}
            onClick={onResume}
            data-testid={`resume-session-${idx}`}
            title={session.blocked ? 'This session kept failing, so a new session starts instead' : undefined}
            className={`px-2.5 py-1 ${textRole.compact} ${textRole.emphasis} rounded bg-ctp-accent text-ctp-on-accent hover:bg-ctp-accent/80 cursor-pointer transition-colors`}
          >
            {session.blocked ? 'Start fresh' : 'Resume'}
          </button>
        </div>
      )}
    </div>
  );
}

export function SessionPickerDialog({ agentId, projectPath = '', orchestrator, remoteTarget, onResume, onClose }: SessionPickerDialogProps) {
  const controller = useDispatcherStore((s) => !remoteTarget && s.state?.agentId === agentId);
  const [sessions, setSessions] = useState<SessionListEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<{ sessionId: string; value: string } | null>(null);
  const [manualId, setManualId] = useState('');
  const [showManual, setShowManual] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [resumeError, setResumeError] = useState<string | null>(null);
  const [resumeBusy, setResumeBusy] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const resumeBusyRef = useRef(false);
  const loadEpoch = useRef(0);
  const targetKey = JSON.stringify([agentId, projectPath, orchestrator, remoteTarget?.satelliteId, remoteTarget?.agentId, remoteTarget?.projectId]);
  const currentTarget = useRef(targetKey);
  currentTarget.current = targetKey;
  const [listedTarget, setListedTarget] = useState(targetKey);
  /** Whether the list asked for now is still the one on show when an answer comes. */
  const watchTarget = () => {
    const epoch = loadEpoch.current;
    return () => epoch === loadEpoch.current && targetKey === currentTarget.current;
  };

  const loadSessions = useCallback(async () => {
    loadEpoch.current++;
    const current = watchTarget();
    setLoading(true); setListError(null); setSessions([]); setListedTarget(targetKey);
    try {
      if (!remoteTarget && !projectPath) throw new Error('The local project path is unavailable.');
      const result = remoteTarget
        ? await window.clubhouse.annexClient.sessionList(remoteTarget.satelliteId, remoteTarget.agentId, remoteTarget.projectId, orchestrator)
        : await window.clubhouse.agent.listSessions(projectPath, agentId, orchestrator);
      if (remoteTarget && (!Array.isArray(result) || !result.every((entry: unknown) => {
        if (!entry || typeof entry !== 'object') return false;
        const session = entry as Partial<SessionListEntry>;
        return typeof session.sessionId === 'string' && !!session.sessionId && typeof session.startedAt === 'string' && Number.isFinite(Date.parse(session.startedAt))
          && typeof session.lastActiveAt === 'string' && Number.isFinite(Date.parse(session.lastActiveAt))
          && (session.friendlyName === undefined || typeof session.friendlyName === 'string') && (session.blocked === undefined || typeof session.blocked === 'boolean');
      }))) throw new Error('The host returned an invalid session list.');
      if (current()) setSessions(result as SessionListEntry[]);
    } catch (error) {
      tel.exception(error, { handled: true });
      if (current()) setListError(`Could not load sessions: ${errorText(error)}`);
    } finally {
      if (current()) setLoading(false);
    }
  }, [projectPath, agentId, orchestrator, remoteTarget?.satelliteId, remoteTarget?.agentId, remoteTarget?.projectId, targetKey]);

  useEffect(() => {
    setSelectedId(null); setResumeError(null); setResumeBusy(false); resumeBusyRef.current = false;
    setEditing(null); setShowManual(false); setManualId('');
    void loadSessions();
    return () => { loadEpoch.current++; };
  }, [loadSessions]);

  const handleResume = useCallback((sessionId: string) => {
    if (!remoteTarget) { void onResume(sessionId); return; }
    if (resumeBusyRef.current || loading || listedTarget !== targetKey || !sessions.some((session) => session.sessionId === sessionId)) return;
    const current = watchTarget();
    resumeBusyRef.current = true; setResumeBusy(true); setResumeError(null); setSelectedId(sessionId);
    void (async () => {
      try {
        await onResume(sessionId);
        if (current()) onClose();
      } catch (error) {
        tel.exception(error, { handled: true });
        if (current()) setResumeError(`Could not resume session: ${errorText(error)}`);
      } finally {
        if (current()) { resumeBusyRef.current = false; setResumeBusy(false); }
      }
    })();
  }, [remoteTarget, loading, listedTarget, targetKey, sessions, onResume, onClose]);

  const close = useCallback(() => { if (!resumeBusyRef.current) onClose(); }, [onClose]);
  const visibleSessions = listedTarget === targetKey ? sessions : [];
  const isLoading = loading || listedTarget !== targetKey;

  const handleRename = async (sessionId: string) => {
    const name = editing?.value.trim() || null;
    const current = watchTarget();
    setResumeError(null);
    try {
      if (remoteTarget) {
        await window.clubhouse.annexClient.agentUpdateSessionName(remoteTarget.satelliteId, remoteTarget.projectId, remoteTarget.agentId, sessionId, name);
      } else {
        await window.clubhouse.agent.updateSessionName(projectPath, agentId, sessionId, name);
      }
      if (current()) {
        setEditing(null);
        void loadSessions();
      }
    } catch (error) {
      tel.exception(error, { handled: true });
      if (current()) setResumeError(`Could not rename session: ${errorText(error)}`);
    }
  };

  const sessionRow = (session: SessionListEntry, idx: number) => (
    <SessionRow
      key={session.sessionId}
      session={session}
      displayTitle={controller ? DISPATCHER_CONTROLLER_NAME : undefined}
      idx={idx}
      editValue={editing?.sessionId === session.sessionId ? editing.value : undefined}
      onEdit={(value) => setEditing(value === null ? null : { sessionId: session.sessionId, value })}
      onRename={() => void handleRename(session.sessionId)}
      onResume={() => handleResume(session.sessionId)}
      busy={resumeBusy}
      selected={selectedId === session.sessionId}
    />
  );

  const footer = remoteTarget ? (
    <p className={`w-full ${textRole.caption}`}>Choose a session from this host’s list.</p>
  ) : showManual || sessions.length > 0 ? (
    <>
      <input
        type="text"
        value={manualId}
        onChange={(e) => setManualId(e.target.value)}
        placeholder="Or enter a session ID..."
        className={`flex-1 ${inputClass}`}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && manualId.trim()) {
            handleResume(manualId.trim());
          }
        }}
      />
      <Button
        kind="primary"
        onClick={() => manualId.trim() && handleResume(manualId.trim())}
        disabled={!manualId.trim()}
      >
        Resume
      </Button>
    </>
  ) : undefined;

  return (
    <Modal
      open
      onClose={close}
      busy={resumeBusy}
      title="Resume session"
      width="w-[480px]"
      padding="none"
      testId="session-picker-dialog"
      footer={footer}
    >
      {listError && <div className={`px-4 pt-3 ${textRole.error}`} role="alert">{listError} <button type="button" className="text-ctp-accent" onClick={() => { void loadSessions(); }}>Retry</button></div>}
      {resumeError && <p className={`px-4 pt-3 ${textRole.error}`} role="alert">{resumeError}</p>}

      {/* Session list */}
      <div className="max-h-[380px] overflow-y-auto p-2">
        {isLoading && (
          <div className={`flex items-center justify-center gap-2 py-8 text-ctp-subtext0 ${textRole.body}`}>
            <Spinner size="sm" />
            Loading sessions...
          </div>
        )}

        {!isLoading && !listError && visibleSessions.length === 0 && (
          <div className={`flex flex-col items-center justify-center py-8 text-ctp-subtext0 ${textRole.body} gap-2`}>
            <p>{remoteTarget && providerSessionHistory(orchestrator) === 'unsupported' ? ANTIGRAVITY_CLI_TRANSCRIPT_UNAVAILABLE : 'No sessions found'}</p>
            {remoteTarget && providerSessionHistory(orchestrator) === 'unsupported' && <p>Clubhouse does not read Antigravity’s native session history.</p>}
            {!remoteTarget && <button
              type="button"
              onClick={() => setShowManual(true)}
              className={`${textRole.compact} text-ctp-accent hover:text-ctp-accent cursor-pointer`}
            >
              Enter a session ID manually
            </button>}
          </div>
        )}

        {/* Recent sessions section */}
        {!isLoading && !listError && visibleSessions.length > 0 && (
          <>
            <div className="px-3 pt-1 pb-1">
              <span className={`${textRole.help} ${textRole.emphasis}`}>Recent</span>
            </div>
            {visibleSessions.slice(0, RECENT_COUNT).map(sessionRow)}
          </>
        )}

        {/* Older sessions section */}
        {!isLoading && !listError && visibleSessions.length > RECENT_COUNT && (
          <>
            <div className="px-3 pt-3 pb-1">
              <span className={`${textRole.help} ${textRole.emphasis}`}>Older</span>
            </div>
            {visibleSessions.slice(RECENT_COUNT).map((session, idx) => sessionRow(session, idx + RECENT_COUNT))}
          </>
        )}
      </div>
    </Modal>
  );
}
