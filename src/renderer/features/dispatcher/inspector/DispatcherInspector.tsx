import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { DispatcherRole } from '../../../../shared/dispatcher-behavior';
import type {
  InspectorControllerHelper, InspectorFile, InspectorHelpersAndScribes, InspectorInstructionFile, InspectorInstructions,
  InspectorMemoryAccess, InspectorMemoryAccessEntry, InspectorMemoryIndex, InspectorMemoryPage, InspectorRoleSession,
  InspectorScribeDetail, InspectorScribeSummary, InspectorSkill, InspectorSkills,
} from '../../../../shared/dispatcher-inspector';
import { dispatcherRoleDisplayName } from '../../../../shared/dispatcher-name';
import { Button } from '../../../components/Button';
import { useOrchestratorStore } from '../../../stores/orchestratorStore';
import { CopyButton, formatWhen } from '../../agents/chat/MessageBlocks';
import { openDispatcher } from '../dispatcherNav';
import {
  formatExpiryCountdown, formatHelperStatus, formatModelBadge, formatScribeSpend, formatScribeStatus,
} from '../debug-format';
import {
  fileErrorText, formatBytes, requestErrorText, sessionMarks, sessionMarkText, sessionSince,
} from './inspector-text';

/**
 * The Dispatcher's Inspect tab (#3912): what it works from, read-only. Its
 * instruction files for each role and CLI, its skills, and its memory with
 * the pages read or written this session marked. Everything comes from main
 * (window.clubhouse.dispatcher.inspector), which refuses unless Dispatcher
 * debug is on; the tab only exists while it is.
 *
 * Content is shown in full and can be copied. It is never logged: a failure
 * shows here, by its code, and nowhere else.
 */

/** Characters drawn before "Show all"; Copy always takes the whole text. */
export const SHOWN_CHARS = 20_000;

const ROLES: readonly DispatcherRole[] = ['work', 'chat'];

type Loaded<T> = { state: 'loading' } | { state: 'ok'; value: T } | { state: 'error'; message: string };

function useLoad<T>(load: () => Promise<T>, generation: number): Loaded<T> {
  const [result, setResult] = useState<Loaded<T>>({ state: 'loading' });
  const loader = useRef(load);
  loader.current = load;
  useEffect(() => {
    let live = true;
    setResult((prev) => (prev.state === 'ok' ? prev : { state: 'loading' }));
    loader.current().then(
      (value) => { if (live) setResult({ state: 'ok', value }); },
      (err: unknown) => { if (live) setResult({ state: 'error', message: requestErrorText(err) }); },
    );
    return () => { live = false; };
  }, [generation]);
  return result;
}

function useProviderName(): (id: string | null) => string {
  const all = useOrchestratorStore((s) => s.allOrchestrators);
  return useCallback((id) => (id ? all.find((o) => o.id === id)?.displayName ?? id : ''), [all]);
}

export function DispatcherInspector() {
  const [generation, setGeneration] = useState(0);
  const api = window.clubhouse.dispatcher.inspector;
  const instructions = useLoad(() => api.instructions(), generation);
  const skills = useLoad(() => api.skills(), generation);
  const index = useLoad(() => api.memoryIndex(), generation);
  const access = useLoad(() => api.memoryAccess(), generation);
  const helpersAndScribes = useLoad(() => api.helpers(), generation);

  return (
    <div className="h-full overflow-y-auto bg-ctp-base" data-testid="dispatcher-inspector">
      <div className="max-w-4xl mx-auto px-7 py-4 flex flex-col gap-6">
        <div className="flex items-start justify-between gap-4">
          <p className="text-xs text-ctp-overlay1">
            What the Dispatcher works from on this computer. Read only. Shown here and nowhere else.
          </p>
          <Button onClick={() => setGeneration((g) => g + 1)} data-testid="inspector-refresh">Refresh</Button>
        </div>
        <Section title="Instructions" loaded={instructions} testId="inspector-instructions">
          {(value) => <InstructionsSection value={value} />}
        </Section>
        <Section title="Skills" loaded={skills} testId="inspector-skills">
          {(value) => <SkillsSection value={value} />}
        </Section>
        <MemorySection index={index} access={access} />
        <Section title="Helpers & Scribes" loaded={helpersAndScribes} testId="inspector-helpers-scribes">
          {(value) => <HelpersAndScribesSection value={value} />}
        </Section>
      </div>
    </div>
  );
}

