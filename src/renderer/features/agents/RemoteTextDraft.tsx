import { textRole } from '../../components/typography';
import { InstructionEditor } from '../managed/InstructionEditor';
import { DraftButtons, useOwnedDraft, type RemoteDraftProps, type RemoteDraftSource } from './RemoteFileEditor';

/** One plain text file. No transport, local filesystem hook, intent cache or implicit save. */
export function RemoteTextDraft({ source, scopeId, active, busy = false, onDirty, onSave, id, label, noun, text, isText }: RemoteDraftProps<RemoteDraftSource> & {
  id: string; label: string; noun: string; /** Subject of "must be valid UTF-8". */ text: string; isText(value: unknown): boolean;
}) {
  const { draft, owned, change, discard } = useOwnedDraft<string>([scopeId, active, source.revision, source.content, source.provider, source.relative, source.scope], onDirty);
  const content = draft ?? source.content, dirty = content !== source.content, valid = isText(content);
  const editable = active && source.editable && !busy, canSave = editable && dirty && valid;
  if (!active) return <p className={textRole.caption}>Read {noun} again after reconnecting to the selected host.</p>;
  if (!isText(source.content)) return <p role="alert">The host did not return complete supported {noun}. Read again.</p>;
  return <section aria-label={`Remote ${noun}`} className="space-y-3">
    <p className={textRole.caption}>{source.provider} · {source.relative}</p>
    <p className={textRole.caption}>{source.scope === 'shared-project-root'
      ? `This is the shared project root. Agents using this root share this ${noun} file.`
      : `This is the selected agent folder. Agents using this folder share this ${noun} file.`}</p>
    <InstructionEditor id={id} label={label} value={content} disabled={!editable} onChange={next => { if (editable && owned()) change(next, next !== source.content); }} />
    {!source.editable && <p className={textRole.caption}>The host currently locks {noun} editing.</p>}
    {!valid && <p role="alert">{text} must be valid UTF-8 and at most 32 KiB. The draft has not been shortened.</p>}
    <DraftButtons noun={noun} canSave={canSave} canDiscard={active && !busy && dirty} onSave={() => { if (canSave && owned()) onSave(content, source.revision); }} onDiscard={discard} />
    {dirty && <p className={textRole.caption}>Unsaved {noun}. Saving here changes only this file.</p>}
  </section>;
}
