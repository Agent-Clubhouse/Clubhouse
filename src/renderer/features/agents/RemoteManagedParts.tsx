import { inputClass } from './agentSettingsUi';
import { InstructionEditor } from '../managed/InstructionEditor';
import { cleanedManagedBlock, isManagedBlockText, isManagedPartAdmission, isManagedPartView, type LocalManagedPartView, type ManagedBlockDraft, type ManagedPartAdmission, type ManagedPartView } from '../../../shared/remote-managed-parts';
import { RemotePartActions, RemotePartField, RemotePartIntro, usePartDraft, type RemotePartDraftProps, type RemotePartFieldProps, type RemotePartKind, type RemotePartPort } from './RemoteManagedPartEditor';

const empty: ManagedBlockDraft = { name: '', description: '', content: '' };
const draftOf = (view: ManagedPartView) => view.part ? { name: view.part.name, description: view.part.description, content: view.part.content } : empty;
/** Pure literal editor: no local managed API hooks, provider probes, restarts or automatic writes. */
export function RemoteBlockDraft(props: RemotePartDraftProps<ManagedBlockDraft, ManagedPartView>) {
  const { source } = props, draft = usePartDraft(props, draftOf(source), JSON.stringify), { entry: value, readonly, edit } = draft;
  if (!props.active) return <p>Read this block again after reconnecting to the selected host.</p>;
  return <div className="space-y-3">
    <RemotePartIntro source={source} noun="block" />
    <label className="block">Block name<input aria-label="Block name" className={inputClass} value={value.name} disabled={readonly} onChange={e => edit({ ...value, name: e.target.value })} /></label>
    <label className="block">Block description<input aria-label="Block description" className={inputClass} value={value.description} disabled={readonly} onChange={e => edit({ ...value, description: e.target.value })} /></label>
    <InstructionEditor id="remote-managed-block-content" label="Block instructions" value={value.content} disabled={readonly} onChange={content => edit({ ...value, content })} />
    {!isManagedBlockText(value.content) && <p role="alert">Instruction blocks have the same 1 MiB limit as on the host. Your draft has not been shortened.</p>}
    <RemotePartActions source={source} noun="block" short="block" impactId="remote-block-impact" draft={draft} value={value}
      valid={!!value.name.trim() && value.name.length <= 200 && isManagedBlockText(value.content)} onAction={props.onAction} />
  </div>;
}

type ManagedPartsPort = RemotePartPort<ManagedBlockDraft, LocalManagedPartView, ManagedPartAdmission>;
const block: RemotePartKind<ManagedBlockDraft, LocalManagedPartView, ManagedPartAdmission> = {
  port: {
    read: (host, target) => window.clubhouse.annexClient.managedPartsRead(host, target),
    review: (host, change) => window.clubhouse.annexClient.managedPartsReview(host, change),
    submit: (host, target, admission) => window.clubhouse.annexClient.managedPartsSubmit(host, target, admission),
    status: (host, target, operation) => window.clubhouse.annexClient.managedPartsOutcome(host, target, operation),
  },
  noun: 'block', short: 'block', label: 'Host instruction block', title: 'Instruction block on the host', newTitle: 'New instruction block on the host', unavailable: 'Block unavailable.',
  prefix: 'managed_parts', refused: 'The host refused the block. Check its name and instructions. Your draft is still here.',
  isView: isManagedPartView, draftOf, clean: cleanedManagedBlock, Draft: RemoteBlockDraft,
  isAdmission: (value, change, expected) => isManagedPartAdmission(value, change) && JSON.stringify(value.summary.draft) === JSON.stringify(expected),
  sameContent: (onHost, expected) => onHost.content === expected.content,
};
export const ManagedPartField = (props: RemotePartFieldProps<ManagedPartsPort>) => <RemotePartField {...props} kind={block} />;