function Section<T>({ title, loaded, testId, children }: { title: string; loaded: Loaded<T>; testId: string; children: (value: T) => ReactNode }) {
  return (
    <section data-testid={testId} aria-label={title}>
      <h3 className="text-sm font-medium text-ctp-text mb-2">{title}</h3>
      <LoadedBody loaded={loaded}>{children}</LoadedBody>
    </section>
  );
}

function LoadedBody<T>({ loaded, children }: { loaded: Loaded<T>; children: (value: T) => ReactNode }) {
  if (loaded.state === 'loading') return <p className="text-xs text-ctp-overlay1" role="status">Loading</p>;
  if (loaded.state === 'error') return <p className="text-xs text-ctp-error" role="alert" data-testid="inspector-section-error">{loaded.message}</p>;
  return <>{children(loaded.value)}</>;
}

// ── Instructions ──────────────────────────────────────────────────────────

function roleSentence(role: DispatcherRole, session: InspectorRoleSession, name: (id: string | null) => string): string {
  const who = `The ${dispatcherRoleDisplayName(role, 'Dispatcher chat')}`;
  if (!session.saved && !session.running) return `${who} hasn’t been created yet.`;
  if (!session.running) return `${who} isn’t running. Its next start uses ${name(session.saved)}.`;
  const since = session.startedAt !== null ? `, this session since ${formatWhen(session.startedAt)}` : '';
  const pending = session.saved && session.saved !== session.running ? ` It moves to ${name(session.saved)} at its next start.` : '';
  return `${who} runs on ${name(session.running)}${since}.${pending}`;
}

function fileFlags(file: InspectorInstructionFile): string {
  const parts: string[] = [];
  if (file.active) parts.push('Active');
  if (file.running) parts.push('the running session started with it');
  if (file.saved && !file.running) parts.push('the next start writes it');
  return parts.length ? parts.join(', ') : 'Inactive';
}

function InstructionsSection({ value }: { value: InspectorInstructions }) {
  const name = useProviderName();
  return (
    <div className="flex flex-col gap-4">
      {ROLES.map((role) => {
        const session = value.sessions[role];
        const files = value.files.filter((f) => f.role === role);
        return (
          <div key={role} data-testid={`inspector-role-${role}`}>
            <p className="text-xs text-ctp-subtext0 mb-1" data-testid={`inspector-role-${role}-session`}>{roleSentence(role, session, name)}</p>
            <ul className="border-t border-surface-0">
              {files.map((file) => (
                <InstructionRow key={file.provider} file={file} providerName={name(file.provider)} startedAt={session.startedAt} />
              ))}
            </ul>
          </div>
        );
      })}
    </div>
  );
}

function InstructionRow({ file, providerName, startedAt }: { file: InspectorInstructionFile; providerName: string; startedAt: number | null }) {
  const after = file.running && startedAt !== null && file.mtimeMs !== undefined && file.mtimeMs > startedAt;
  return (
    <FileRow
      testId={`inspector-file-${file.role}-${file.provider}`}
      title={providerName}
      emphasis={file.active}
      lines={[
        fileFlags(file),
        file.path,
        file.exists && !file.error && file.size !== undefined && file.mtimeMs !== undefined
          ? `${formatBytes(file.size)}, last written ${formatWhen(file.mtimeMs)}${after ? ', after this session started' : ''}`
          : null,
      ]}
      file={file}
      missingText="Not written."
      copyLabel={`Copy ${providerName} instructions`}
    />
  );
}

// ── Shared file row ───────────────────────────────────────────────────────

