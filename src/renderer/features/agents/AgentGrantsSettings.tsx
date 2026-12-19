/**
 * The agent's Clubhouse permissions page (#2971, part of #2921): what it can do
 * to other agents, projects and the app through Clubhouse, grouped by target.
 * Each row saves on its own, like the Helpers page, so this page never joins
 * the save bar. Main applies the change and hands back the whole view.
 */

import { useEffect, useId, useRef, useState } from 'react';
import type { Agent } from '../../../shared/types';
import type { GrantTarget } from '../../../shared/agent-grants';
import {
  GRANT_ACTION_LABELS, isExplicitDefaultGrantChoice, grantKey, grantTargetLabel, targetKey,
  type AgentGrantsView, type GrantChangeHistoryEntry, type GrantChangeMode, type GrantRow, type GrantToolMap,
} from '../../../shared/agent-grant-changes';
import { GRANT_MODE_LABELS } from '../../../shared/grant-requests';
import { Button } from '../../components/Button';
import { reportChromeActionFailed } from '../../chrome/telemetry';
import { Field, SectionHeading } from './agentSettingsUi';
import { GrantRequestList } from './GrantRequestList';
import { useGrantRequestStore } from '../../stores/grantRequestStore';
import { AgentConnectionSummary } from './helpers/AgentConnectionSummary';

const MODES: ReadonlyArray<{ mode: GrantChangeMode; label: string }> = [
  { mode: 'off', label: 'Off' },
  { mode: 'ask', label: 'Ask first' },
  { mode: 'allow', label: 'Allow' },
];

/** Groups go itself, its orchestrator, its helpers, connected agents, group projects, projects, the app, everything. */
const TARGET_ORDER: ReadonlyArray<GrantTarget['kind']> = [
  'self', 'parent', 'my_helpers', 'connected', 'group_project', 'group_members', 'project', 'app', 'any',
];

export const SOURCE_LABEL: Record<GrantRow['source'], string | undefined> = {
  every_agent: 'Default for all agents',
  structural: 'Built in',
  template: 'From its template',
  user: 'Set by you',
  dispatcher: 'Set by Dispatcher',
  self: 'Changed by itself',
  none: undefined,
};

const HISTORY_ORIGIN_LABEL: Record<GrantChangeHistoryEntry['by'], string> = {
  user: 'Set by you',
  dispatcher: 'Set by Dispatcher',
  self: 'Changed by itself',
  undo: 'Undone',
};

const SET_FAILED = "Couldn't save that change, so it wasn't changed. Try again.";
const RESET_FAILED = "Couldn't reset to defaults, so nothing changed. Try again.";
const UNDO_FAILED = "Couldn't undo that permission change. Try again.";

export interface GrantGroup {
  key: string;
  label: string;
  rows: GrantRow[];
}

/** Rows grouped by target in page order; rows keep their order inside a group. */
export function groupGrantRows(rows: readonly GrantRow[]): GrantGroup[] {
  const groups = new Map<string, GrantGroup>();
  for (const row of rows) {
    const key = targetKey(row.target);
    let group = groups.get(key);
    if (!group) {
      group = { key, label: grantTargetLabel(row.target), rows: [] };
      groups.set(key, group);
    }
    group.rows.push(row);
  }
  const rank = (g: GrantGroup) => TARGET_ORDER.indexOf(g.rows[0].target.kind);
  return [...groups.values()].sort((a, b) => rank(a) - rank(b));
}

export interface RemoteGrantsTarget {
  satelliteId: string;
  projectId: string;
  agentId: string;
}

