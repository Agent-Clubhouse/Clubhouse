import { providerSessionHistory } from '../../../shared/providers/descriptors';
import { ANTIGRAVITY_CLI_TRANSCRIPT_UNAVAILABLE } from './antigravity-transcript';
import { useState, useEffect, useCallback, useRef, RefObject } from 'react';
import { DISPATCHER_CONTROLLER_NAME } from '../../../shared/dispatcher-name';
import { useDispatcherStore } from '../dispatcher/dispatcherStore';
import { Modal } from '../../components/Modal';
import { Button } from '../../components/Button';
import { Spinner } from '../../components/Spinner';
import { inputClass } from './agentSettingsUi';

const RECENT_COUNT = 5;

interface SessionEntry {
  sessionId: string;
  startedAt: string;
  lastActiveAt: string;
  friendlyName?: string;
  /** It kept failing every turn (#3240): choosing it starts a new session instead. */
  blocked?: boolean;
}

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

function formatRelativeTime(dateStr: string): string {
  const date = new Date(dateStr);
  const now = Date.now();
  const diffMs = now - date.getTime();
  const diffMin = Math.floor(diffMs / 60_000);
  const diffHr = Math.floor(diffMs / 3_600_000);
  const diffDay = Math.floor(diffMs / 86_400_000);

  if (diffMin < 1) return 'just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  if (diffHr < 24) return `${diffHr}h ago`;
  if (diffDay < 7) return `${diffDay}d ago`;
  return date.toLocaleDateString();
}

