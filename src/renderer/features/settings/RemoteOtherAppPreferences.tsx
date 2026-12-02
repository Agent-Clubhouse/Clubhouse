import { useEffect, useState, type ReactNode } from 'react';
import { isOtherAppPreferences, type OtherAppPreferences } from '../../../shared/remote-other-app-preferences';
import type { UpdatePreference } from '../../../shared/remote-update-preferences';
import type { ClipboardPreference } from '../../../shared/remote-clipboard-security-preferences';
import type { EditorTextPreference } from '../../../shared/remote-editor-preferences';
import { Button } from '../../components/Button';
import { SettingsSection } from './SettingsLayout';
const format = (v: string | boolean) => typeof v === 'boolean' ? v ? 'On' : 'Off' : v === '' ? '(empty text)' : v;
function Preference({ label, value }: { label: string; value: UpdatePreference | ClipboardPreference | EditorTextPreference }) {
  const saved = value.stored, resolved = value.resolved;
  const fallback = typeof value.default === 'object' ? `${format(value.default.value)} (platform default)` : format(value.default);
  return <tr className="border-t border-surface-0 align-top">
    <th scope="row" className="p-2 text-left">{label}</th>
    <td className="p-2 whitespace-pre-wrap">{saved.state === 'stored' ? format(saved.value) : saved.state === 'absent' ? `Not saved (${saved.source === 'missing' ? 'missing file' : 'field absent'})` : `Unavailable (${saved.reason})`}</td>
    <td className="p-2 whitespace-pre-wrap">{fallback}</td>
    <td className="p-2 whitespace-pre-wrap">{resolved.state === 'resolved' ? `${format(resolved.value)} (${resolved.source}${'reason' in resolved ? ': platform' : ''})` : `Unavailable (${resolved.reason})`}</td>
    <td className="p-2">Unavailable (host cache not observed)</td>
  </tr>;
}
function Table({ title, children }: { title: string; children: ReactNode }) {
  return <div className="overflow-x-auto"><table aria-label={title} className="w-full text-xs break-words">
    <caption className="p-2 text-left font-medium">{title}</caption>
    <thead><tr>{['Preference', 'Stored', 'Default', 'Primary resolution', 'Host-effective evidence'].map(label => <th key={label} scope="col" className="p-2 text-left">{label}</th>)}</tr></thead>
    <tbody>{children}</tbody>
  </table></div>;
}
/** All command text stays in text nodes. No links, execution, lookup, clipboard or update actions. */
export function RemoteOtherAppPreferences({ host, name }: { host: string; name: string }) {
  const [value, setValue] = useState<OtherAppPreferences | null>(null), [failed, setFailed] = useState(false), [attempt, reload] = useState(0);
  useEffect(() => {
    let current = true; setValue(null); setFailed(false);
    void window.clubhouse.annexClient.getOtherAppPreferences(host).then(answer => {
      if (!current) return;
      if (isOtherAppPreferences(answer)) setValue(answer); else setFailed(true);
    }, () => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [host, attempt]);
  return <SettingsSection title={`Other app preferences on ${name}`}>
    <p className="text-xs text-ctp-subtext0">Read-only saved-file preferences. Current host-effective settings are unobserved. Editor commands are displayed as text.</p>
    {!value && !failed && <p role="status">Reading other app preferences on {name}…</p>}
    {failed && <p role="status">Could not read other app preferences on {name}. It may be offline or need a newer Clubhouse.</p>}
    {value && <>
      {value.update.state === 'unavailable' ? <p role="status">Update preferences unavailable ({value.update.reason}).</p> : <Table title={`Update preferences on ${name}`}>
        <Preference label="Automatic updates" value={value.update.autoUpdate} /><Preference label="Preview versions" value={value.update.previewChannel} />
      </Table>}
      {value.clipboard.state === 'unavailable' ? <p role="status">Clipboard preference unavailable ({value.clipboard.reason}).</p> : <Table title={`Clipboard preference on ${name}`}>
        <Preference label="Clipboard compatibility" value={value.clipboard.clipboardCompat} />
      </Table>}
      {value.editor.state === 'unavailable' ? <p role="status">Editor preferences unavailable ({value.editor.reason}).</p> : <Table title={`External editor preferences on ${name}`}>
        <Preference label="Editor command (text)" value={value.editor.editorCommand} /><Preference label="Editor name" value={value.editor.editorName} />
      </Table>}
    </>}
    <Button onClick={() => reload(n => n + 1)}>Reload other app preferences on {name}</Button>
  </SettingsSection>;
}
