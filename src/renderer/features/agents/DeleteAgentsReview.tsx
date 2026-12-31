import { textRole } from '../../components/typography';
import { nestedWorkText } from '../../../shared/helper-work-summary';
import type { DeleteAgentReviewTarget, DeleteAgentsReview as Review } from '../../../shared/delete-agents';

function Target({ target, remove }: { target: DeleteAgentReviewTarget; remove: boolean }) {
  const work = target.work;
  return <div className={`${textRole.caption} break-words`}>
    <p>{target.name} ({target.agentId}) in {target.project}</p>
    <p>{target.worktreePath ? `${remove ? 'Remove' : 'Keep'} ${target.worktreePath}.` : 'No own worktree.'} {target.branch ? remove && target.worktreePath ? `Remove branch ${target.branch} only if Clubhouse owns it and the existing branch safety checks allow it. Otherwise keep it.` : `Keep branch ${target.branch}.` : 'No recorded branch.'}</p>
    {work?.checkError && <p>Could not check its work. {work.checkError}</p>}
    {work && <p>{work.uncommittedFiles.length} uncommitted {work.uncommittedFiles.length === 1 ? 'file' : 'files'} and {work.unpushedCommits.length} unpushed {work.unpushedCommits.length === 1 ? 'commit' : 'commits'}{remove ? ' at risk when removed' : ' stay on disk'}.</p>}
    {work?.unfinished && <p>Unfinished {work.unfinished}. Git may hold changes for it that are not listed here.</p>}
    {work?.nested?.map(entry => <p key={entry.path}>{nestedWorkText(entry)}.</p>)}
    {remove && !!work?.uncommittedFiles.length && <p className="text-ctp-error">The uncommitted files listed here will be deleted: the folder is moved to the Trash.</p>}
    {work && (work.uncommittedFiles.length > 0 || work.unpushedCommits.length > 0) && <details open={remove}>
      <summary className="cursor-pointer">Review work</summary>
      <ul className="pl-4 list-disc">
        {work.uncommittedFiles.map((file, index) => <li key={`file-${index}`}>{file.path} ({file.status}{file.hiddenByGit ? `, hidden by Git: ${file.hiddenByGit}` : ''})</li>)}
        {work.unpushedCommits.map((commit) => <li key={commit.hash}>{commit.shortHash} {commit.subject}</li>)}
      </ul>
    </details>}
  </div>;
}

export function DeleteAgentsReview({ review, preparedPatch }: { review: Review; preparedPatch?: { expiresAt: number } }) {
  const deadline = preparedPatch && Number.isFinite(new Date(preparedPatch.expiresAt).getTime()) ? new Date(preparedPatch.expiresAt) : undefined;
  return <div className="flex flex-col gap-2" aria-label="Deletion batch review">
    {preparedPatch ? <>
      <p className="text-ctp-subtext1">The separate submission approves this complete host-built plan. Running agents and quick agents in the reviewed worktrees are stopped. {deadline ? <>This prepared review expires at <time dateTime={deadline.toISOString()}>{deadline.toLocaleString()}</time>.</> : 'The host deadline is unavailable; review again before submission.'} Refreshing this view does not extend the host deadline.</p>
      <p className="text-ctp-subtext1">Before deletion, the host must retain an independently verified exact restore package and ordinary Git patch for every deleted target. The exact package preserves represented commits, the original index and the staged/working split; the plain patch represents net working changes. Empty or incomplete exports, unsupported files or metadata, failed replay, changed source and unavailable original membership refuse deletion. Known dirty or unpushed work still requires the exact reviewed force choice; failed checks refuse even with force. Retained artifacts expire separately, within 24 hours of their original host admission. Fetching does not mean saved on this computer.</p>
    </> : <>
      <p className="text-ctp-subtext1">Allow approves all ready targets together. Refused targets stay. Clubhouse stops running agents selected for deletion. Quick agents keep running. Stop them before removing a worktree they use. This approval expires after 24 hours.</p>
      <p className="text-ctp-subtext1">Ignored files and work inside untracked nested repositories are not checked, so they can go to the Trash with the folder even without force. Git can also omit edits hidden by skip-worktree or assume-unchanged flags from the work list. Their flags and contents are fingerprinted to detect later changes, but existing hidden edits are not listed.</p>
    </>}
    <ol className="flex flex-col gap-3 list-decimal pl-5">
      {review.items.map((item) => <li key={item.index} className="border-b border-surface-0 pb-2">
        <p className="text-ctp-text">{item.status === 'ready' ? 'Ready to delete' : 'Refused'} {item.target?.name ?? item.requestedAgent} in {item.requestedProject}</p>
        {item.mode === 'save-patch' && <p className="text-ctp-text">Save as patch, then delete the agent and its worktree.</p>}
        {item.reason && <p className={textRole.caption}>{item.reason}</p>}
        {item.status === 'ready' && <>
          {item.target && <Target target={item.target} remove={item.worktree === 'delete'} />}
          <p className={textRole.caption}>{item.force ? 'Force is explicitly enabled for this target and its deleted helpers.' : 'Git-reported uncommitted or unpushed work, or an unfinished Git operation, prevents removing files.'} {item.helpers === 'dispose' ? 'Delete its helpers and their helpers.' : 'Keep helpers and release its direct helpers as ordinary agents.'}</p>
          {item.helperTargets.length > 0 && <ul className="mt-1 pl-4 list-disc">
            {item.helperTargets.map((helper) => <li key={`${helper.project}/${helper.agentId}`}><Target target={helper} remove={item.helpers === 'dispose'} /></li>)}
          </ul>}
        </>}
      </li>)}
    </ol>
  </div>;
}