function SessionRow({
  session, displayTitle, idx, isLatest, editingId, editValue, editInputRef,
  setEditValue, handleRename, setEditingId, startEditing, onResume, canRename, busy, selected,
}: {
  session: SessionEntry;
  displayTitle?: string;
  idx: number;
  isLatest: boolean;
  editingId: string | null;
  editValue: string;
  editInputRef: RefObject<HTMLInputElement | null>;
  setEditValue: (v: string) => void;
  handleRename: (sessionId: string) => void;
  setEditingId: (id: string | null) => void;
  startEditing: (session: SessionEntry) => void;
  onResume: (sessionId: string) => void;
  canRename: boolean;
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
        {editingId === session.sessionId ? (
          <form
            onSubmit={(e) => { e.preventDefault(); handleRename(session.sessionId); }}
            className="flex items-center gap-2"
          >
            <input
              ref={editInputRef}
              type="text"
              value={editValue}
              onChange={(e) => setEditValue(e.target.value)}
              placeholder="Enter a name..."
              className="flex-1 bg-surface-1 border border-surface-2 rounded px-2 py-1 text-xs text-ctp-text focus-ring"
              onBlur={() => handleRename(session.sessionId)}
              onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); setEditingId(null); } }}
            />
          </form>
        ) : (
          <>
            <div className="flex items-center gap-2">
              <span className="text-sm text-ctp-text truncate">
                {displayTitle ?? (session.friendlyName || `Session ${session.sessionId.slice(0, 8)}`)}
              </span>
              {isLatest && (
                <span className="text-xs px-1.5 py-0.5 rounded-full bg-ctp-accent/20 text-ctp-accent shrink-0">
                  latest
                </span>
              )}
            </div>
            <div className="text-xs text-ctp-subtext0 mt-0.5">
              {formatRelativeTime(session.lastActiveAt)}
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

      {editingId !== session.sessionId && (
        <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity shrink-0">
          {canRename && <button
            disabled={busy}
            onClick={() => startEditing(session)}
            title="Rename"
            className="p-1 rounded text-ctp-subtext0 hover:text-ctp-text hover:bg-surface-2 cursor-pointer transition-colors"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
            </svg>
          </button>}
          <button
            disabled={busy}
            onClick={() => onResume(session.sessionId)}
            data-testid={`resume-session-${idx}`}
            title={session.blocked ? 'This session kept failing, so a new session starts instead' : undefined}
            className="px-2.5 py-1 text-xs rounded bg-ctp-accent text-ctp-on-accent hover:bg-ctp-accent/80 cursor-pointer transition-colors font-medium"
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
  const [sessions, setSessions] = useState<SessionEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editValue, setEditValue] = useState('');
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
  const editInputRef = useRef<HTMLInputElement>(null);

  const loadSessions = useCallback(async () => {
    const epoch = ++loadEpoch.current;
    const key = targetKey;
    setLoading(true); setListError(null); setSessions([]); setListedTarget(key);
    try {
      if (!remoteTarget && !projectPath) throw new Error('The local project path is unavailable.');
      const result = remoteTarget
        ? await window.clubhouse.annexClient.sessionList(remoteTarget.satelliteId, remoteTarget.agentId, remoteTarget.projectId, orchestrator)
        : await window.clubhouse.agent.listSessions(projectPath, agentId, orchestrator);
      if (remoteTarget && (!Array.isArray(result) || !result.every((entry: unknown) => {
        if (!entry || typeof entry !== 'object') return false;
        const session = entry as Partial<SessionEntry>;
        return typeof session.sessionId === 'string' && !!session.sessionId && typeof session.startedAt === 'string' && Number.isFinite(Date.parse(session.startedAt))
          && typeof session.lastActiveAt === 'string' && Number.isFinite(Date.parse(session.lastActiveAt))
          && (session.friendlyName === undefined || typeof session.friendlyName === 'string') && (session.blocked === undefined || typeof session.blocked === 'boolean');
      }))) throw new Error('The host returned an invalid session list.');
      if (epoch === loadEpoch.current && key === currentTarget.current) setSessions(result as SessionEntry[]);
    } catch (error) {
      if (epoch === loadEpoch.current && key === currentTarget.current) setListError(`Could not load sessions: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (epoch === loadEpoch.current && key === currentTarget.current) setLoading(false);
    }
  }, [projectPath, agentId, orchestrator, remoteTarget?.satelliteId, remoteTarget?.agentId, remoteTarget?.projectId, targetKey]);

  useEffect(() => {
    setSelectedId(null); setResumeError(null); setResumeBusy(false); resumeBusyRef.current = false;
    setEditingId(null); setEditValue(''); setShowManual(false); setManualId('');
    void loadSessions();
    return () => { loadEpoch.current++; };
  }, [loadSessions]);

  const handleResume = useCallback((sessionId: string) => {
    if (!remoteTarget) { void onResume(sessionId); return; }
    if (resumeBusyRef.current || loading || listedTarget !== targetKey || !sessions.some((session) => session.sessionId === sessionId)) return;
    const key = targetKey;
    const epoch = loadEpoch.current;
    const current = () => key === currentTarget.current && epoch === loadEpoch.current;
    resumeBusyRef.current = true; setResumeBusy(true); setResumeError(null); setSelectedId(sessionId);
    void (async () => {
      try {
        await onResume(sessionId);
        if (current()) onClose();
      } catch (error) {
        if (current()) setResumeError(`Could not resume session: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        if (current()) { resumeBusyRef.current = false; setResumeBusy(false); }
      }
    })();
  }, [remoteTarget, loading, listedTarget, targetKey, sessions, onResume, onClose]);

  const close = useCallback(() => { if (!resumeBusyRef.current) onClose(); }, [onClose]);
  const visibleSessions = listedTarget === targetKey ? sessions : [];
  const isLoading = loading || listedTarget !== targetKey;

  // Focus edit input when editing starts
  useEffect(() => {
    if (editingId && editInputRef.current) {
      editInputRef.current.focus();
    }
  }, [editingId]);

  const handleRename = useCallback(async (sessionId: string) => {
    const name = editValue.trim() || null;
    const key = targetKey;
    const epoch = loadEpoch.current;
    setResumeError(null);
    try {
      if (remoteTarget) {
        await window.clubhouse.annexClient.agentUpdateSessionName(
          remoteTarget.satelliteId,
          remoteTarget.projectId,
          remoteTarget.agentId,
          sessionId,
          name,
        );
      } else {
        await window.clubhouse.agent.updateSessionName(projectPath, agentId, sessionId, name);
      }
      if (epoch === loadEpoch.current && key === currentTarget.current) {
        setEditingId(null); setEditValue('');
        void loadSessions();
      }
    } catch (error) {
      if (epoch === loadEpoch.current && key === currentTarget.current) {
        setResumeError(`Could not rename session: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }, [editValue, projectPath, agentId, loadSessions, remoteTarget, targetKey]);

  const startEditing = useCallback((session: SessionEntry) => {
    setEditingId(session.sessionId);
    setEditValue(session.friendlyName || '');
  }, []);

  const footer = remoteTarget ? (
    <p className="w-full text-xs text-ctp-subtext0">Choose a session from this host’s list.</p>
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
      {listError && <div className="px-4 pt-3 text-sm text-ctp-error" role="alert">{listError} <button type="button" className="text-ctp-accent" onClick={() => { void loadSessions(); }}>Retry</button></div>}
      {resumeError && <p className="px-4 pt-3 text-sm text-ctp-error" role="alert">{resumeError}</p>}

      {/* Session list */}
      <div className="max-h-[380px] overflow-y-auto p-2">
        {isLoading && (
          <div className="flex items-center justify-center gap-2 py-8 text-ctp-subtext0 text-sm">
            <Spinner size="sm" />
            Loading sessions...
          </div>
        )}

        {!isLoading && !listError && visibleSessions.length === 0 && (
          <div className="flex flex-col items-center justify-center py-8 text-ctp-subtext0 text-sm gap-2">
            <p>{remoteTarget && providerSessionHistory(orchestrator) === 'unsupported' ? ANTIGRAVITY_CLI_TRANSCRIPT_UNAVAILABLE : 'No sessions found'}</p>
            {remoteTarget && providerSessionHistory(orchestrator) === 'unsupported' && <p>Clubhouse does not read Antigravity’s native session history.</p>}
            {!remoteTarget && <button
              type="button"
              onClick={() => setShowManual(true)}
              className="text-xs text-ctp-accent hover:text-ctp-accent cursor-pointer"
            >
              Enter a session ID manually
            </button>}
          </div>
        )}

        {/* Recent sessions section */}
        {!isLoading && !listError && visibleSessions.length > 0 && (
          <>
            <div className="px-3 pt-1 pb-1">
              <span className="text-xs font-medium text-ctp-overlay1">Recent</span>
            </div>
            {visibleSessions.slice(0, RECENT_COUNT).map((session, idx) => (
              <SessionRow
                key={session.sessionId}
                session={session}
                displayTitle={controller ? DISPATCHER_CONTROLLER_NAME : undefined}
                idx={idx}
                isLatest={idx === 0}
                editingId={editingId}
                editValue={editValue}
                editInputRef={editInputRef}
                setEditValue={setEditValue}
                handleRename={handleRename}
                setEditingId={setEditingId}
                startEditing={startEditing}
                onResume={handleResume}
                canRename={true}
                busy={resumeBusy}
                selected={selectedId === session.sessionId}
              />
            ))}
          </>
        )}

        {/* Older sessions section */}
        {!isLoading && !listError && visibleSessions.length > RECENT_COUNT && (
          <>
            <div className="px-3 pt-3 pb-1">
              <span className="text-xs font-medium text-ctp-overlay1">Older</span>
            </div>
            {visibleSessions.slice(RECENT_COUNT).map((session, idx) => (
              <SessionRow
                key={session.sessionId}
                session={session}
                displayTitle={controller ? DISPATCHER_CONTROLLER_NAME : undefined}
                idx={idx + RECENT_COUNT}
                isLatest={false}
                editingId={editingId}
                editValue={editValue}
                editInputRef={editInputRef}
                setEditValue={setEditValue}
                handleRename={handleRename}
                setEditingId={setEditingId}
                startEditing={startEditing}
                onResume={handleResume}
                canRename={true}
                busy={resumeBusy}
                selected={selectedId === session.sessionId}
              />
            ))}
          </>
        )}
      </div>
    </Modal>
  );
}
