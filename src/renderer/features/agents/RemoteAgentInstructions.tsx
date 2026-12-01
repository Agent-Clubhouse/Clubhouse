import { useLayoutEffect, useRef, useState } from 'react';
import { InstructionEditor } from '../managed/InstructionEditor';
import { Button } from '../../components/Button';
import { isAgentInstructionsText } from '../../../shared/remote-agent-instructions';

/** Editor-only data. Remote request/receipt wiring uses the landed shared operation contract. */
export interface RemoteInstructionsSource {
  revision: string;
  content: string;
  provider: string;
  relative: string;
  scope: 'agent-worktree' | 'shared-project-root';
  editable: boolean;
}

/** No transport, local filesystem hook, intent cache or implicit save. */
export function RemoteAgentInstructionsDraft({ source, scopeId, active, busy = false, onDirty, onSave }: {
  source: RemoteInstructionsSource;
  /** Original selected host/project/agent, window, connection and effective human lifetime. */
  scopeId: string;
  /** True only while this read belongs to the original live scope. */
  active: boolean;
  busy?: boolean;
  onDirty(dirty: boolean): void;
  onSave(content: string, revision: string): void;
}) {
  const frame = [scopeId, active, source.revision, source.content, source.provider, source.relative, source.scope];
  const owner = useRef({ frame, token: Symbol() });
  if (frame.some((part, index) => part !== owner.current.frame[index])) owner.current = { frame, token: Symbol() };
  const token = owner.current.token;
  const [draft, setDraft] = useState<{ token: symbol; content: string }>();
  // A new read/lifetime never renders the previous owner's draft, even before layout cleanup.
  const content = draft?.token === token ? draft.content : source.content;
  const dirty = content !== source.content, valid = isAgentInstructionsText(content);
  const editable = active && source.editable && !busy;
  useLayoutEffect(() => {
    setDraft(undefined); onDirty(false);
    return () => onDirty(false);
  }, [token]);

  if (!active) return <p className="text-xs text-ctp-subtext0">Read instructions again after reconnecting to the selected host.</p>;
  if (!isAgentInstructionsText(source.content)) return <p role="alert">The host did not return complete supported instructions. Read again.</p>;
  return <section aria-label="Remote instructions" className="space-y-3">
    <p className="text-xs text-ctp-subtext0">{source.provider} · {source.relative}</p>
    <p className="text-xs text-ctp-subtext0">{source.scope === 'shared-project-root'
      ? 'This is the shared project root. Agents using this root share this instructions file.'
      : 'This is the selected agent folder. Agents using this folder share this instructions file.'}</p>
    <InstructionEditor id="remote-agent-instructions" label="Instructions" value={content} disabled={!editable}
      onChange={next => {
        if (!editable || owner.current.token !== token) return;
        setDraft({ token, content: next }); onDirty(next !== source.content);
      }} />
    {!source.editable && <p className="text-xs text-ctp-subtext0">The host currently locks instructions editing.</p>}
    {!valid && <p role="alert">Instructions must be valid UTF-8 and at most 32 KiB. The draft has not been shortened.</p>}
    <div className="flex gap-2">
      <Button disabled={!editable || !dirty || !valid} onClick={() => {
        if (editable && dirty && valid && owner.current.token === token) onSave(content, source.revision);
      }}>Save instructions</Button>
      <Button kind="quiet" disabled={!active || busy || !dirty} onClick={() => {
        if (owner.current.token !== token) return;
        setDraft(undefined); onDirty(false);
      }}>Discard instructions</Button>
    </div>
    {dirty && <p className="text-xs text-ctp-subtext0">Unsaved instructions. Saving here changes only this file.</p>}
  </section>;
}
