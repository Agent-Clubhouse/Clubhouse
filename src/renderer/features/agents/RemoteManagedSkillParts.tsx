import { inputClass } from './agentSettingsUi';
import { SkillBundleEditor } from '../skills/SkillBundleEditor';
import { cleanedManagedSkillDraft, isLocalManagedSkillAdmission, isManagedSkillDraft, isManagedSkillView, type LocalManagedSkillView, type ManagedSkillAdmission, type ManagedSkillDraft, type ManagedSkillView } from '../../../shared/remote-managed-payloads';
import { RemotePartActions, RemotePartField, RemotePartIntro, usePartDraft, type RemotePartDraftProps, type RemotePartFieldProps, type RemotePartKind, type RemotePartPort } from './RemoteManagedPartEditor';

const empty: ManagedSkillDraft = { name: '', description: '', content: { skillName: 'skill', files: [{ path: 'SKILL.md', content: '' }] } };
const draftOf = (view: ManagedSkillView) => view.part ? { name: view.part.name, description: view.part.description, content: view.part.content } : empty;
/** Pure literal editor: no local managed API hooks, provider probes, restarts or automatic writes. */
export function RemoteSkillDraft(props: RemotePartDraftProps<ManagedSkillDraft, ManagedSkillView>) {
  const { source } = props, draft = usePartDraft(props, draftOf(source), JSON.stringify), { entry: value, readonly, edit } = draft;
  if (!props.active) return <p>Read this skill again after reconnecting to the selected host.</p>;
  return <div className="space-y-3">
    <RemotePartIntro source={source} noun="skill" />
    <label className="block">Skill name<input aria-label="Skill name" className={inputClass} value={value.name} disabled={readonly} onChange={e => edit({ ...value, name: e.target.value })} /></label>
    <label className="block">Skill description<input aria-label="Skill description" className={inputClass} value={value.description} disabled={readonly} onChange={e => edit({ ...value, description: e.target.value })} /></label>
    <label className="block">Skill folder name<input aria-label="Skill folder name" className={inputClass} value={value.content.skillName} disabled={readonly} onChange={e => edit({ ...value, content: { ...value.content, skillName: e.target.value } })} /></label>
    <SkillBundleEditor value={value.content} readOnly={!!source.part?.builtin} disabled={draft.disabled} onChange={content => edit({ ...value, content })} />
    {!isManagedSkillDraft(value) && <p role="alert">Skills use the host’s native limits: 500 files, 5 MiB per file and 25 MiB per bundle. Your draft has not been shortened.</p>}
    <RemotePartActions source={source} noun="skill" short="skill" impactId="remote-skill-impact" draft={draft} value={value}
      valid={!!value.name.trim() && value.name.length <= 200 && isManagedSkillDraft(value)} onAction={props.onAction} />
  </div>;
}

type ManagedSkillsPort = RemotePartPort<ManagedSkillDraft, LocalManagedSkillView, ManagedSkillAdmission>;
const skill: RemotePartKind<ManagedSkillDraft, LocalManagedSkillView, ManagedSkillAdmission> = {
  port: {
    read: (host, target) => window.clubhouse.annexClient.managedSkillsRead(host, target),
    review: (host, change) => window.clubhouse.annexClient.managedSkillsReview(host, change),
    submit: (host, target, admission) => window.clubhouse.annexClient.managedSkillsSubmit(host, target, admission),
    status: (host, target, operation) => window.clubhouse.annexClient.managedSkillsOutcome(host, target, operation),
  },
  noun: 'skill', short: 'skill', label: 'Host managed skill', title: 'Managed skill on the host', newTitle: 'New managed skill on the host', unavailable: 'Skill unavailable.',
  prefix: 'managed_skills', refused: 'The host refused the skill. Check its name and bundle files. Your draft is still here.',
  transferBusy: 'The host is busy with another skill transfer. Wait a few minutes, then try again. Your draft is still here.',
  isView: isManagedSkillView, draftOf, clean: cleanedManagedSkillDraft, cleansCopies: true, Draft: RemoteSkillDraft,
  isAdmission: (value, change) => isLocalManagedSkillAdmission(value, change),
  sameContent: (onHost, expected) => JSON.stringify(onHost.content) === JSON.stringify(expected.content),
};
export const ManagedSkillField = (props: RemotePartFieldProps<ManagedSkillsPort>) => <RemotePartField {...props} kind={skill} />;
