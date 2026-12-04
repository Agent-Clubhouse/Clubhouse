import type { ReactNode } from 'react';
import { AGENT_COLORS } from '../../../../shared/name-generator';
import type { Agent } from '../../../../shared/types';
import { Button } from '../../../components/Button';
import { EmojiPicker } from '../../../components/EmojiPicker';
import { AgentAvatar } from '../AgentAvatar';
import { Field, inputClass, SectionHeading } from '../agentSettingsUi';
import { SaveErrorLine } from './SaveErrorLine';
import type { AgentIdentitySettings } from './useAgentIdentity';

export function GeneralPage({ agent, identity, disabled, runtime, managedSection, sharedFilesNote }: {
  agent: Agent;
  identity: AgentIdentitySettings;
  disabled: boolean;
  /** The Runtime fields, for an agent that keeps them here. */
  runtime?: ReactNode;
  /** Clubhouse's setup of the agent, for one on this machine. */
  managedSection?: ReactNode;
  /** Says that skills and MCP settings are shared through the worktree. */
  sharedFilesNote: boolean;
}) {
  return (
    <>
      <SectionHeading title="Identity" />
      <Field label="Name" htmlFor="agent-settings-name">
        <input
          id="agent-settings-name"
          value={identity.name}
          onChange={(e) => identity.editName(e.target.value)}
          onBlur={identity.confirmName}
          onKeyDown={identity.nameKeyDown}
          disabled={disabled}
          title={disabled ? 'Put the agent to sleep to rename it' : undefined}
          spellCheck={false}
          className={`${inputClass} w-60`}
        />
        <SaveErrorLine status={identity.nameStatus} />
      </Field>
      <Field label="Color">
        <div role="radiogroup" aria-label="Color" className="flex gap-2">
          {AGENT_COLORS.map((c) => (
            <button
              key={c.id}
              type="button"
              role="radio"
              aria-checked={agent.color === c.id}
              aria-label={c.label}
              onClick={() => identity.chooseColor(c.id)}
              disabled={disabled}
              className={`w-[18px] h-[18px] rounded-full cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 ${
                agent.color === c.id ? 'outline outline-2 outline-offset-2 outline-ctp-text' : ''
              }`}
              style={{ backgroundColor: c.hex }}
            />
          ))}
        </div>
        <SaveErrorLine status={identity.colorStatus} />
      </Field>
      <Field label="Icon" help="An image or emoji in place of the initials.">
        <div className="relative flex items-center gap-2">
          <AgentAvatar agent={agent} size="xs" iconUrl={identity.iconDataUrl} />
          <Button onClick={identity.pickImage} disabled={disabled || identity.iconStatus?.pending}>
            Choose image…
          </Button>
          <Button
            kind="quiet"
            onClick={identity.toggleEmojiPicker}
            disabled={disabled || identity.iconStatus?.pending}
          >
            Emoji…
          </Button>
          {((agent.icon && identity.iconDataUrl) || agent.emoji) && !disabled && (
            <Button kind="quiet" onClick={agent.emoji ? identity.removeEmoji : identity.removeImage} disabled={identity.iconStatus?.pending}>
              Remove
            </Button>
          )}
          {identity.emojiPickerOpen && (
            <div className="absolute top-8 right-0 z-dropdown">
              <EmojiPicker onSelect={identity.chooseEmoji} onClose={identity.closeEmojiPicker} />
            </div>
          )}
        </div>
        <SaveErrorLine status={identity.iconStatus} />
      </Field>

      {runtime}

      {managedSection}

      {sharedFilesNote && (
        <p className="mt-3 text-xs text-ctp-overlay1">
          Skills and MCP settings live in the agent worktree. Agents that share a root directory share them.
        </p>
      )}
    </>
  );
}
