/**
 * Agent wires summarize connection permissions; other targets keep wire-scoped controls.
 */

import React, { useState } from 'react';
import type { McpBindingEntry } from '../../../stores/mcpBindingStore';
import { Toggle } from '../../../components/Toggle';
import { GROUP_PROJECT_TOOL_SUFFIXES } from '../../../../shared/group-project-permissions';
import { Modal } from '../../../components/Modal';
import { Button } from '../../../components/Button';
import { ConnectionEditorDialog } from '../../../features/agents/helpers/ConnectionEditorDialog';

/** Known tool suffixes for each target kind. */
const TOOL_SUFFIXES: Record<string, string[]> = {
  browser: ['navigate', 'screenshot', 'get_console', 'click', 'type', 'evaluate', 'get_page_content', 'get_accessibility_tree'],
  'group-project': [...GROUP_PROJECT_TOOL_SUFFIXES],
  terminal: [],
};

/** Human-friendly labels for tool suffixes. */
function toolLabel(suffix: string): string {
  return suffix.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Short description hints for tools. */
const TOOL_HINTS: Record<string, string> = {
  navigate: 'Load URLs',
  screenshot: 'Capture page screenshots',
  get_console: 'Read console logs',
  click: 'Click elements by selector',
  type: 'Type into form fields',
  evaluate: 'Run JavaScript in page',
  get_page_content: 'Get page HTML',
  get_accessibility_tree: 'Get accessibility tree',
  list_members: 'List the members of this group project',
  post_bulletin: 'Post to the board',
  read_bulletin: 'Read the board digest',
  read_topic: 'Read topic messages',
  read_message: 'Read a single message by ID',
  get_project_info: 'Get group project details',
  wake_agent: 'Wake a sleeping member of this group project',
  sleep_agent: 'Put a member of this group project to sleep',
  clear_topic: 'Delete a topic and all its messages',
  delete_messages: 'Delete specific messages by ID',
  subscribe_topic: 'Choose which channels send notices',
  clear_agent: 'Start a member’s conversation over; its context is lost',
  compact_agent: 'Summarize a member’s conversation to free up context',
  set_project_info: 'Change this group project’s description and instructions',
};

interface WireToolPermissionsDialogProps {
  binding: McpBindingEntry;
  /** Exactly whose tools these are, such as "bold-falcon on Studio Mac". Without it, only the target's name shows. */
  member?: string;
  /** `turnedOn`: what was off when the dialog opened and is on now. */
  onSave: (disabledTools: string[], turnedOn: string[]) => void;
  onClose: () => void;
  onNavigate?: () => void;
}

export function WireToolPermissionsDialog(props: WireToolPermissionsDialogProps) {
  return props.binding.targetKind === 'agent'
    ? <ConnectionEditorDialog binding={props.binding} onClose={props.onClose} backdropTestId="wire-tool-permissions-dialog" />
    : <WireScopedToolPermissionsDialog {...props} />;
}

function WireScopedToolPermissionsDialog({ binding, member, onSave, onClose }: WireToolPermissionsDialogProps) {
  const suffixes = TOOL_SUFFIXES[binding.targetKind] || [];

  // Initialize from existing disabledTools
  const [opened] = useState<string[]>(() => binding.disabledTools || []);
  const [disabled, setDisabled] = useState<Set<string>>(() => new Set(opened));

  const handleToggle = (suffix: string, enabled: boolean) => {
    setDisabled((prev) => {
      const next = new Set(prev);
      if (enabled) {
        next.delete(suffix);
      } else {
        next.add(suffix);
      }
      return next;
    });
  };

  const handleSave = () => {
    onSave([...disabled], opened.filter((tool) => !disabled.has(tool)));
    onClose();
  };

  const disabledCount = disabled.size;
  const enabledCount = suffixes.length - disabledCount;

  const handleEnableAll = () => setDisabled(new Set());
  const handleDisableAll = () => setDisabled(new Set(suffixes));

  return (
    // React bubbles portal events through this tree; keep a mousedown in the
    // dialog from reaching the canvas workspace and its wire popover.
    <div onMouseDown={(e) => e.stopPropagation()}>
      <Modal
        open
        onClose={onClose}
        title="Tool permissions"
        backdropTestId="wire-tool-permissions-dialog"
        padding="none"
        footer={
          <>
            <span className="mr-auto text-xs text-ctp-overlay1">
              {enabledCount} of {suffixes.length} on
            </span>
            <Button kind="quiet" onClick={onClose} data-testid="wire-permissions-cancel">Cancel</Button>
            <Button kind="primary" onClick={handleSave} data-testid="wire-permissions-save">Save</Button>
          </>
        }
      >
        <div className="px-4 pt-3 text-xs text-ctp-overlay1 break-words" data-testid="wire-permissions-subject">
          {member && <div className="text-[13px] text-ctp-text">{member}</div>}
          <div>{member ? `In ${binding.label}` : binding.label}</div>
          {binding.targetKind === 'group-project' && (
            <div className="mt-1">Switches only offer tools. Wake, sleep, clear, compact and delete also need Lead; Set Project Info needs Admin.</div>
          )}
        </div>
        <div className="px-3 py-2 flex gap-1">
          <Button kind="quiet" onClick={handleEnableAll} data-testid="wire-permissions-enable-all">Turn all on</Button>
          <Button kind="quiet" onClick={handleDisableAll} data-testid="wire-permissions-disable-all">Turn all off</Button>
        </div>
      {/* Tool list */}
      <div className="px-2 pb-2 space-y-0.5">
        {suffixes.map((suffix) => {
          const isEnabled = !disabled.has(suffix);
          return (
            <div
              key={suffix}
              className="flex items-center gap-2 px-2 py-1.5 rounded-md hover:bg-surface-0 transition-colors"
              data-testid={`wire-permission-${suffix}`}
            >
              <div className="flex-1 min-w-0">
                <div className={`text-[13px] ${isEnabled ? 'text-ctp-text' : 'text-ctp-subtext0'}`}>
                  {toolLabel(suffix)}
                </div>
                {TOOL_HINTS[suffix] && (
                  <div className="text-xs text-ctp-overlay1">
                    {TOOL_HINTS[suffix]}
                  </div>
                )}
              </div>
              <Toggle checked={isEnabled} onChange={(val) => handleToggle(suffix, val)} aria-label={toolLabel(suffix)} />
            </div>
          );
        })}
      </div>

      </Modal>
    </div>
  );
}