function FileRow({ testId, title, emphasis, lines, file, missingText, copyLabel, load }: {
  testId: string;
  title: string;
  emphasis?: boolean;
  lines: Array<string | null>;
  /** The file as listed, content included when the listing carries it. */
  file: Pick<InspectorFile, 'exists' | 'error' | 'content' | 'truncated' | 'size'>;
  missingText: string;
  copyLabel: string;
  /** Fetches the content when the row is opened, for listings without it. */
  load?: () => Promise<InspectorFile>;
}) {
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState<Loaded<InspectorFile> | null>(null);
  const canOpen = file.exists && !file.error;
  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next && load && !loaded) {
      setLoaded({ state: 'loading' });
      load().then(
        (value) => setLoaded({ state: 'ok', value }),
        (err: unknown) => setLoaded({ state: 'error', message: requestErrorText(err) }),
      );
    }
  };
  const shown: Loaded<InspectorFile> = load ? loaded ?? { state: 'loading' } : { state: 'ok', value: file as InspectorFile };
  return (
    <li className={`border-b border-surface-0 py-2 ${emphasis ? 'text-ctp-text' : 'text-ctp-subtext0'}`} data-testid={testId}>
      <div className="flex items-start gap-3">
        <div className="flex-1 min-w-0 text-xs">
          <p className={`text-sm ${emphasis ? 'font-medium' : ''}`}>{title}</p>
          {lines.filter((l): l is string => !!l).map((line, i) => (
            <p key={i} className="text-ctp-overlay1 break-all select-text">{line}</p>
          ))}
          {!file.exists && !file.error && <p className="text-ctp-overlay1">{missingText}</p>}
          {file.error && <p className="text-ctp-error" data-testid={`${testId}-error`}>{fileErrorText(file.error)}</p>}
        </div>
        {canOpen && (
          <button type="button" className="flex-shrink-0 h-6 px-1.5 text-[11.5px] text-ctp-overlay1 hover:text-ctp-text rounded" aria-expanded={open} onClick={toggle} data-testid={`${testId}-toggle`}>
            {open ? 'Hide' : 'Show'}
          </button>
        )}
      </div>
      {open && (
        <LoadedBody loaded={shown}>
          {(value) => (value.error
            ? <p className="text-xs text-ctp-error">{fileErrorText(value.error)}</p>
            : <ContentBlock text={value.content ?? ''} cut={!!value.truncated} size={value.size} copyLabel={copyLabel} testId={`${testId}-content`} />)}
        </LoadedBody>
      )}
    </li>
  );
}

/** Text shown up to SHOWN_CHARS until asked for all of it, with Copy for the whole text. */
export function ContentBlock({ text, cut, size, copyLabel, testId }: { text: string; cut?: boolean; size?: number; copyLabel: string; testId: string }) {
  const [all, setAll] = useState(false);
  const long = text.length > SHOWN_CHARS;
  const shown = long && !all ? text.slice(0, SHOWN_CHARS) : text;
  return (
    <div className="mt-2" data-testid={testId}>
      <div className="flex items-center gap-2 text-xs text-ctp-overlay1">
        <CopyButton text={() => text} label={copyLabel} />
        {long && !all && (
          <button type="button" className="h-6 px-1.5 text-[11.5px] hover:text-ctp-text rounded" onClick={() => setAll(true)} data-testid={`${testId}-all`}>
            Show all {text.length.toLocaleString()} characters
          </button>
        )}
        {cut && <span>Cut at the inspector’s read limit{size !== undefined ? `. The file is ${formatBytes(size)}.` : '.'}</span>}
      </div>
      <pre className="mt-1 max-h-96 overflow-auto whitespace-pre-wrap break-words font-mono text-xs text-ctp-text bg-surface-0 rounded p-2 select-text">{shown}</pre>
    </div>
  );
}

// ── Skills ────────────────────────────────────────────────────────────────

function SkillsSection({ value }: { value: InspectorSkills }) {
  const api = window.clubhouse.dispatcher.inspector;
  return (
    <div className="flex flex-col gap-3">
      {ROLES.map((role) => {
        const skills = value.skills.filter((s) => s.role === role);
        const error = value.errors?.[role];
        return (
          <div key={role} data-testid={`inspector-skills-${role}`}>
            <p className="text-xs text-ctp-subtext0 mb-1">{dispatcherRoleDisplayName(role, 'Dispatcher chat')}</p>
            {error && <p className="text-xs text-ctp-error" data-testid={`inspector-skills-${role}-error`}>{fileErrorText(error)}</p>}
            {!error && skills.length === 0 && <p className="text-xs text-ctp-overlay1">No skills installed.</p>}
            {skills.length > 0 && (
              <ul className="border-t border-surface-0">
                {skills.map((skill) => <SkillRow key={skill.name} skill={skill} load={() => api.skill(role, skill.name)} />)}
              </ul>
            )}
          </div>
        );
      })}
      {value.truncated && <p className="text-xs text-ctp-overlay1">More skills are installed than are listed here.</p>}
    </div>
  );
}

