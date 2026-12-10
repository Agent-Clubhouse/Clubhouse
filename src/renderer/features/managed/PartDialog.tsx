import { ManagedMcpEditor, parseArgs, parseEnvVars } from './ManagedMcpEditor';
export { parseArgs, parseEnvVars } from './ManagedMcpEditor';
import { InstructionEditor } from './InstructionEditor';
import { useEffect, useRef, useState } from 'react';
import { Modal } from '../../components/Modal';
import { Button } from '../../components/Button';
import { inputClass, textareaClass } from '../agents/agentSettingsUi';
import type { ManagedPart, ManagedPartConsumer, ManagedPartContent, ManagedPartKind, ManagedPartSummary, ManagedSkillContent } from '../../../shared/managed-agents-types';
import { ImpactDialog, needsImpactDialog } from './ImpactDialog';
import { errorText, isStale, ManagedUiError, managed, partKindLabel, unwrap } from './managedApi';
import { WildcardBar } from './parts-ui';
import { noteRunningLeftAlone, restartAfterSave } from './restart';
import { StaleEditDialog } from './StaleEditDialog';
import { copyFailureText, createFailureText, partialCopyText, saveFailureText, type PartVersion } from './partWriteOutcome';
import { planSkillImport, SKILL_ENTRYPOINT, skillPathError } from '../../../shared/skill-paths';

type SkillFile = ManagedSkillContent['files'][number];

/** The version an edit started from. */
interface Opened { revision: number; name: string; description: string }

const TEXT_EXT = /\.(md|markdown|txt|json|ya?ml|toml|sh|zsh|bash|py|js|mjs|cjs|ts|tsx|jsx|rb|go|rs|java|kt|swift|c|h|cpp|css|html|xml|csv|ini|cfg|env\.example)$/i;

/** Only when main can't read the file's mode (Windows, or no path): a script is guessed by its name. */
const SCRIPT_EXT = /\.(sh|zsh|bash|py)$/i;

/**
 * A dropped or picked file as a skill file. `executable` is the file's real
 * executable bit, read by main from its mode (D96); null means it can't be
 * told, and then a script name is the guess.
 */
export async function readFileAsSkillFile(file: File, relPath: string, executable: boolean | null): Promise<SkillFile> {
  const buf = new Uint8Array(await file.arrayBuffer());
  const looksText = TEXT_EXT.test(relPath) || !buf.subarray(0, 4096).includes(0);
  const exec = executable ?? (looksText && SCRIPT_EXT.test(relPath));
  if (looksText) {
    const content = new TextDecoder('utf-8', { fatal: false }).decode(buf);
    return { path: relPath, content, ...(exec && { executable: true }) };
  }
  let binary = '';
  for (let i = 0; i < buf.length; i++) binary += String.fromCharCode(buf[i]);
  return { path: relPath, content: btoa(binary), encoding: 'base64', ...(exec && { executable: true }) };
}

/** Each file's executable bit from main, or null for all when it can't be read. */
async function executableBitsOf(files: File[]): Promise<Array<boolean | null>> {
  try {
    const bits = await unwrap(managed().executableBits(files));
    return files.map((_f, i): boolean | null => bits[i] ?? null);
  } catch {
    // telemetry-exempt: falls back to the name guess for every file
    return files.map((): null => null);
  }
}

/** Walk a dropped folder (webkitGetAsEntry) into relative file paths. */
async function filesFromEntry(entry: FileSystemEntry, prefix = ''): Promise<Array<{ file: File; path: string }>> {
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
    return [{ file, path: prefix + entry.name }];
  }
  const reader = (entry as FileSystemDirectoryEntry).createReader();
  const children: FileSystemEntry[] = [];
  for (;;) {
    const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
    if (batch.length === 0) break;
    children.push(...batch);
  }
  const out: Array<{ file: File; path: string }> = [];
  for (const child of children) out.push(...await filesFromEntry(child, `${prefix}${entry.name}/`));
  return out;
}

function blankContent(kind: ManagedPartKind): ManagedPartContent {
  if (kind === 'block') return { kind, content: '' };
  if (kind === 'skill') return { kind, skillName: '', files: [{ path: 'SKILL.md', content: '' }] };
  return { kind, serverKey: '', transport: 'stdio', command: '', args: [], envVars: [] };
}