export function AgentGrantsSettings({ agent, projectPath, remoteTarget, refreshKey = 0, onNavigate }: {
  agent: Pick<Agent, 'id' | 'name'>;
  projectPath: string | undefined;
  remoteTarget?: RemoteGrantsTarget;
  /** Bumped by the page's Reload button. */
  refreshKey?: number;
  onNavigate?: () => void;
}) {
  const [view, setView] = useState<AgentGrantsView | null>(null);
  const [tools, setTools] = useState<GrantToolMap>({});
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  // Modes picked but not saved yet, by grant key. A failed save drops its entry, so the row shows the saved value again.
  const [pending, setPending] = useState<Record<string, GrantChangeMode>>({});
  // A failed change shows under its row (key); a failed reset shows at the top (key null).
  const [error, setError] = useState<{ key: string | null; message: string } | null>(null);
  const [resetting, setResetting] = useState(false);
  const [undoing, setUndoing] = useState<string | null>(null);
  const [confirmSelfWriteRow, setConfirmSelfWriteRow] = useState<GrantRow | null>(null);
  // Replies can land out of order: only a reply to a later request replaces the view.
  const requestSeq = useRef(0);
  const appliedSeq = useRef(0);
  const hasTarget = !!remoteTarget || !!projectPath;

  useEffect(() => {
    setView(null);
    setPending({});
    setError(null);
    setLoadFailed(false);
    setConfirmSelfWriteRow(null);
    if (!hasTarget) return;
    let cancelled = false;
    const seq = ++requestSeq.current;
    const grantsReq = remoteTarget
      ? window.clubhouse.annexClient.agentGetGrants(remoteTarget.satelliteId, remoteTarget.projectId, remoteTarget.agentId)
      : window.clubhouse.agent.getGrants(projectPath!, agent.id);
    const toolsReq = remoteTarget
      ? window.clubhouse.annexClient.agentGetGrantTools(remoteTarget.satelliteId)
      : window.clubhouse.agent.getGrantTools();
    Promise.all([grantsReq, toolsReq])
      .then(([next, names]) => {
        if (cancelled || seq < appliedSeq.current) return;
        appliedSeq.current = seq;
        setView(next);
        setTools(names);
      })
      .catch(() => {
        // telemetry-exempt: the page says it couldn't read them and offers Try again
        if (!cancelled) setLoadFailed(true);
      });
    return () => { cancelled = true; };
  }, [hasTarget, projectPath, agent.id, remoteTarget?.satelliteId, remoteTarget?.projectId, remoteTarget?.agentId, refreshKey, loadAttempt]);

  const applyView = (seq: number, next: AgentGrantsView) => {
    if (seq < appliedSeq.current) return;
    appliedSeq.current = seq;
    setView(next);
  };

  const applyChange = async (row: GrantRow, mode: GrantChangeMode) => {
    if (!hasTarget) return;
    const key = grantKey(row);
    setError(null);
    setConfirmSelfWriteRow(null);
    setPending((p) => ({ ...p, [key]: mode }));
    const seq = ++requestSeq.current;
    try {
      const next = remoteTarget
        ? await window.clubhouse.annexClient.agentSetGrant(remoteTarget.satelliteId, remoteTarget.projectId, remoteTarget.agentId, { action: row.action, target: row.target, mode })
        : await window.clubhouse.agent.setGrant(projectPath!, agent.id, { action: row.action, target: row.target, mode });
      applyView(seq, next);
    } catch (err) {
      reportChromeActionFailed('agent_settings_save', err);
      // A later change already answered: this one's failure is old news.
      if (seq >= appliedSeq.current) setError({ key, message: SET_FAILED });
    }
    setPending((p) => {
      if (p[key] !== mode) return p;
      const rest = { ...p };
      delete rest[key];
      return rest;
    });
  };

  const change = (row: GrantRow, mode: GrantChangeMode) => {
    if (row.action === 'grant.self.write' && mode === 'allow' && row.mode !== 'allow') {
      setError(null);
      setConfirmSelfWriteRow(row);
      return;
    }
    void applyChange(row, mode);
  };

  const undoOne = async (historyEntryId: string) => {
    if (!hasTarget) return;
    setError(null);
    setUndoing(historyEntryId);
    const seq = ++requestSeq.current;
    try {
      const next = remoteTarget
        ? await window.clubhouse.annexClient.agentUndoGrantChange(remoteTarget.satelliteId, remoteTarget.projectId, remoteTarget.agentId, historyEntryId)
        : await window.clubhouse.agent.undoGrantChange(projectPath!, agent.id, historyEntryId);
      applyView(seq, next);
    } catch (err) {
      reportChromeActionFailed('agent_settings_save', err);
      if (seq >= appliedSeq.current) setError({ key: null, message: UNDO_FAILED });
    }
    setUndoing(null);
  };

  const undoAllSelfChanges = async (entries: readonly GrantChangeHistoryEntry[]) => {
    if (!hasTarget || entries.length === 0) return;
    setError(null);
    setUndoing('__all__');
    try {
      let latest: AgentGrantsView | null = null;
      for (const entry of entries) {
        const seq = ++requestSeq.current;
        latest = remoteTarget
          ? await window.clubhouse.annexClient.agentUndoGrantChange(remoteTarget.satelliteId, remoteTarget.projectId, remoteTarget.agentId, entry.id)
          : await window.clubhouse.agent.undoGrantChange(projectPath!, agent.id, entry.id);
        applyView(seq, latest);
      }
    } catch (err) {
      reportChromeActionFailed('agent_settings_save', err);
      setError({ key: null, message: UNDO_FAILED });
    }
    setUndoing(null);
  };

  const reset = async () => {
    if (!hasTarget) return;
    setError(null);
    setResetting(true);
    const seq = ++requestSeq.current;
    try {
      const next = remoteTarget
        ? await window.clubhouse.annexClient.agentResetGrants(remoteTarget.satelliteId, remoteTarget.projectId, remoteTarget.agentId)
        : await window.clubhouse.agent.resetGrants(projectPath!, agent.id);
      applyView(seq, next);
      setPending({});
    } catch (err) {
      reportChromeActionFailed('agent_settings_save', err);
      setError({ key: null, message: RESET_FAILED });
    }
    setResetting(false);
  };

  if (!hasTarget) {
    return <p className="mt-3 text-[13px] text-ctp-subtext1" data-testid="agent-grants-unavailable">Couldn't read {agent.name}'s Clubhouse permissions.</p>;
  }

  const intro = (
    <p className="text-xs text-ctp-overlay1 mb-1">
      This is what {agent.name} can do to other agents, projects and the app through Clubhouse, separate from its Access level, which governs its CLI.
      {' '}Connected-agent tools also require a connection and its per-direction tool switch, even when a grant is Allow.
      {' '}It's a guardrail on Clubhouse, not a sandbox, so other programs running as you aren't limited by it.
    </p>
  );

  if (loadFailed) {
    return (
      <div data-testid="agent-grants-settings">
        {intro}
        <p role="alert" className="mt-3 text-[13px] text-ctp-error flex items-center gap-2">
          Couldn't read {agent.name}'s Clubhouse permissions.
          <Button kind="quiet" onClick={() => setLoadAttempt((n) => n + 1)}>Try again</Button>
        </p>
      </div>
    );
  }

  if (!view) {
    return (
      <div data-testid="agent-grants-settings">
        {intro}
        <p className="mt-3 text-[13px] text-ctp-overlay1" data-testid="agent-grants-loading">Loading…</p>
      </div>
    );
  }

  const changed = view.rows.some((r) => r.mode !== r.defaultMode || ((isExplicitDefaultGrantChoice(r) || r.action === 'connection.read') && (r.source === 'user' || r.source === 'dispatcher' || r.source === 'self')));
  const groups = groupGrantRows(view.rows);
  const history = [...(view.history ?? [])].reverse();
  const activeSelfChanges = history.filter((e) => e.by === 'self' && !e.undoneAt);
  const latestSelfEntryByKey = new Map<string, GrantChangeHistoryEntry>();
  for (const entry of activeSelfChanges) {
    const key = grantKey(entry);
    if (!latestSelfEntryByKey.has(key)) latestSelfEntryByKey.set(key, entry);
  }
  const busy = resetting || undoing !== null;

  return (
    <div data-testid="agent-grants-settings">
      {intro}
      {!remoteTarget && <WaitingRequests agentId={agent.id} agentName={agent.name} onAnswered={() => setLoadAttempt((n) => n + 1)} />}
      <div className="flex items-center justify-end gap-3 min-h-[28px]">
        {activeSelfChanges.length > 0 && (
          <Button onClick={() => void undoAllSelfChanges(activeSelfChanges)} disabled={busy} data-testid="agent-grants-undo-all-self">
            Undo all self-changes
          </Button>
        )}
        {changed && (
          <Button onClick={() => void reset()} disabled={busy} data-testid="agent-grants-reset">Reset to defaults</Button>
        )}
      </div>
      {error && error.key === null && <p role="alert" className="mt-1 text-xs text-ctp-error">{error.message}</p>}
      {groups.length === 0 && (
        <p className="mt-3 text-[13px] text-ctp-overlay1" data-testid="agent-grants-empty">{agent.name} has no Clubhouse permissions to show.</p>
      )}
      {groups.map((group) => (
        <section key={group.key} data-testid={`agent-grants-group-${group.key}`} aria-label={group.label}>
          <SectionHeading title={group.label} />
          {!remoteTarget && group.rows[0].target.kind === 'connected' && <AgentConnectionSummary agentId={agent.id} onNavigate={onNavigate} />}
          {group.rows.map((row) => {
            const key = grantKey(row);
            const selfUndoEntry = latestSelfEntryByKey.get(key);
            const confirmSelfAllow = confirmSelfWriteRow && grantKey(confirmSelfWriteRow) === key;
            return (
              <div key={key}>
                <GrantRowField
                  row={row}
                  tools={tools[row.action] ?? []}
                  targetLabel={group.label}
                  coveredBy={widerLabel(view, row.coveredBy)}
                  askedBy={widerLabel(view, row.askedBy)}
                  mode={pending[key] ?? row.mode}
                  disabled={busy}
                  error={error?.key === key ? error.message : undefined}
                  onUndo={selfUndoEntry ? () => void undoOne(selfUndoEntry.id) : undefined}
                  onChange={(mode) => change(row, mode)}
                />
                {confirmSelfAllow && (
                  <div className="mb-2 rounded border border-ctp-warning/40 bg-ctp-warning/10 p-2.5 text-xs text-ctp-text flex flex-col gap-2" role="alert" data-testid="grant-self-write-allow-warning">
                    <p>
                      Setting <strong>Change own permissions</strong> to <strong>Allow</strong> lets {agent.name} raise or lower its own Clubhouse permissions immediately without asking first.
                      Meta-permissions, raising agent deletion, and requests during remote or federated turns still require approval or are blocked. Every change is logged with one-click undo.
                    </p>
                    <div className="flex items-center gap-2">
                      <Button kind="primary" disabled={busy} onClick={() => void applyChange(confirmSelfWriteRow, 'allow')} data-testid="grant-self-write-confirm-allow">
                        Allow self-changes
                      </Button>
                      <Button kind="quiet" disabled={busy} onClick={() => setConfirmSelfWriteRow(null)} data-testid="grant-self-write-cancel-allow">
                        Cancel
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </section>
      ))}
      {history.length > 0 && (
        <section className="mt-4" aria-label="Recent permission changes" data-testid="agent-grants-history">
          <SectionHeading title="Recent permission changes" />
          <ul className="mt-2 flex flex-col gap-2">
            {history.map((entry) => (
              <li key={entry.id} className="rounded border border-surface-0 bg-ctp-mantle/50 px-2.5 py-2 text-xs text-ctp-subtext1 flex items-start justify-between gap-3" data-testid={`agent-grant-history-item-${entry.id}`}>
                <div className="flex flex-col gap-0.5 min-w-0">
                  <div className="text-ctp-text">
                    <span>{GRANT_ACTION_LABELS[entry.action]}</span>
                    {' on '}
                    <span>{grantTargetLabel(entry.target)}</span>
                    {': '}
                    <span>{GRANT_MODE_LABELS[entry.beforeMode]} → {GRANT_MODE_LABELS[entry.afterMode]}</span>
                  </div>
                  <div className="text-ctp-overlay1">
                    {HISTORY_ORIGIN_LABEL[entry.by]}
                    {entry.undoneAt ? ' · Undone' : ''}
                  </div>
                  {entry.reason && <p className="text-ctp-subtext1">Reason: {entry.reason}</p>}
                </div>
                {!entry.undoneAt && entry.by !== 'undo' && (
                  <Button kind="quiet" disabled={busy} onClick={() => void undoOne(entry.id)} data-testid={`agent-grant-history-undo-${entry.id}`}>
                    Undo
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

/** Requests waiting on the user (#2970), above the rows they'd change. */
function WaitingRequests({ agentId, agentName, onAnswered }: { agentId: string; agentName: string; onAnswered: () => void }) {
  const waiting = useGrantRequestStore((s) => Object.values(s.requests).some((r) => r.agentId === agentId));
  if (!waiting) return null;
  return (
    <section aria-label="Waiting for you" data-testid="agent-grants-waiting">
      <SectionHeading title="Waiting for you" />
      <GrantRequestList agentId={agentId} agentName={agentName} onAnswered={onAnswered} />
    </section>
  );
}

/** The heading of the wider row with this key, when there is one (#2971). */
function widerLabel(view: AgentGrantsView | null, key: string | undefined): string | undefined {
  if (!key || !view) return undefined;
  const wider = view.rows.find((r) => grantKey(r) === key);
  return wider ? grantTargetLabel(wider.target) : undefined;
}

export function GrantRowField({ row, targetLabel, coveredBy, askedBy, note, tools, mode, disabled, error, onUndo, onChange }: {
  row: GrantRow;
  targetLabel: string;
  /** A wider row allows this action: this row's own setting would change nothing. */
  coveredBy?: string;
  /** A wider row asks first for this action, so Off here still asks (#4499). */
  askedBy?: string;
  /** Set elsewhere: why, in place of the choices being changeable. */
  note?: string;
  tools?: readonly string[];
  mode: GrantChangeMode;
  disabled: boolean;
  error: string | undefined;
  onUndo?: () => void;
  onChange: (mode: GrantChangeMode) => void;
}) {
  const name = useId();
  const actionLabel = GRANT_ACTION_LABELS[row.action];
  const off = disabled || row.fixed || !!coveredBy || !!note;
  return (
    <div data-testid={`agent-grant-row-${grantKey(row)}`}>
      <Field label={actionLabel} help={SOURCE_LABEL[row.source]}>
        {row.fixed && <span className="text-xs text-ctp-overlay1">Always on</span>}
        {coveredBy && <span className="text-xs text-ctp-overlay1">Allowed by {coveredBy}. Change it there.</span>}
        {askedBy && mode === 'off' && <span className="text-xs text-ctp-overlay1">Still asks first through {askedBy}.</span>}
        {row.action === 'connection.read' && row.followsConnections && mode === row.mode && <span className="text-xs text-ctp-overlay1">Follows Make and remove connections until you set it.</span>}
        {row.action === 'grant.self.write' && mode === 'allow' && (
          <span className="text-xs text-ctp-warning" data-testid="grant-self-write-active-warning">
            Can change its own Clubhouse permissions immediately without asking first (except meta-permissions, raising deletion, and remote/federated turns).
          </span>
        )}
        {note && <span className="text-xs text-ctp-overlay1">{note}</span>}
        <div className="flex items-center gap-3">
          <div role="radiogroup" aria-label={`${actionLabel} (${targetLabel})`} className="flex items-center gap-3">
            {MODES.map((m) => (
              <label
                key={m.mode}
                className={`flex items-center gap-1.5 text-xs ${off ? 'text-ctp-overlay0 cursor-not-allowed' : 'text-ctp-subtext1 cursor-pointer'}`}
              >
                <input
                  type="radio"
                  name={name}
                  value={m.mode}
                  checked={mode === m.mode}
                  disabled={off}
                  onClick={() => { if (row.action === 'connection.read' && m.mode === mode) onChange(m.mode); }}
                  onChange={() => onChange(m.mode)}
                  className="w-3.5 h-3.5 accent-ctp-accent shrink-0 disabled:cursor-not-allowed"
                />
                {m.label}
              </label>
            ))}
          </div>
          {onUndo && (
            <Button kind="quiet" disabled={disabled} onClick={onUndo} data-testid={`agent-grant-row-undo-${grantKey(row)}`}>
              Undo
            </Button>
          )}
        </div>
      </Field>
      {tools && (
        <details className="pb-2 text-xs text-ctp-overlay1">
          <summary className="cursor-pointer">MCP tools</summary>
          {tools.length > 0 ? (
            <>
              <p className="mt-1">Connection tool names include a target-specific prefix. Tools can require other permissions too.</p>
              <ul className="mt-1 space-y-0.5">
                {tools.map((tool) => <li key={tool}><code>{tool}</code></li>)}
              </ul>
            </>
          ) : <p className="mt-1">No registered MCP tools use this permission.</p>}
        </details>
      )}
      {error && <p role="alert" className="pb-1.5 text-xs text-ctp-error">{error}</p>}
    </div>
  );
}