function SkillRow({ skill, load }: { skill: InspectorSkill; load: () => Promise<InspectorFile> }) {
  return (
    <FileRow
      testId={`inspector-skill-${skill.role}-${skill.name}`}
      title={skill.name}
      lines={[
        skill.managed ? 'Installed by Clubhouse' : 'Not installed by Clubhouse',
        skill.path,
        skill.size !== undefined && skill.mtimeMs !== undefined ? `${formatBytes(skill.size)}, last written ${formatWhen(skill.mtimeMs)}` : null,
      ]}
      file={{ exists: true, error: skill.error }}
      missingText=""
      copyLabel={`Copy skill ${skill.name}`}
      load={load}
    />
  );
}

// ── Memory ────────────────────────────────────────────────────────────────

function MemorySection({ index, access }: { index: Loaded<InspectorMemoryIndex>; access: Loaded<InspectorMemoryAccess> }) {
  const record = access.state === 'ok' ? access.value : null;
  const since = sessionSince(record?.sessions);
  const byPage = useMemo(() => new Map((record?.entries ?? []).map((e) => [e.page, e])), [record]);
  return (
    <section data-testid="inspector-memory" aria-label="Memory">
      <h3 className="text-sm font-medium text-ctp-text mb-2">Memory</h3>
      <p className="text-xs text-ctp-subtext0 mb-2" data-testid="inspector-session-label">
        {access.state === 'loading' ? 'Loading the access record' : access.state === 'error' ? null
          : since !== null ? `This session since ${formatWhen(since)}.` : 'The Dispatcher isn’t running, so no page is marked as read or written this session.'}
      </p>
      {access.state === 'error' && <p className="text-xs text-ctp-error mb-2" role="alert" data-testid="inspector-access-error">{access.message}</p>}
      {record?.error && <p className="text-xs text-ctp-error mb-2" data-testid="inspector-access-error">{fileErrorText(record.error)}</p>}
      <LoadedBody loaded={index}>
        {(value) => <MemoryBody index={value} byPage={byPage} since={since} accessTruncated={!!record?.truncated} />}
      </LoadedBody>
    </section>
  );
}

function MemoryBody({ index, byPage, since, accessTruncated }: {
  index: InspectorMemoryIndex;
  byPage: Map<string, InspectorMemoryAccessEntry>;
  since: number | null;
  accessTruncated: boolean;
}) {
  if (!index.exists) return <p className="text-xs text-ctp-overlay1">There is no memory yet.</p>;
  const session = index.pages.filter((p) => sessionMarkText(sessionMarks(byPage.get(p.page), since)) !== null);
  return (
    <div className="flex flex-col gap-4">
      <div data-testid="inspector-memory-index">
        <p className="text-xs text-ctp-subtext0">memory/index.md</p>
        {index.indexExists
          ? <ContentBlock text={index.text} cut={index.truncated} copyLabel="Copy the memory index" testId="inspector-memory-index-content" />
          : <p className="text-xs text-ctp-overlay1">There is no index yet.</p>}
      </div>
      {since !== null && (
        <div data-testid="inspector-memory-session">
          <p className="text-xs text-ctp-subtext0 mb-1">Read or written this session</p>
          {session.length === 0
            ? <p className="text-xs text-ctp-overlay1">None yet.</p>
            : <ul className="border-t border-surface-0">{session.map((p) => <PageRow key={p.page} page={p.page} size={p.size} mtimeMs={p.mtimeMs} entry={byPage.get(p.page)} since={since} listId="session" />)}</ul>}
        </div>
      )}
      <div data-testid="inspector-memory-pages">
        <p className="text-xs text-ctp-subtext0 mb-1">All pages</p>
        {index.pages.length === 0
          ? <p className="text-xs text-ctp-overlay1">No pages yet.</p>
          : <ul className="border-t border-surface-0">{index.pages.map((p) => <PageRow key={p.page} page={p.page} size={p.size} mtimeMs={p.mtimeMs} entry={byPage.get(p.page)} since={since} listId="all" />)}</ul>}
        {index.pagesTruncated && <p className="text-xs text-ctp-overlay1 mt-1">There are more pages than the list holds.</p>}
        {accessTruncated && <p className="text-xs text-ctp-overlay1 mt-1">Only the most recent pages in the access record are shown with their reads and writes.</p>}
      </div>
    </div>
  );
}

