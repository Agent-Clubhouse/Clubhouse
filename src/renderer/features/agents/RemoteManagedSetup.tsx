import { ManagedMcpField } from './RemoteManagedMcpParts';
import { ManagedPartField } from './RemoteManagedParts';
import { ManagedSkillField } from './RemoteManagedSkillParts';
import type { ManagedPartAction } from '../../../shared/remote-managed-parts';
import { useLayoutEffect, useState } from 'react';
import { ReviewedEditSection, useOwnedDraft, useRemoteAgentScope, useReviewedEdit, type RemoteAgentEditorProps, type RemoteFileFieldProps, type ReviewedEditKind } from './RemoteFileEditor';
import { Button } from '../../components/Button';
import { CLUBHOUSE_MCP_PART_ID } from '../../../shared/managed-agents-types';
import { isManagedSetupView, type ManagedSetupSelection, type ManagedSetupView, type ManagedSetupTarget, type LocalManagedSetupView, type LocalManagedSetupChange, type ManagedSetupAdmission, type ManagedSetupReceipt } from '../../../shared/remote-managed-setup';
import { describeReceipt } from '../remote/reviewed-operation';

/** Local draft only. Choices and names come exclusively from the selected host library. */
export function ManagedSetupDraft({ source, scopeId, active, busy, onDirty, onSave, onEditBlock, onEditSkill, onEditMcp }: {
  source: ManagedSetupView; scopeId: string; active: boolean; busy: boolean; onDirty(value: boolean): void; onSave(setup: ManagedSetupSelection, revision: string): void; onEditBlock?(id?: string): void; onEditSkill?(id?: string): void; onEditMcp?(id?: string): void;
}) {
  const { draft, owned, change, discard } = useOwnedDraft<ManagedSetupSelection>([scopeId, active, source.revision], onDirty);
  const value = draft ?? source.setup;
  const dirty = JSON.stringify(value) !== JSON.stringify(source.setup), disabled = !active || busy;
  const update = (next: ManagedSetupSelection) => {
    if (!disabled && owned()) change(next, JSON.stringify(next) !== JSON.stringify(source.setup));
  };
  if (!active) return <p>Read managed setup again after reconnecting to the selected host.</p>;
  return <div className="space-y-3">
    <p className="text-xs text-ctp-subtext0">Choose parts from the host’s library. Changes apply at the agent’s next start.</p>
    {(['blocks', 'skills', 'mcps'] as const).map((key, index) => {
      const kind = (['block', 'skill', 'mcp'] as const)[index], ids = value[key];
      const candidates = source.parts.filter(p => p.kind === kind);
      return <fieldset key={key} disabled={disabled}><legend>{({ blocks: 'Instruction blocks', skills: 'Managed skills', mcps: 'Managed MCP servers' })[key]}</legend>
        <ol>{ids.map((id, position) => <li key={`${id}:${position}`} className="flex items-center gap-2">
          {key === 'blocks' && onEditBlock && <Button kind="quiet" disabled={disabled || dirty} onClick={() => onEditBlock(id)}>Edit block</Button>}
          {key === 'skills' && onEditSkill && <Button kind="quiet" disabled={disabled || dirty} onClick={() => onEditSkill(id)}>Edit skill</Button>}
          {key === 'mcps' && onEditMcp && <Button kind="quiet" disabled={disabled || dirty} onClick={() => onEditMcp(id)}>Edit MCP server</Button>}
          <span>{candidates.find(p => p.id === id)?.name ?? `Unavailable part (${id})`}</span>
          {key === 'blocks' && <><Button kind="quiet" disabled={disabled || position === 0} aria-label={`Move block ${position + 1} up`} onClick={() => { const next = [...ids]; [next[position - 1], next[position]] = [next[position], next[position - 1]]; update({ ...value, [key]: next }); }}>Up</Button>
            <Button kind="quiet" disabled={disabled || position === ids.length - 1} aria-label={`Move block ${position + 1} down`} onClick={() => { const next = [...ids]; [next[position + 1], next[position]] = [next[position], next[position + 1]]; update({ ...value, [key]: next }); }}>Down</Button></>}
          <Button kind="quiet" disabled={disabled || id === CLUBHOUSE_MCP_PART_ID} aria-label={`Remove ${candidates.find(p => p.id === id)?.name ?? id}`} onClick={() => update({ ...value, [key]: ids.filter(v => v !== id) })}>Remove</Button>
        </li>)}</ol>
        {candidates.filter(p => !ids.includes(p.id)).map(p => <span key={p.id} className="inline-flex gap-2">
          <Button kind="quiet" disabled={disabled} onClick={() => update({ ...value, [key]: [...ids, p.id] })}>Add {p.name}</Button>
          {key === 'blocks' && onEditBlock && <Button kind="quiet" disabled={disabled || dirty} onClick={() => onEditBlock(p.id)}>Inspect {p.name}</Button>}
          {key === 'skills' && onEditSkill && <Button kind="quiet" disabled={disabled || dirty} onClick={() => onEditSkill(p.id)}>Inspect {p.name}</Button>}
        </span>)}
      </fieldset>;
    })}
    {onEditBlock && <Button kind="quiet" disabled={disabled || dirty} onClick={() => onEditBlock()}>Write a new block</Button>}
    {onEditSkill && <Button kind="quiet" disabled={disabled || dirty} onClick={() => onEditSkill()}>Write a new skill</Button>}
    {onEditMcp && <Button kind="quiet" disabled={disabled || dirty} onClick={() => onEditMcp()}>Write a new MCP server</Button>}
    <Button disabled={disabled || !dirty} onClick={() => { if (active && !busy && owned()) onSave(value, source.revision); }}>Save managed setup</Button>
    <Button kind="quiet" disabled={disabled || !dirty} onClick={discard}>Discard managed setup</Button>
  </div>;
}