/** Compare field values, not whether an optional default was explicitly stored. */
function draftSnapshot(name: string, description: string, content: ManagedPartContent, argsText: string, envText: string): string {
  const fields = content.kind === 'block' ? content.content
    : content.kind === 'skill' ? [
      content.skillName,
      content.files.map((file) => [file.path, file.content, file.encoding ?? 'utf8', !!file.executable]),
    ]
      : [content.serverKey, content.transport, content.command ?? '', content.url ?? '', content.args ?? [], content.envVars ?? [], content.env];
  return JSON.stringify([name, description, content.kind, fields, argsText, envText]);
}

/**
 * Create or edit a block, skill or MCP server (#2894, #2895). Created here,
 * it's saved to the library and `onCreated` adds it to the agent. Editing a
 * part others use asks first (#2897).
 */
export function PartDialog({ open, kind, editId, agentName, wildcardValues, onClose, onCreated }: {
  open: boolean;
  kind: ManagedPartKind;
  /** Edit this part instead of creating one. */
  editId?: string;
  agentName?: string;
  wildcardValues?: Partial<Record<string, string>>;
  onClose: () => void;
  onCreated?: (part: ManagedPartSummary) => void;
}) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [content, setContent] = useState<ManagedPartContent>(() => blankContent(kind));
  // What the editor opened: the save is refused as stale if any of it changed since (D92).
  const [opened, setOpened] = useState<Opened>({ revision: 0, name: '', description: '' });
  const [usedBy, setUsedBy] = useState<ManagedPartConsumer[]>([]);
  const [templates, setTemplates] = useState<Array<{ id: string; name: string }>>([]);
  // Saving found a newer version (#2897): theirs, and the restarts the person had ticked.
  const [stale, setStale] = useState<{ theirs: ManagedPart; restart: ManagedPartConsumer[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [impact, setImpact] = useState(false);
  // MCP arguments and variable names as typed: parsed on save, so a trailing
  // new line or comma isn't swallowed while the person is still typing.
  const [argsText, setArgsText] = useState('');
  const [envText, setEnvText] = useState('');
  const [initialDraft, setInitialDraft] = useState(() => draftSnapshot('', '', blankContent(kind), '', ''));
  // Files that couldn't be added or renamed, and why (#3247). Nothing is overwritten.
  const [fileError, setFileError] = useState<string | null>(null);
  // The supporting file being renamed or moved, and the path typed for it.
  const [renaming, setRenaming] = useState<{ from: string; to: string } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  // The library copy a Save as copy already made, so a retry after its update was rejected finishes that copy instead of forking another.
  const madeCopy = useRef<{ source: string; copy: ManagedPartSummary } | null>(null);
  // The part whose read has loaded (#5427): until it is the part being edited, no fields and no Save.
  const [loadedId, setLoadedId] = useState<string | null>(null);
  // Why that read failed, shown with Retry and Close; and a Retry's count, which reads it again.
  const [readError, setReadError] = useState<string | null>(null);
  const [readTry, setReadTry] = useState(0);
  // What the dialog shows now, so an answer for an earlier part or a closed dialog is dropped.
  const live = useRef({ open, editId });
  live.current = { open, editId };

  useEffect(() => {
    madeCopy.current = null;
    if (!open) return;
    setError(null);
    setImpact(false);
    setStale(null);
    setFileError(null);
    setRenaming(null);
    if (!editId) {
      setName(''); setDescription(''); setContent(blankContent(kind)); setOpened({ revision: 0, name: '', description: '' }); setUsedBy([]); setTemplates([]); setArgsText(''); setEnvText('');
      setInitialDraft(draftSnapshot('', '', blankContent(kind), '', ''));
      return;
    }
    setLoadedId(null);
    setReadError(null);
    let cancelled = false;
    void unwrap(managed().getPart(editId)).then((p) => {
      if (cancelled) return;
      setLoadedId(editId);
      setName(p.name); setDescription(p.description); setContent(p.content); setOpened({ revision: p.revision, name: p.name, description: p.description }); setUsedBy(p.usedBy); setTemplates(p.templates);
      const args = p.content.kind === 'mcp' ? (p.content.args ?? []).join('\n') : '';
      const env = p.content.kind === 'mcp' ? (p.content.envVars ?? []).join(', ') : '';
      setArgsText(args);
      setEnvText(env);
      setInitialDraft(draftSnapshot(p.name, p.description, p.content, args, env));
    }).catch((err) => { /* telemetry-exempt: shown to the person */ if (!cancelled) setReadError(errorText(err)); });
    return () => { cancelled = true; };
  }, [open, editId, kind, readTry]);

  const addFiles = async (items: Array<{ file: File; path: string }>) => {
    if (content.kind !== 'skill') return;
    // A whole skill folder (one holding SKILL.md) loses its folder name and names the skill.
    // A supporting folder like assets/ keeps its name (#3247).
    const plan = planSkillImport(items.map((i) => i.path));
    // The blank SKILL.md a new skill starts with gives way to an imported one.
    const files: SkillFile[] = plan.paths.includes(SKILL_ENTRYPOINT)
      ? content.files.filter((f) => !(f.path === SKILL_ENTRYPOINT && !f.content))
      : [...content.files];
    const refused: string[] = [];
    const bits = await executableBitsOf(items.map((i) => i.file));
    for (const [index, item] of items.entries()) {
      const rel = plan.paths[index];
      const issue = skillPathError(rel, files.map((f) => f.path));
      if (issue) { refused.push(`${rel || item.path}: ${issue}`); continue; }
      files.push(await readFileAsSkillFile(item.file, rel, bits[index]));
    }
    const notes = [
      ...(plan.skillFolders.length > 1 ? [`A skill can only be imported one at a time, so ${plan.skillFolders.join(', ')} kept their folder names.`] : []),
      ...(refused.length > 0 ? [`Not added. ${refused.join(' ')}`] : []),
    ];
    setFileError(notes.length > 0 ? notes.join(' ') : null);
    setContent({ ...content, files, skillName: content.skillName || (plan.skillName ?? '') });
    if (!name && plan.skillName) setName(plan.skillName);
  };

  /** Rename or move a supporting file to another path in the bundle. */
  const applyRename = () => {
    if (content.kind !== 'skill' || !renaming) return;
    const to = renaming.to.trim();
    if (to === renaming.from) { setRenaming(null); return; }
    const issue = skillPathError(to, content.files.map((f) => f.path), renaming.from);
    if (issue) { setFileError(issue); return; }
    setContent({ ...content, files: content.files.map((f) => (f.path === renaming.from ? { ...f, path: to } : f)) });
    setRenaming(null);
    setFileError(null);
  };

  const onDrop = async (e: React.DragEvent) => {
    if (content.kind !== 'skill') return;
    e.preventDefault();
    const entries = [...e.dataTransfer.items].map((i) => i.webkitGetAsEntry?.()).filter((x): x is FileSystemEntry => !!x);
    const items: Array<{ file: File; path: string }> = [];
    for (const entry of entries) items.push(...await filesFromEntry(entry));
    await addFiles(items);
  };

  /** The content as it will be saved: MCP arguments and names parsed from what was typed. */
  const toSave = (): ManagedPartContent => (content.kind === 'mcp'
    ? { ...content, ...(content.transport === 'stdio' && argsText !== (content.args ?? []).join('\n') && { args: parseArgs(argsText) }), envVars: parseEnvVars(envText) }
    : content);

  /** Save. `expected` is their version when the person chose Keep mine, so a third change is still caught. */
  const commit = async (restart: ManagedPartConsumer[] = [], expected: Opened = opened) => {
    setBusy(true);
    setError(null);
    const saved = toSave();
    let reached: ManagedPartConsumer[] = [];
    try {
      if (editId) {
        reached = (await unwrap(managed().updatePart({
          id: editId, expectedRevision: expected.revision, expectedName: expected.name, expectedDescription: expected.description, name, description, content: saved,
        }))).usedBy;
      } else {
        const created = await unwrap(managed().createPart({ name, description, content: saved }));
        onCreated?.(created);
      }
    } catch (err) {
      // telemetry-exempt: a newer version is shown beside this one; anything else in the dialog.
      const target = editId;
      const stillHere = () => live.current.open && live.current.editId === target;
      if (editId && isStale(err)) {
        try {
          const theirs = await unwrap(managed().getPart(editId));
          if (stillHere()) setStale({ theirs, restart });
        } catch (readErr) { /* telemetry-exempt: shown in the dialog */ if (stillHere()) setError(`Not saved. The part changed since you opened it, and the newer version could not be read. ${errorText(readErr)}`); }
      } else if (editId) {
        // A read-only check of what is stored now. It never resubmits the save.
        let now: PartVersion | null = null;
        try {
          const read = await unwrap(managed().getPart(editId));
          now = { revision: read.revision, name: read.name, description: read.description };
        } catch { /* telemetry-exempt: the dialog says the outcome could not be checked */ }
        if (stillHere()) setError(saveFailureText(err, now, expected));
      } else {
        setError(createFailureText(err));
      }
      setBusy(false);
      setImpact(false);
      return;
    }
    setBusy(false);
    setImpact(false);
    setStale(null);
    onClose();
    // Saved: restarts run on their own and report their own failures.
    restartAfterSave(restart.map(({ projectPath, agentId, agentName }) => ({ projectPath, agentId, agentName })));
    noteRunningLeftAlone(reached, restart);
  };
  const save = () => {
    if (editId && needsImpactDialog({ usedBy, templates })) setImpact(true);
    else void commit();
  };
  /** Stale, and the person wants their version kept apart: a library copy with their edit, the shared part untouched. */
  const saveAsCopy = async () => {
    if (!editId) return;
    setBusy(true);
    setError(null);
    const target = editId;
    const stillHere = () => live.current.open && live.current.editId === target;
    let copy = madeCopy.current?.source === editId ? madeCopy.current.copy : null;
    if (copy) {
      // Already made by an earlier try: take its current version and finish it. No second fork.
      try {
        const fresh = await unwrap(managed().getPart(copy.id));
        copy = { ...copy, revision: fresh.revision, description: fresh.description };
      } catch (err) {
        // telemetry-exempt: shown in the dialog.
        // The copy is gone from the library, so the next click makes a fresh one.
        if (err instanceof ManagedUiError && err.code === 'not_found') {
          madeCopy.current = null;
          if (stillHere()) setError(`The copy "${copy.name}" is no longer in the library. Save as a copy again to make a new one.`);
        } else if (stillHere()) setError(partialCopyText(copy.name, err));
        setBusy(false);
        return;
      }
    } else {
      try {
        copy = await unwrap(managed().forkPart(editId));
        madeCopy.current = { source: editId, copy };
      } catch (err) {
        // telemetry-exempt: shown in the dialog.
        if (stillHere()) setError(copyFailureText(err));
        setBusy(false);
        return;
      }
    }
    try {
      await unwrap(managed().updatePart({ id: copy.id, expectedRevision: copy.revision, expectedDescription: copy.description, description, content: toSave() }));
    } catch (err) {
      // telemetry-exempt: shown in the dialog.
      if (stillHere()) setError(partialCopyText(copy.name, err));
      setBusy(false);
      return;
    }
    madeCopy.current = null;
    setBusy(false);
    setStale(null);
    onClose();
  };

  const title = `${editId ? 'Edit' : 'New'} ${partKindLabel(kind).toLowerCase()}`.replace(/^./, (c) => c.toUpperCase());
  // Editing: the form is the part's only once its read has loaded. A new part has nothing to read.
  const ready = !editId || loadedId === editId;
  const valid = name.trim() && (content.kind !== 'skill' || content.skillName.trim()) && (content.kind !== 'mcp' || (content.serverKey.trim() && (content.transport === 'stdio' ? content.command?.trim() : content.url?.trim())));

  return (
    <>
      <Modal
        open={open && !impact && !stale}
        onClose={onClose}
        busy={busy}
        dirty={ready && (draftSnapshot(name, description, content, argsText, envText) !== initialDraft || (!!renaming && renaming.to !== renaming.from))}
        title={title}
        width={kind === 'block' ? 'w-[1000px] max-w-[calc(100vw-32px)]' : 'w-[640px] max-w-[calc(100vw-32px)]'}
        testId="managed-part-dialog"
        footer={(dismiss) => (!ready ? (
          <div className="flex justify-end gap-2">
            {readError && <Button onClick={() => setReadTry((n) => n + 1)}>Retry</Button>}
            <Button onClick={dismiss}>Close</Button>
          </div>
        ) : (
          <div className="@container w-full">
            <div className="flex flex-col gap-2 @min-[480px]:flex-row @min-[480px]:items-center">
              <span className="text-xs text-ctp-overlay1 @min-[480px]:mr-auto">
                {editId
                  ? (usedBy.length > 1 ? `Used by ${usedBy.length} agents. They get the change at their next start.` : 'Applies at the next start.')
                  : `Saved to the library${agentName ? ` and added to ${agentName}` : ''}.`}
              </span>
              <div className="flex shrink-0 justify-end gap-2">
                <Button onClick={dismiss} disabled={busy}>Cancel</Button>
                <Button kind="primary" onClick={save} disabled={busy || !valid} data-testid="managed-part-save">{editId ? 'Save' : `Create ${partKindLabel(kind).toLowerCase()}`}</Button>
              </div>
            </div>
          </div>
        ))}
      >
        {!ready ? (
          readError
            ? <p role="alert" className="text-[13px] text-ctp-error">This part could not be read. {readError}</p>
            : <p className="text-[13px] text-ctp-subtext0">Loading the part…</p>
        ) : (
        <div className="flex flex-col gap-3 text-[13px]" onDragOver={(e) => { if (content.kind === 'skill') e.preventDefault(); }} onDrop={(e) => void onDrop(e)}>
          {content.kind === 'skill' && !editId && (
            <div className="flex items-center gap-2 px-3 py-2.5 rounded-lg border border-dashed border-surface-2 text-xs text-ctp-subtext0" title="Drop a skill folder here, or use Add files. Files are copied in, never linked.">
              Drop a skill folder here to fill this in, or a folder like assets/ to add it under that name. Files are copied into the library.
            </div>
          )}
          <label className="flex items-center gap-4">
            <span className="w-28 text-ctp-subtext1">Name</span>
            <input className={`${inputClass} flex-1`} value={name} onChange={(e) => setName(e.target.value)} autoFocus data-testid="managed-part-name" />
          </label>
          <label className="flex items-start gap-4">
            <span className="w-28 pt-1.5 text-ctp-subtext1">Description</span>
            <span className="flex-1 flex flex-col gap-1">
              <input className={`${inputClass} w-full`} value={description} onChange={(e) => setDescription(e.target.value)} data-testid="managed-part-description" />
              <span className="text-xs text-ctp-overlay1">{kind === 'skill' ? 'Agents read this to decide when to use the skill.' : 'Shown in the library so you can tell parts apart.'}</span>
            </span>
          </label>

          {content.kind === 'block' && (
            <div className="min-w-0 flex flex-col gap-2">
              <InstructionEditor label="Block text" value={content.content} onChange={(text) => setContent({ kind: 'block', content: text })} disabled={busy} />
              <WildcardBar values={wildcardValues} />
            </div>
          )}

          {content.kind === 'skill' && (
            <>
              <label className="flex items-center gap-4">
                <span className="w-28 text-ctp-subtext1">Folder name</span>
                <input className={`${inputClass} flex-1 font-mono`} value={content.skillName} onChange={(e) => setContent({ ...content, skillName: e.target.value })} placeholder="release-notes" data-testid="managed-part-skill-name" />
              </label>
              <div className="flex items-start gap-4">
                <span className="w-28 pt-1.5 text-ctp-subtext1">Instructions</span>
                <textarea
                  aria-label="SKILL.md"
                  data-testid="managed-part-skill-md"
                  className={`${textareaClass} flex-1 min-h-32`}
                  value={content.files.find((f) => f.path === 'SKILL.md')?.content ?? ''}
                  onChange={(e) => {
                    const files = content.files.some((f) => f.path === 'SKILL.md')
                      ? content.files.map((f) => (f.path === 'SKILL.md' ? { ...f, content: e.target.value } : f))
                      : [{ path: 'SKILL.md', content: e.target.value }, ...content.files];
                    setContent({ ...content, files });
                  }}
                />
              </div>
              <div className="flex items-start gap-4">
                <span className="w-28 pt-1.5 text-ctp-subtext1">Files</span>
                <div className="flex-1 flex flex-col gap-1.5">
                  <ul className="rounded-md border border-surface-1" data-testid="managed-skill-files">
                    {content.files.filter((f) => f.path !== 'SKILL.md').map((f) => (renaming?.from === f.path ? (
                      <li key={f.path} className="flex items-center gap-2 px-2 py-1.5 border-b border-surface-0 last:border-b-0">
                        <input
                          className={`${inputClass} flex-1 font-mono text-xs`}
                          aria-label={`New path for ${f.path}`}
                          value={renaming.to}
                          autoFocus
                          onChange={(e) => setRenaming({ from: f.path, to: e.target.value })}
                          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); applyRename(); } else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setRenaming(null); } }}
                        />
                        <Button kind="quiet" aria-label={`Apply new path for ${f.path}`} onClick={applyRename}>Apply</Button>
                        <Button kind="quiet" aria-label={`Cancel renaming ${f.path}`} onClick={() => { setRenaming(null); setFileError(null); }}>Cancel</Button>
                      </li>
                    ) : (
                      <li key={f.path} className="flex items-center gap-2 px-2 py-1.5 border-b border-surface-0 last:border-b-0">
                        <span className="font-mono text-xs text-ctp-text truncate">{f.path}</span>
                        {f.encoding === 'base64' && <span className="text-xs text-ctp-overlay1">binary</span>}
                        <label className="ml-auto flex items-center gap-1 text-xs text-ctp-overlay1">
                          <input type="checkbox" aria-label={`Executable: ${f.path}`} checked={!!f.executable} onChange={(e) => setContent({ ...content, files: content.files.map((x) => (x.path === f.path ? { ...x, executable: e.target.checked } : x)) })} />
                          executable
                        </label>
                        <Button kind="quiet" aria-label={`Rename ${f.path}`} title="Rename or move this file. Use / for folders, like assets/note.md." onClick={() => { setRenaming({ from: f.path, to: f.path }); setFileError(null); }}>Rename</Button>
                        <Button kind="quiet" aria-label={`Remove ${f.path}`} onClick={() => { setContent({ ...content, files: content.files.filter((x) => x.path !== f.path) }); if (renaming?.from === f.path) setRenaming(null); }}>Remove</Button>
                      </li>
                    )))}
                    {content.files.filter((f) => f.path !== 'SKILL.md').length === 0 && <li className="px-2 py-1.5 text-xs text-ctp-overlay1">Only SKILL.md.</li>}
                  </ul>
                  <div className="flex items-center gap-2">
                    <Button kind="quiet" onClick={() => fileInput.current?.click()}>Add files…</Button>
                    <Button kind="quiet" onClick={() => folderInput.current?.click()}>Add a folder…</Button>
                    <span className="text-xs text-ctp-overlay1">Files are copied in, never linked to where they came from. Scripts never run in Clubhouse.</span>
                  </div>
                  {fileError && <p role="alert" className="text-xs text-ctp-error" data-testid="managed-skill-file-error">{fileError}</p>}
                  <input ref={fileInput} type="file" multiple hidden onChange={(e) => { const fl = [...(e.target.files ?? [])]; void addFiles(fl.map((file) => ({ file, path: file.name }))); e.target.value = ''; }} />
                  <input ref={folderInput} type="file" multiple hidden {...{ webkitdirectory: '' }} onChange={(e) => { const fl = [...(e.target.files ?? [])]; void addFiles(fl.map((file) => ({ file, path: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name }))); e.target.value = ''; }} />
                </div>
              </div>
            </>
          )}

          {content.kind === 'mcp' && <ManagedMcpEditor value={content} argsText={argsText} envText={envText} onChange={setContent} onArgsText={setArgsText} onEnvText={setEnvText} />}

          {error && <p role="alert" className="text-xs text-ctp-error">{error}</p>}
        </div>
        )}
      </Modal>
      {impact && (
        <ImpactDialog open partName={name} consumers={usedBy} templates={templates} busy={busy} error={error} onCancel={() => setImpact(false)} onSave={(restart) => void commit(restart)} />
      )}
      {stale && (
        <StaleEditDialog
          theirs={stale.theirs}
          mine={{ name, description, content: toSave() }}
          busy={busy}
          error={error}
          onClose={() => setStale(null)}
          onKeepMine={() => {
            const theirs: Opened = { revision: stale.theirs.revision, name: stale.theirs.name, description: stale.theirs.description };
            setOpened(theirs);
            void commit(stale.restart, theirs);
          }}
          onTakeTheirs={() => { setStale(null); onClose(); }}
          onFork={() => void saveAsCopy()}
          forkLabel="Save mine as a copy"
        />
      )}
    </>
  );
}
