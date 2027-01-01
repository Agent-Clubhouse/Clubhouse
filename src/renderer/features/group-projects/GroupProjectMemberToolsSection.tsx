import { useEffect, useState } from 'react';
import { Button } from '../../components/Button';
import { GROUP_PROJECT_TOOL_SUFFIXES } from '../../../shared/group-project-permissions';
import { GROUP_KEPT_OFF_HERE_MESSAGE, GROUP_SAVED_ON_HOST_MESSAGE, GROUP_WRITE_UNKNOWN_MESSAGE } from '../../../shared/group-project-types';
import { useGroupProjectStore } from '../../stores/groupProjectStore';
import type { GroupProjectRosterView } from '../../../shared/group-project-roster';
import { useGroupRoster } from './useGroupRoster';
import { useMcpBindingStore, type McpBindingEntry } from '../../stores/mcpBindingStore';
import { ipcErrorMessage } from '../../utils/ipc-error';
import { WireToolPermissionsDialog } from '../../plugins/builtin/canvas/WireToolPermissionsDialog';
import { ConnectionEditorDialog } from '../agents/helpers/ConnectionEditorDialog';
import { SettingsBlock, SettingsSection, settingsError, settingsHelp } from '../settings/SettingsLayout';

/** Who a member is and where it runs, as the roster names its computer. With no roster to say, or two rows that could be it, the computer is unknown. */
function memberOnHost(binding: McpBindingEntry, roster: GroupProjectRosterView | null): string {
  const rows = roster?.status === 'available' ? roster.members.filter((m) => m.agentId === binding.agentId) : [];
  const row = rows.find((m) => m.thisComputer) ?? (rows.length === 1 ? rows[0] : undefined);
  const unlisted = roster?.status === 'available' && rows.length === 0;
  return `${binding.agentName || row?.label || binding.agentId} · ${row?.machineLabel ?? (unlisted ? 'This computer' : 'Computer unknown')}`;
}

type Editing = { binding: McpBindingEntry; kind: 'tools' | 'instructions' } | null;

/**
 * Each member's own tool switches and instructions for this group project:
 * what the canvas edits on a member's wire. A member with nothing saved uses
 * the group project's defaults (set under Default permissions).
 */
export function GroupProjectMemberToolsSection({ groupProjectId }: { groupProjectId: string }) {
  const bindings = useMcpBindingStore((s) => s.bindings);
  const setDisabledTools = useMcpBindingStore((s) => s.setDisabledTools);
  const [editing, setEditing] = useState<Editing>(null);
  const [error, setError] = useState<string | null>(null);
  const loadOperations = useGroupProjectStore((s) => s.loadOperations);
  const loadBindings = useMcpBindingStore((s) => s.loadBindings);
  const members = bindings.filter((b) => b.targetKind === 'group-project' && b.targetId === groupProjectId);
  const isCopy = useGroupProjectStore((s) => s.projects.find((p) => p.id === groupProjectId)?.network?.role === 'replica');
  const roster = useGroupRoster(groupProjectId, members.length);
  const keptOff = useGroupProjectStore((s) => s.operations[groupProjectId]?.keptOff);
  useEffect(() => { if (isCopy) void loadOperations(groupProjectId); }, [isCopy, groupProjectId, loadOperations]);

  const saveTools = (binding: McpBindingEntry, disabledTools: string[], turnOn: string[]) => {
    setError(null);
    const turnedOff = disabledTools.some((tool) => !binding.disabledTools?.includes(tool));
    const stillOff = turnedOff ? ' Tools you turned off stay off for now.' : '';
    setDisabledTools(binding.agentId, binding.targetId, disabledTools, { turnOn }).catch((err: unknown) => {
      // telemetry-exempt: shown inline. Main turns tools off before the save and on only after it, so a failure
      // can leave turned-off tools off though not saved; the bindings are read again to show what is live. On a
      // copy with no answer, the host's own record is unknown and shown as that.
      const message = ipcErrorMessage(err);
      if (message.includes(GROUP_SAVED_ON_HOST_MESSAGE)) {
        setError(`${GROUP_SAVED_ON_HOST_MESSAGE}${turnOn.length > 0 ? ' Tools you turned on stay off here for now.' : ''}`);
        void loadOperations(binding.targetId);
      } else if (message.includes(GROUP_WRITE_UNKNOWN_MESSAGE)) {
        setError(`Outcome unknown. ${GROUP_WRITE_UNKNOWN_MESSAGE}${stillOff}`);
        void loadOperations(binding.targetId);
      } else if (message.includes(GROUP_KEPT_OFF_HERE_MESSAGE)) {
        // The host didn't take it, and main's message already says what stays off and where.
        setError(message.replace(/^GroupProjectHostError: /, ''));
        void loadOperations(binding.targetId);
      } else {
        setError(`Not saved.${stillOff} ${message}`);
      }
      void loadBindings();
    });
  };

  return (
    <SettingsSection title="Member tools and instructions">
      <SettingsBlock>
        <p className={`${settingsHelp} mb-2`}>
          Per-member tool switches and instructions. A switch offers a tool; Lead and Admin are granted separately above.
        </p>
        {members.length === 0 && <p className={settingsHelp}>No members.</p>}
        {members.length > 0 && (
          <ul aria-label="Member tools and instructions" className="flex flex-col gap-1">
            {members.map((binding) => {
              const name = binding.agentName || binding.agentId;
              const off = binding.disabledTools?.length ?? 0;
              const hasInstructions = !!binding.instructions && Object.keys(binding.instructions).length > 0;
              const here = keptOff?.find((entry) => entry.agentId === binding.agentId);
              return (
                <li key={binding.agentId} className="flex flex-wrap items-center justify-between gap-2">
                  <span className="min-w-0 truncate text-sm text-ctp-text">
                    {name}
                    <span className={`${settingsHelp} ml-2`}>
                      {GROUP_PROJECT_TOOL_SUFFIXES.length - off} of {GROUP_PROJECT_TOOL_SUFFIXES.length} tools on{hasInstructions ? ', has instructions' : ''}
                    </span>
                    {here && (
                      <span className={`${settingsHelp} block whitespace-normal`}>
                        Off on this computer only: {here.tools.map((tool) => tool.replace(/_/g, ' ')).join(', ')}. {here.host} didn’t take the change.
                      </span>
                    )}
                  </span>
                  <span className="flex flex-shrink-0 items-center gap-1">
                    <Button onClick={() => setEditing({ binding, kind: 'tools' })} aria-label={`Tools for ${name}`}>Tools</Button>
                    <Button onClick={() => setEditing({ binding, kind: 'instructions' })} aria-label={`Instructions for ${name}`}>Instructions</Button>
                  </span>
                </li>
              );
            })}
          </ul>
        )}
        {error && <p role="alert" className={`${settingsError} mt-2`}>{error}</p>}
        {editing?.kind === 'tools' && (
          <WireToolPermissionsDialog
            binding={editing.binding}
            member={memberOnHost(editing.binding, roster)}
            onSave={(tools, turnOn) => saveTools(editing.binding, tools, turnOn)}
            onClose={() => setEditing(null)}
          />
        )}
        {editing?.kind === 'instructions' && (
          <ConnectionEditorDialog binding={editing.binding} onClose={() => setEditing(null)} />
        )}
      </SettingsBlock>
    </SettingsSection>
  );
}