function accessLine(entry: InspectorMemoryAccessEntry | undefined): string | null {
  if (!entry) return null;
  const parts = [
    entry.lastRead !== undefined ? `last read ${formatWhen(entry.lastRead)}` : 'never read',
    entry.lastWrite !== undefined ? `last written ${formatWhen(entry.lastWrite)}${entry.lastWriter ? ` by ${entry.lastWriter}` : ''}` : null,
    `${entry.reads} ${entry.reads === 1 ? 'read' : 'reads'}, ${entry.writes} ${entry.writes === 1 ? 'write' : 'writes'}`,
  ].filter(Boolean);
  const text = parts.join(', ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function PageRow({ page, size, mtimeMs, entry, since, listId }: {
  page: string;
  size?: number;
  mtimeMs?: number;
  entry: InspectorMemoryAccessEntry | undefined;
  since: number | null;
  listId: string;
}) {
  const mark = sessionMarkText(sessionMarks(entry, since));
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState<Loaded<InspectorMemoryPage> | null>(null);
  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next && !loaded) {
      setLoaded({ state: 'loading' });
      window.clubhouse.dispatcher.inspector.memoryPage(page).then(
        (value) => setLoaded({ state: 'ok', value }),
        (err: unknown) => setLoaded({ state: 'error', message: requestErrorText(err) }),
      );
    }
  };
  const testId = `inspector-page-${listId}-${page}`;
  return (
    <li className={`border-b border-surface-0 py-2 ${mark ? 'bg-surface-0 -mx-2 px-2 rounded' : ''}`} data-testid={testId} data-session={mark ? 'true' : 'false'}>
      <div className="flex items-start gap-3">
        <div className="flex-1 min-w-0 text-xs">
          <p className="text-sm text-ctp-text break-all">{page}</p>
          {mark && <p className="text-ctp-text font-medium" data-testid={`${testId}-mark`}>{mark}</p>}
          {size !== undefined && mtimeMs !== undefined && <p className="text-ctp-overlay1">{formatBytes(size)}, changed {formatWhen(mtimeMs)}</p>}
          {accessLine(entry) && <p className="text-ctp-overlay1">{accessLine(entry)}</p>}
        </div>
        <button type="button" className="flex-shrink-0 h-6 px-1.5 text-[11.5px] text-ctp-overlay1 hover:text-ctp-text rounded" aria-expanded={open} onClick={toggle} data-testid={`${testId}-toggle`}>
          {open ? 'Hide' : 'Show'}
        </button>
      </div>
      {open && loaded && (
        <LoadedBody loaded={loaded}>
          {(value) => (
            <>
              {(value.created || value.updated) && (
                <p className="text-xs text-ctp-overlay1 mt-1" data-testid={`${testId}-dates`}>
                  {[value.created ? `Created ${value.created}` : null, value.updated ? `updated ${value.updated}` : null].filter(Boolean).join(', ')}
                </p>
              )}
              <ContentBlock text={value.text} cut={value.truncated} size={value.size} copyLabel={`Copy ${page}`} testId={`${testId}-content`} />
            </>
          )}
        </LoadedBody>
      )}
    </li>
  );
}

// ── Helpers & Scribes (#4757) ─────────────────────────────────────────────

