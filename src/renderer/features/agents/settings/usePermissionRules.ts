import { useEffect } from 'react';
import { permissionRulesFromLines } from '../../../../shared/permission-rules';
import { sameSaved } from './sameSaved';
import { useDraft } from './useDraft';

/** The allow and deny rules as their form holds them, one per line. */
const NO_RULES = { allow: '', deny: '' };

type RuleText = typeof NO_RULES;

const rulesFrom = (text: RuleText) => permissionRulesFromLines(text.allow, text.deny);

/** Whether two sets of rules are the same; a missing list is an empty one. */
function sameRules(a: { allow?: string[]; deny?: string[] }, b: { allow?: string[]; deny?: string[] }): boolean {
  return sameSaved([a.allow ?? [], a.deny ?? []], [b.allow ?? [], b.deny ?? []]);
}

/** The main agent's allow and deny rules, stored in the CLI's local settings file and edited behind the save bar (#4352). */
export function usePermissionRules({ worktreePath, projectPath, refreshKey }: {
  worktreePath: string;
  projectPath: string | undefined;
  refreshKey: number;
}) {
  const draft = useDraft(JSON.stringify([worktreePath, projectPath]), NO_RULES);

  // Missing rules are empty; a failed read never enables an empty edit.
  useEffect(() => {
    const readPath = worktreePath || projectPath;
    if (!readPath) return;
    let current = true;
    const fresh = draft.watch();
    window.clubhouse.agentSettings.readPermissions(readPath, projectPath).then(perms => {
      if (current && fresh()) draft.load({ allow: (perms.allow || []).join('\n'), deny: (perms.deny || []).join('\n') });
    }).catch(() => {
      // telemetry-exempt: unavailable state shown inline, without settings file details.
      if (current && fresh()) draft.fail();
    });
    return () => { current = false; };
  }, [worktreePath, projectPath, refreshKey]);

  const save = async () => {
    const writePath = worktreePath || projectPath;
    if (!writePath) return;
    await draft.save(
      (text) => window.clubhouse.agentSettings.savePermissions(writePath, rulesFrom(text), projectPath),
      async (text) => sameRules(await window.clubhouse.agentSettings.readPermissions(writePath, projectPath), rulesFrom(text)),
    );
  };

  return {
    source: draft.source,
    value: draft.value,
    dirty: draft.dirty,
    saving: draft.saving,
    error: draft.error,
    edit: (change: Partial<RuleText>) => draft.edit(change),
    discard: draft.discard,
    save,
  };
}

export type PermissionRulesSettings = ReturnType<typeof usePermissionRules>;