export interface ManagedSetupPort {
  read(host: string, target: ManagedSetupTarget): Promise<LocalManagedSetupView>;
  review(host: string, change: LocalManagedSetupChange): Promise<ManagedSetupAdmission>;
  submit(host: string, target: ManagedSetupTarget, admission: { operation: string; admission: string }): Promise<ManagedSetupReceipt>;
  status(host: string, target: ManagedSetupTarget, operation: string): Promise<ManagedSetupReceipt>;
}
const port: ManagedSetupPort = {
  read: (host, target) => window.clubhouse.annexClient.managedSetupRead(host, target),
  review: (host, change) => window.clubhouse.annexClient.managedSetupReview(host, change),
  submit: (host, target, admission) => window.clubhouse.annexClient.managedSetupSubmit(host, target, admission),
  status: (host, target, operation) => window.clubhouse.annexClient.managedSetupOutcome(host, target, operation),
};
const setupKind: ReviewedEditKind<ManagedSetupTarget, ManagedSetupReceipt> = {
  noun: 'setup', title: 'Managed setup on the host', differ: 'differs', thing: 'setup', isView: isManagedSetupView,
  reading: 'Reading complete setup from the host…',
  unavailable: 'Managed setup is unavailable for this host or agent. This Builder is available for existing managed agents on hosts that offer it.',
  readFailure: (_code, again) => again ? 'Managed setup could not be read again. Your draft is still here.' : undefined,
  describe: receipt => describeReceipt(receipt, 'setup') + (receipt.result?.persistence === 'unknown' ? ' Persistence could not be confirmed; check the host before starting the agent.' : receipt.result?.persistence === 'conflict' ? ' The persisted setup has changed again on the host.' : ''),
};
const ignore = (_value: boolean) => {};

export function ManagedSetupField({ onDirty = ignore, onBusy = ignore, api = port, ...field }: RemoteFileFieldProps<ManagedSetupTarget, ManagedSetupPort>) {
  const { host, target, generation, connected, disabled = false } = field;
  const edit = useReviewedEdit<ManagedSetupTarget, LocalManagedSetupView, ManagedSetupSelection, ManagedSetupAdmission, ManagedSetupReceipt>({
    ...field, kind: setupKind, api, review: (read, setup) => api.review(host, { ...read, setup }), expected: admission => admission.summary.setup,
    same: (onHost, saved) => JSON.stringify(onHost.setup) === JSON.stringify(saved),
  });
  const { selected, identity, token, live, busy, pending, dirty } = edit;
  const [partDirty, setPartDirty] = useState(false), [partBusy, setPartBusy] = useState(false), [editingPart, setEditingPart] = useState<{ token: symbol; value: { partId?: string; kind?: 'skill' | 'mcp' } }>();
  useLayoutEffect(() => { onBusy(busy || pending || partBusy); }, [busy, pending, partBusy]);
  useLayoutEffect(() => { onDirty(dirty || partDirty); }, [dirty, partDirty]);
  useLayoutEffect(() => {
    setPartDirty(false); setPartBusy(false); setEditingPart(undefined); onDirty(false);
    return () => { onDirty(false); onBusy(false); };
  }, [identity]);
  const editPart = (id?: string, kind?: 'skill' | 'mcp') => {
    if (!dirty && !partBusy && !partDirty && live(token)) setEditingPart({ token, value: { ...(kind && { kind }), ...(id && { partId: id }) } });
  };
  const PartEditor = editingPart?.value.kind === 'mcp' ? ManagedMcpField : editingPart?.value.kind === 'skill' ? ManagedSkillField : ManagedPartField;
  return <ReviewedEditSection edit={edit} readDisabled={partBusy || partDirty} extra={editingPart?.token === token && selected && <>
    <PartEditor host={host} target={{ ...target, ...(editingPart.value.partId && { partId: editingPart.value.partId }) }} generation={generation} connected={connected} current={() => live(token)}
      disabled={disabled || busy || pending || dirty} onDirty={setPartDirty} onBusy={setPartBusy} onSaved={(action: ManagedPartAction, id: string) => {
        if (!live(token)) return;
        if (action === 'create' || action === 'fork') setEditingPart({ token, value: { ...(editingPart.value.kind && { kind: editingPart.value.kind }), partId: id } });
        else if (action === 'back_to_shared') setEditingPart(undefined);
        edit.refresh();
      }} />
    <Button kind="quiet" disabled={partBusy || partDirty} onClick={() => { setEditingPart(undefined); }}>{editingPart.value.kind === 'skill' ? 'Close skill editor' : 'Close block editor'}</Button>
  </>}>
    {selected && <ManagedSetupDraft key={selected.serial} source={selected.data} scopeId={identity} active={live(token)} busy={busy || disabled || pending || partBusy || partDirty || edit.blocked}
      onDirty={edit.draftDirty} onSave={(setup, revision) => { if (!partDirty && !partBusy) void edit.apply(setup, revision); }}
      onEditBlock={id => editPart(id)} onEditSkill={id => editPart(id, 'skill')} onEditMcp={id => editPart(id, 'mcp')} />}
  </ReviewedEditSection>;
}

export function RemoteManagedSetup({ agent, ...page }: RemoteAgentEditorProps) {
  const scope = useRemoteAgentScope(agent);
  return scope ? <ManagedSetupField {...scope} {...page} /> : null;
}