function HelpersAndScribesSection({ value }: { value: InspectorHelpersAndScribes }) {
  const providerName = useProviderName();
  return (
    <div className="flex flex-col gap-4">
      <div data-testid="inspector-controller-helpers">
        <p className="text-xs text-ctp-subtext0 mb-1">Controller helpers</p>
        {value.helpers.length === 0 ? (
          <p className="text-xs text-ctp-overlay1">No controller helpers yet.</p>
        ) : (
          <ul className="border-t border-surface-0">
            {value.helpers.map((helper) => (
              <InspectorHelperRow key={helper.agentId} helper={helper} providerName={providerName} />
            ))}
          </ul>
        )}
        {value.helpersTruncated && (
          <p className="text-xs text-ctp-overlay1 mt-1">More controller helpers exist than are listed here.</p>
        )}
      </div>

      <div data-testid="inspector-scribes">
        <p className="text-xs text-ctp-subtext0 mb-1">Scribes</p>
        {value.scribes.length === 0 ? (
          <p className="text-xs text-ctp-overlay1">No scribes yet.</p>
        ) : (
          <ul className="border-t border-surface-0">
            {value.scribes.map((scribe) => (
              <InspectorScribeRow key={scribe.scribeId} scribe={scribe} providerName={providerName} />
            ))}
          </ul>
        )}
        {value.scribesTruncated && (
          <p className="text-xs text-ctp-overlay1 mt-1">More scribes exist than are listed here.</p>
        )}
      </div>
    </div>
  );
}

function InspectorHelperRow({ helper, providerName }: { helper: InspectorControllerHelper; providerName: (id: string | null) => string }) {
  const testId = `inspector-helper-${helper.agentId}`;
  const modelBadge = formatModelBadge(helper.provider, helper.model, helper.effort, providerName);
  const createdMs = Date.parse(helper.createdAt);
  const disposedMs = helper.disposedAt ? Date.parse(helper.disposedAt) : Number.NaN;
  const metaParts = [
    'Helper',
    formatHelperStatus(helper.status),
    modelBadge,
  ].filter((p): p is string => !!p);
  const timeParts = [
    Number.isFinite(createdMs) ? `Created ${formatWhen(createdMs)}` : null,
    Number.isFinite(disposedMs) ? `disposed ${formatWhen(disposedMs)}` : null,
  ].filter((p): p is string => !!p);

  return (
    <li className={`border-b border-surface-0 py-2 ${helper.status === 'running' ? 'text-ctp-text' : 'text-ctp-subtext0'}`} data-testid={testId}>
      <div className="flex items-start gap-3">
        <div className="flex-1 min-w-0 text-xs">
          <p className={`text-sm ${helper.status === 'running' ? 'font-medium' : ''}`}>{helper.name}</p>
          <p className="text-ctp-overlay1">{metaParts.join(', ')}</p>
          {helper.targetProjectPath && <p className="text-ctp-overlay1 break-all select-text">{helper.targetProjectPath}</p>}
          {timeParts.length > 0 && <p className="text-ctp-overlay1">{timeParts.join(', ')}</p>}
        </div>
        <button
          type="button"
          className="flex-shrink-0 h-6 px-1.5 text-[11.5px] text-ctp-overlay1 hover:text-ctp-text rounded"
          onClick={() => openDispatcher({ debugTarget: { kind: 'helper', agentId: helper.agentId } })}
          data-testid={`${testId}-open`}
        >
          Open stream
        </button>
      </div>
    </li>
  );
}

