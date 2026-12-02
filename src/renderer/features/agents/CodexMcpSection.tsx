import { useCallback, useEffect, useRef, useState } from 'react';
import type { LocalCodexMcpSave } from '../../../shared/codex-mcp-edit';
import { isPrivateCodexMcpValue, type CodexMcpValuesView } from '../../../shared/codex-mcp-values';
import { Button } from '../../components/Button';
import { useReportDirty, useSaveBarSlot, type SaveHandle } from './agentSettingsPages';
interface Props {
  worktreePath: string; projectPath?: string; agentId?: string; disabled: boolean; refreshKey: number;
  pathLabel?: string; hideTitle?: boolean; onDirtyChange?(dirty: boolean): void;
  onRegisterSave?(handle: SaveHandle | null): void; onCountChange?(count: number): void;
}
function viewOf(value: CodexMcpValuesView): CodexMcpValuesView {
  if (!value || typeof value.token !== 'string' || !/^[a-f0-9]{64}$/.test(value.token) || !Array.isArray(value.values)
    || new Set(value.values.map(v => v.id)).size !== value.values.length
    || !value.values.every(v => typeof v.id === 'string' && v.id === JSON.stringify(v.path) && v.path?.[0] === 'mcp_servers' && typeof v.value === 'string' && Array.isArray(v.path) && v.path.every(p => typeof p === 'string')
      && ['string', 'boolean', 'strings'].includes(v.kind) && typeof v.editable === 'boolean' && (v.editable ? v.reason === undefined : v.reason === 'contains_comments')
      && (isPrivateCodexMcpValue(v.path) ? v.replaceOnly === true && v.value === '' && v.kind === 'string' : v.replaceOnly === undefined))) throw new Error('invalid');
  return value;
}
/** Only native value tokens are editable. No whole-file source/unknown fields enter this editor. */
export function CodexMcpSection({ worktreePath, projectPath, agentId, disabled, refreshKey, pathLabel, hideTitle, onDirtyChange, onRegisterSave, onCountChange }: Props) {
  const identity = JSON.stringify([worktreePath, projectPath, agentId, refreshKey]);
  const owner = useRef({ identity, token: Symbol() });
  if (owner.current.identity !== identity) owner.current = { identity, token: Symbol() };
  const token = owner.current.token, mounted = useRef(false), serial = useRef(0);
  const [source, setSource] = useState<{ token: symbol; view: CodexMcpValuesView }>();
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [error, setError] = useState<{ token: symbol; text: string }>();
  const [notice, setNotice] = useState<{ token: symbol; text: string }>();
  const [busy, setBusy] = useState<symbol>();
  const [blocked, setBlocked] = useState<symbol>();
  const pending = useRef<symbol | undefined>(undefined);
  const live = (original: symbol, request: number) => mounted.current && owner.current.token === original && serial.current === request;
  const current = source?.token === token ? source.view : undefined;
  const dirty = !!current && current.values.some(v => draft[v.id] !== undefined && (v.replaceOnly || draft[v.id] !== v.value));
  const load = useCallback(async () => {
    const original = owner.current.token, request = ++serial.current;
    setSource(undefined); setDraft({}); setError(undefined); setNotice(undefined); setBlocked(undefined); setBusy(original);
    try {
      if (!projectPath || !agentId) throw new Error('unavailable');
      const view = viewOf(await window.clubhouse.agentSettings.readCodexMcpValues(worktreePath, projectPath, agentId));
      if (!live(original, request)) return;
      setSource({ token: original, view }); setDraft({});
      onCountChange?.(new Set(view.values.map(v => v.path[1])).size);
    } catch {
      // telemetry-exempt: bounded local read failure; no native source/path diagnostics in the UI.
      if (live(original, request)) setError({ token: original, text: 'Codex MCP values are unavailable. Existing files and comments were preserved. This editor requires an existing valid TOML configuration.' });
    } finally { if (live(original, request)) setBusy(undefined); }
  }, [identity, onCountChange]);
  useEffect(() => { mounted.current = true; void load(); return () => { mounted.current = false; serial.current++; }; }, [load]);
  const save = async () => {
    if (!current || !dirty || disabled || busy === token || blocked === token || pending.current === token) return;
    const original = token, request = serial.current;
    const changes = current.values.filter(v => v.editable && draft[v.id] !== undefined && (v.replaceOnly || draft[v.id] !== v.value))
      .map(v => ({ id: v.id, value: v.replaceOnly ? JSON.stringify(draft[v.id]) : draft[v.id] }));
    if (!changes.length) return;
    pending.current = token; setBusy(token); setError(undefined); setNotice(undefined);
    try {
      const result: LocalCodexMcpSave = await window.clubhouse.agentSettings.saveCodexMcpValues(current.token, changes);
      if (!live(original, request)) return;
      if (!result || !['saved', 'unchanged'].includes(result.status)) {
        setBlocked(original);
        const text = result?.status === 'unknown' ? 'The save outcome is uncertain. Check the current file before making another change. Your draft remains here.'
          : 'The change was not applied. Your draft remains here. Read the current file before trying again.';
        setError({ token: original, text }); throw new Error(text);
      }
      setDraft({}); onDirtyChange?.(false);
      await load();
      if (mounted.current && owner.current.token === original) setNotice({ token: original, text: result.cleanupFailed ? 'The MCP change was saved. A temporary file could not be safely cleaned up.' : 'The MCP change was saved.' });
    } catch (reason) {
      if (!live(original, request)) return;
      setBlocked(original); setError(previous => previous?.token === original ? previous : { token: original, text: 'The save outcome is unavailable. Read the current file before trying again. Your draft remains here.' });
      throw reason;
    } finally { if (pending.current === original) pending.current = undefined; if (owner.current.token === original) setBusy(undefined); }
  };
  useReportDirty(onDirtyChange, dirty);
  useSaveBarSlot(onRegisterSave, save, () => { void load(); });
  return <section className={hideTitle ? 'mt-3' : 'mt-[22px]'} aria-label="Codex MCP values">
    {!hideTitle && <h3 className="text-[13px] font-semibold">Codex MCP servers</h3>}
    <p className="text-xs font-mono">{pathLabel || '.codex/config.toml'}</p>
    <p className="text-xs text-ctp-subtext0">Edit existing MCP values as TOML. Hidden environment and header fields accept replacement text. Comments, unknown MCP fields and other Codex settings are preserved. This does not prove servers are loaded or connected.</p>
    {current?.values.map((value, index) => <div key={value.id} className="mt-3">
      <label htmlFor={`codex-mcp-${index}`} className="text-xs">{value.path.slice(1).map(part => JSON.stringify(part)).join(' / ')}</label>
      {value.replaceOnly ? <>
        <input id={`codex-mcp-${index}`} aria-label={value.path.slice(1).map(part => JSON.stringify(part)).join(' / ')} type="password" autoComplete="new-password"
          value={draft[value.id] ?? ''} placeholder={draft[value.id] === undefined ? 'Stored value unchanged' : 'Replacement value (may be empty)'}
          readOnly={disabled || !value.editable || busy === token || blocked === token} spellCheck={false}
          className="w-full font-mono text-xs p-2 bg-ctp-base rounded border border-surface-1"
          onChange={event => { if (!disabled && value.editable && busy !== token && blocked !== token) setDraft(old => ({ ...old, [value.id]: event.target.value })); }} />
        <p className="text-xs text-ctp-subtext0">{draft[value.id] === undefined ? 'Stored value unchanged. Type a replacement to change it; the current value is never shown.' : 'Replacement pending. An empty replacement clears this value.'}</p>
      </> : <textarea id={`codex-mcp-${index}`} aria-label={value.path.slice(1).map(part => JSON.stringify(part)).join(' / ')} value={draft[value.id] ?? value.value}
        readOnly={disabled || !value.editable || busy === token || blocked === token} spellCheck={false}
        rows={value.kind === 'strings' || value.value.includes('\n') ? 3 : 1} className="w-full font-mono text-xs p-2 bg-ctp-base rounded border border-surface-1"
        onChange={event => { if (!disabled && value.editable && busy !== token && blocked !== token) setDraft(old => ({ ...old, [value.id]: event.target.value })); }} />}
      {!value.editable && <p className="text-xs text-ctp-subtext0">This value contains comments and is read-only here.</p>}
    </div>)}
    {current && !current.values.length && <p>No existing MCP values can be edited here. Adding or deleting servers and fields is not supported.</p>}
    {error?.token === token && <p role="alert">{error.text}</p>}
    {notice?.token === token && <p role="status">{notice.text}</p>}
    {!onRegisterSave && <Button disabled={disabled || !dirty || busy === token || blocked === token} onClick={() => { void save().catch(() => { /* telemetry-exempt: the bounded failure is already displayed under the editor. */ }); }}>Save MCP values</Button>}
    <Button kind="quiet" disabled={busy === token} onClick={() => { void load(); }}>{dirty ? 'Discard draft and read current MCP values' : 'Read current MCP values'}</Button>
  </section>;
}
