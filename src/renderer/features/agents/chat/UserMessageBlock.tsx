import { isHumanArtifactPart } from '../../../../shared/chat/message-routing';
import type { SentArtifactComment } from '../../../../shared/agent-artifact-types';
import { PromptMarkdown } from './PromptMarkdown';
import { Markdown } from './ChatMarkdown';
import { CopyButton } from './MessageBlocks';
import type { UserMessageItem } from '../../../stores/chatStore';
import { messageDisplay, sentPartName, type MessageSender, type RoutedMessagePart } from '../../../../shared/chat';
import type { Agent } from '../../../../shared/types';
import { useAgentStore } from '../../../stores/agentStore';
import { findChatSenderAgent, useDispatcherStore } from '../../dispatcher/dispatcherStore';
import { AgentAvatar } from '../AgentAvatar';
import { useOpenState } from './transcript-expansion';
import { MessageAttachments } from './MessageAttachments';

/** Source labels beside a sender. `mcp`, `system` and `group_project` messages say who sent them by name instead. */
const SOURCE_LABELS: Partial<Record<UserMessageItem['source'], string>> = {
  mission: 'Task',
  shoulder_tap: 'Urgent message',
  annex: 'From another device',
  voice: 'Spoken',
};

/** A message from another agent starts folded to a short preview, under its sender and above "Show more", unless it's a single short line (#2664, #3614). */
export const LONG_MESSAGE_CHARS = 120;

export function isLongMessage(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length > LONG_MESSAGE_CHARS || trimmed.includes('\n');
}

/** The start of a long message, which the folded bubble shows three lines of. */
function previewOf(text: string): string {
  return Array.from(text.trim()).slice(0, LONG_MESSAGE_CHARS * 2).join('');
}

function metaLabels(item: UserMessageItem): string[] {
  const label = SOURCE_LABELS[item.source];
  const sendLabel = item.sendState === 'not_delivered' ? 'Not delivered'
    : item.sendState === 'delivery_unknown' ? (item.sendDurable === false ? 'Delivery unknown (record not saved)' : 'Delivery unknown') : null;
  return [label, item.delivery === 'steer' ? 'Steered into the running turn' : null, sendLabel].filter((l): l is string => !!l);
}

/**
 * The sender's agent record: by id, or for an old message that only has a
 * name, by a name just one agent has. Its name, color and picture stay current
 * after a rename. Absent for an agent that is gone or in a project not loaded.
 * Either Dispatcher agent shows as the Dispatcher (its chat agent).
 */
function useSenderAgent(sender: MessageSender | undefined): Agent | undefined {
  const dispatcher = useDispatcherStore((s) => s.state);
  return useAgentStore((s) => findChatSenderAgent(sender, s.agents, dispatcher));
}

/** One message from another agent or from Clubhouse, on the left. */
function SentPart({ part, item, expansionKey }: { part: RoutedMessagePart; item: UserMessageItem; expansionKey?: string }) {
  const { sender } = part;
  const agent = useSenderAgent(sender);
  const name = sentPartName(part, item.source, agent);
  const [open, toggle] = useOpenState(!isLongMessage(part.text), expansionKey);
  const collapsible = isLongMessage(part.text);
  const labels = metaLabels(item);
  // An agent that is gone keeps its name and initials, on the default color.
  const avatarAgent = agent ?? (sender && { id: sender.agentId ?? sender.name, name: sender.name, kind: 'durable', color: '' } as Agent);
  return (
    <div className="max-w-full min-w-0 flex items-start gap-2" data-testid="chat-sent-part" data-sender={name}>
      {avatarAgent && <div className="flex-shrink-0 mt-px" data-testid="chat-sent-avatar"><AgentAvatar agent={avatarAgent} size="2xs" /></div>}
      <div className="min-w-0 max-w-full flex flex-col items-start gap-1">
        <div className="min-h-[18px] flex flex-wrap items-baseline gap-x-1.5 text-[12px]">
          <span className="font-medium text-ctp-subtext1 wrap-anywhere" data-testid="chat-sent-name">{name}</span>
          {labels.length > 0 && <span className="text-[11px] text-ctp-muted-text">· {labels.join(' · ')}</span>}
        </div>
        {part.text && (
          <div className="max-w-full min-w-0 border border-surface-1 text-ctp-text rounded-xl rounded-tl px-3 py-2 text-[13px] wrap-anywhere" data-testid={open ? 'chat-sent-body' : 'chat-sent-preview'}>
            {!open ? <span className="line-clamp-3 whitespace-pre-wrap">{previewOf(part.text)}</span>
              : sender ? <Markdown text={part.text} /> : <span className="whitespace-pre-wrap">{part.text}</span>}
          </div>
        )}
        {collapsible && (
          <div className="flex items-center gap-2">
            <button
              type="button"
              className="h-6 text-[12px] text-ctp-secondary-text hover:text-ctp-text rounded focus-visible:outline focus-visible:outline-1 focus-visible:outline-ctp-accent"
              onClick={toggle}
              aria-expanded={open}
              aria-label={`${open ? 'Show less' : 'Show more'} of the message from ${name}`}
              data-testid="chat-sent-toggle"
            >
              {open ? 'Show less' : 'Show more'}
            </button>
            {open && <CopyButton text={() => part.text} label={`Copy message from ${name}`} />}
          </div>
        )}
      </div>
    </div>
  );
}