function InspectorScribeRow({ scribe, providerName }: { scribe: InspectorScribeSummary; providerName: (id: string | null) => string }) {
  const testId = `inspector-scribe-${scribe.scribeId}`;
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState<Loaded<InspectorScribeDetail> | null>(null);
  const modelBadge = formatModelBadge(scribe.provider, scribe.model, scribe.effort, providerName);
  const expiry = formatExpiryCountdown(scribe.expiresAt);
  const statusParts = [
    'Scribe',
    formatScribeStatus(scribe.status, scribe.running),
    modelBadge,
    expiry,
  ].filter((p): p is string => !!p);

  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next && !loaded) {
      setLoaded({ state: 'loading' });
      window.clubhouse.dispatcher.inspector.scribeDetail(scribe.scribeId).then(
        (value) => setLoaded({ state: 'ok', value }),
        (err: unknown) => setLoaded({ state: 'error', message: requestErrorText(err) }),
      );
    }
  };

  const emphasis = scribe.running || scribe.status === 'active';
  return (
    <li className={`border-b border-surface-0 py-2 ${emphasis ? 'text-ctp-text' : 'text-ctp-subtext0'}`} data-testid={testId}>
      <div className="flex items-start gap-3">
        <div className="flex-1 min-w-0 text-xs">
          <p className={`text-sm ${emphasis ? 'font-medium' : ''}`}>{scribe.title}</p>
          <p className="text-ctp-overlay1">{statusParts.join(', ')}</p>
          <p className="text-ctp-overlay1">
            {[
              `Cursor ${scribe.cursor}`,
              scribe.rawEventCount !== undefined ? `${scribe.rawEventCount} raw ${scribe.rawEventCount === 1 ? 'event' : 'events'}` : null,
              scribe.episodeCount !== undefined ? `${scribe.episodeCount} ${scribe.episodeCount === 1 ? 'episode' : 'episodes'}` : null,
              scribe.episodeCount === undefined && scribe.lastPass > 0 ? `${scribe.lastPass} ${scribe.lastPass === 1 ? 'pass' : 'passes'}` : null,
              `${scribe.openFindingsCount} open ${scribe.openFindingsCount === 1 ? 'finding' : 'findings'}`,
            ].filter((p): p is string => !!p).join(', ')}
          </p>
          <p className="text-ctp-overlay1">Spend {formatScribeSpend(scribe.spend)}</p>
        </div>
        <div className="flex items-center gap-1 flex-shrink-0">
          <button
            type="button"
            className="h-6 px-1.5 text-[11.5px] text-ctp-overlay1 hover:text-ctp-text rounded"
            onClick={() => openDispatcher({ debugTarget: { kind: 'scribe', scribeId: scribe.scribeId, agentId: scribe.latestHelperAgentId } })}
            data-testid={`${testId}-open`}
          >
            Open stream
          </button>
          <button
            type="button"
            className="h-6 px-1.5 text-[11.5px] text-ctp-overlay1 hover:text-ctp-text rounded"
            aria-expanded={open}
            onClick={toggle}
            data-testid={`${testId}-toggle`}
          >
            {open ? 'Hide' : 'Show'}
          </button>
        </div>
      </div>
      {open && loaded && (
        <LoadedBody loaded={loaded}>
          {(detail) => (
            <div className="mt-2 flex flex-col gap-2 text-xs text-ctp-overlay1" data-testid={`${testId}-detail`}>
              {(detail.scribe.rawEventCount !== undefined || detail.scribe.episodeCount !== undefined) && (
                <p>
                  {[
                    detail.scribe.rawEventCount !== undefined ? `${detail.scribe.rawEventCount} raw ${detail.scribe.rawEventCount === 1 ? 'event' : 'events'}` : null,
                    detail.scribe.episodeCount !== undefined ? `${detail.scribe.episodeCount} ${detail.scribe.episodeCount === 1 ? 'episode' : 'episodes'}` : null,
                  ].filter((p): p is string => !!p).join(', ')}
                </p>
              )}
              <div>
                <p className="text-ctp-subtext0 font-medium">Active brief</p>
                <p className="whitespace-pre-wrap break-words text-ctp-text select-text">
                  {detail.scribe.brief ?? 'No brief recorded.'}
                </p>
              </div>
              <div>
                <p className="text-ctp-subtext0 font-medium">Working notes</p>
                {detail.scribe.workingNotes ? (
                  <pre className="mt-0.5 whitespace-pre-wrap break-words font-mono text-xs text-ctp-text bg-surface-0 rounded p-2 select-text">
                    {detail.scribe.workingNotes}
                  </pre>
                ) : (
                  <p>No working notes yet.</p>
                )}
              </div>
              <div>
                <p className="text-ctp-subtext0 font-medium">Recent episodes</p>
                {detail.recentEpisodes.length === 0 ? (
                  <p>No episodes recorded yet.</p>
                ) : (
                  <ul className="mt-0.5 border-t border-surface-0">
                    {detail.recentEpisodes.map((ep) => (
                      <li key={ep.id} className="border-b border-surface-0 py-1">
                        <p className="text-ctp-subtext0">Pass {ep.pass}, {formatWhen(ep.ts)}, cursor {ep.cursorFrom} to {ep.cursorTo}</p>
                        <p className="text-ctp-text whitespace-pre-wrap break-words select-text">{ep.summary}</p>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          )}
        </LoadedBody>
      )}
    </li>
  );
}