function ArtifactCommentMessage({ comment, text, content, expansionKey }: {
  comment: SentArtifactComment;
  text: string;
  content: UserMessageItem['content'];
  expansionKey?: string;
}) {
  const [detailsOpen, toggleDetails] = useOpenState(false, expansionKey && `${expansionKey}:details`);
  const [rawOpen, toggleRaw] = useOpenState(false, expansionKey && `${expansionKey}:raw`);
  const title = comment.title || 'Untitled';
  const reference = `${title}, version ${comment.version}`;
  return (
    <div className="max-w-full min-w-0 rounded-lg border border-surface-1 bg-ctp-mantle px-3 py-2 space-y-1.5 text-[13px]" data-testid="chat-artifact-comment" role="group" aria-label={`Artifact comment on ${reference}`}>
      <div className="flex flex-wrap items-baseline gap-x-2">
        <span className="text-xs text-ctp-subtext0">Artifact title</span>
        <bdi className="font-medium text-ctp-text wrap-anywhere">{title}</bdi>
        <span className="text-xs text-ctp-subtext0">Version {comment.version}</span>
      </div>
      <MessageAttachments content={content} align="start" commentLabel={reference} />
      <p className="whitespace-pre-wrap wrap-anywhere text-ctp-text">{text}</p>
      {comment.imageOmission && <p className="text-xs text-ctp-subtext0">{comment.imageOmission}</p>}
      <details className="text-xs text-ctp-subtext0" open={detailsOpen}>
        <summary className="cursor-pointer focus-ring" aria-label={`Details for ${reference}`}
          onClick={(event) => { event.preventDefault(); toggleDetails(); }}>Details</summary>
        <p className="mt-1">Clubhouse marks the artifact title and the spot you selected as untrusted page data for the agent.</p>
        <details className="mt-1" open={rawOpen}>
          <summary className="cursor-pointer focus-ring" aria-label={`Raw page data for ${reference}`}
            onClick={(event) => { event.preventDefault(); toggleRaw(); }}>Raw page data</summary>
          <pre role="region" tabIndex={0} aria-label={`Page data for ${reference}`} className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap wrap-anywhere focus-ring">{comment.details}</pre>
        </details>
      </details>
    </div>
  );
}

export function UserMessage({ item, expansionKey }: { item: UserMessageItem; expansionKey?: string }) {
  const display = messageDisplay(item);
  if (display.from === 'others') {
    return (
      <div className="mr-auto max-w-[82%] min-w-0 flex flex-col items-start gap-2" data-testid="chat-user-message" data-source={item.source} data-delivery={item.delivery} data-send-state={item.sendState} data-send-durable={item.sendDurable === false ? 'false' : undefined} data-from="others">
        {display.parts.map((part, i) => isHumanArtifactPart(part)
          ? <div key={i} className="self-end min-w-0 max-w-full">
              <span className="text-[11px] text-ctp-muted-text">{['You', ...metaLabels(item)].join(' · ')}</span>
              <ArtifactCommentMessage comment={part.artifactComment} text={part.text} content={[]} expansionKey={expansionKey && `${expansionKey}:artifact:${i}`} />
            </div>
          : <SentPart key={i} part={part} item={item} expansionKey={expansionKey && `${expansionKey}:sent:${i}`} />)}
        <MessageAttachments content={item.content} align="start" />
      </div>
    );
  }
  return (
    <div className="ml-auto max-w-[82%] min-w-0 flex flex-col items-end gap-1" data-testid="chat-user-message" data-source={item.source} data-delivery={item.delivery} data-send-state={item.sendState} data-send-durable={item.sendDurable === false ? 'false' : undefined} data-from="you">
      <span className="text-[11px] text-ctp-muted-text" data-testid="chat-you-label">{['You', ...metaLabels(item)].join(' · ')}</span>
      {display.artifactComment
        ? <ArtifactCommentMessage comment={display.artifactComment} text={display.text} content={item.content} expansionKey={expansionKey && `${expansionKey}:artifact`} />
        : <>
          <MessageAttachments content={item.content} align="end" />
          {display.text && (
            <div className="chat-prompt max-w-full bg-surface-0 text-ctp-text rounded-xl rounded-br px-3 py-2 text-[13px] wrap-anywhere" data-testid="chat-you-body">
              <PromptMarkdown text={display.text} />
            </div>
          )}
        </>}
    </div>
  );
}
