import React, { useState, useCallback, useMemo, useEffect, useRef } from 'react';
import { useElementWidth } from '../../../hooks/useElementWidth';
import { boardColumns, GroupProjectPanelSidebar, useGroupProjectPanelLayout } from '../../../plugins/builtin/group-project/GroupProjectPanelSidebar';
import type { GroupProjectContextValue } from '../../../plugins/builtin/group-project/useGroupProjectContext';
import { useBusy } from '../../../hooks/useSaving';
import { useWheelContainment } from '../../../hooks/useWheelContainment';
import { errorText } from '../../../../shared/error-text';
import { GROUP_SAVED_ON_HOST_MESSAGE, type TopicDigest, type BulletinMessage } from '../../../../shared/group-project-types';
import { useBulletinReadStore } from '../../../stores/bulletinReadStore';
import { renderMarkdownSafe } from '../../../utils/safe-markdown';
import { postNotificationLabel } from '../../../../shared/group-project-notifications';
import { showConfirmDialog } from '../../../plugins/PluginDialog';
import { Button } from '../../../components/Button';
import { GroupOperationStatus } from '../GroupOperationStatus';
import { Tooltip } from '../../../components/Tooltip';
import { hostLine } from '../../settings/GroupProjectScopeFields';
import {
  ALL_TOPICS_KEY, FIELD, GearIcon, IconButton,
  ProjectScopeLine, RetentionSettings, ShieldIcon, TrashIcon, clearUnread, formatTime, openChannel, RemoteBoardNote, runRemoteBoardChange, senderShort, type RemoteBoardOutcome,
} from './GroupProjectBoardParts';
import { useBoardRefresh } from './useBoardRefresh';

/**
 * A group project's board: topics with unread counts, the messages and the open
 * message, posting, deleting messages and topics,
 * clear-all, topic protection, retention with its trim review, and legacy
 * polling. The canvas card and the group workspace both render this one
 * component; neither needs the other, and the board needs no canvas.
 */
export interface GroupProjectBoardProps {
  groupProjectId: string;
  ctx: GroupProjectContextValue;
  /**
   * `card` is the canvas's expanded card: it shows the group project's name, which can be
   * renamed in place. `workspace` leaves the name to the workspace's own header and Details.
   */
  variant: 'card' | 'workspace';
  /** The canvas card keeps its saved reference in step with the name. */
  onUpdateMetadata?: (updates: Record<string, unknown>) => void;
  /** Extra controls at the end of the header, such as the canvas card's Open. */
  headerActions?: React.ReactNode;
  /** Shown between the post box and the panes: the canvas card's description, instructions and defaults. */
  settingsBand?: React.ReactNode;
}

interface ReadMark { about: string; ok: boolean }
const NO_TOPICS: TopicDigest[] = [];
const NO_MESSAGES: BulletinMessage[] = [];

function sameReadMark(a: ReadMark | null, b: ReadMark): boolean {
  return a !== null && a.about === b.about && a.ok === b.ok;
}

function sameTopics(a: readonly TopicDigest[], b: readonly TopicDigest[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i];
    if (x === y) continue;
    if (x.topic !== y.topic || x.messageCount !== y.messageCount || x.newMessageCount !== y.newMessageCount
      || x.latestTimestamp !== y.latestTimestamp || x.isProtected !== y.isProtected) return false;
  }
  return true;
}

function sameMessages(a: readonly BulletinMessage[], b: readonly BulletinMessage[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i];
    if (x === y) continue;
    if (x.id !== y.id || x.sender !== y.sender || x.senderAddress !== y.senderAddress || x.topic !== y.topic
      || x.body !== y.body || x.timestamp !== y.timestamp || x.seq !== y.seq
      || x.housekeeping !== y.housekeeping || x.urgent !== y.urgent
      || x.pending?.waitingFor !== y.pending?.waitingFor) return false;
  }
  return true;
}

function messageIdTimestamp(id: string): number {
  const first = id.indexOf('_');
  if (first === -1) return 0;
  const second = id.indexOf('_', first + 1);
  const raw = second === -1 ? id.slice(first + 1) : id.slice(first + 1, second);
  return parseInt(raw || '0', 10);
}

/** `loading` until the first read about this board or topic ends. */
function readState(mark: ReadMark | null, about: string): 'loading' | 'read' | 'failed' {
  if (mark?.about !== about) return 'loading';
  return mark.ok ? 'read' : 'failed';
}
/** A failure after a good read keeps what was read. */
const failedRead = (mark: ReadMark | null, about: string): ReadMark => (mark?.about === about && mark.ok ? mark : { about, ok: false });

export function GroupProjectBoard({ groupProjectId, ctx, variant, onUpdateMetadata, headerActions, settingsBand }: GroupProjectBoardProps) {
  const { project, members, loaded, loadProjects, update, fetchDigest, fetchTopicMessages, fetchAllMessages, postBulletinMessage, deleteMessage, deleteTopic, setTopicProtection, clearAllMessages } = ctx;

  const {
    topicsWidth,
    topicsCollapsed,
    messagesWidth,
    messagesCollapsed,
    resizeTopics,
    toggleTopicsCollapse,
    resizeMessages,
    toggleMessagesCollapse,
  } = useGroupProjectPanelLayout();

  const [selectedTopic, setSelectedTopic] = useState<string>(ALL_TOPICS_KEY);
  const [selectedMessageId, setSelectedMessageId] = useState<string | null>(null);
  const [heldTopics, setTopics] = useState<TopicDigest[]>([]);
  const [heldMessages, setMessages] = useState<BulletinMessage[]>([]);
  // What each list was last read for. Until it matches what is on screen, the list isn't known to be empty.
  const messagesKey = JSON.stringify([groupProjectId, selectedTopic]);
  const [topicsRead, setTopicsRead] = useState<ReadMark | null>(null);
  const [messagesRead, setMessagesRead] = useState<ReadMark | null>(null);
  const topicsRef = useRef(heldTopics); topicsRef.current = heldTopics;
  const messagesRef = useRef(heldMessages); messagesRef.current = heldMessages;
  const topicsReadRef = useRef(topicsRead); topicsReadRef.current = topicsRead;
  const messagesReadRef = useRef(messagesRead); messagesReadRef.current = messagesRead;
  const topicsState = readState(topicsRead, groupProjectId);
  const messagesState = readState(messagesRead, messagesKey);
  const topics = topicsState === 'read' ? heldTopics : NO_TOPICS;
  const messages = messagesState === 'read' ? heldMessages : NO_MESSAGES;
  const [showRetentionSettings, setShowRetentionSettings] = useState(false);
  /** Which list a narrow board shows while no message is open. */
  const [narrowPane, setNarrowPane] = useState<'topics' | 'messages'>('messages');
  const panes = useRef<HTMLDivElement>(null);
  const columns = boardColumns(useElementWidth(panes), { topicsWidth, topicsCollapsed, messagesWidth, messagesCollapsed });
  const [bulletinTopic, setBulletinTopic] = useState('');
  const [bulletinBody, setBulletinBody] = useState('');
  const { busy: postingBulletin, error: postError, run: runPost } = useBusy();

  // Read state is pulled at call time rather than subscribed to, so marking a
  // channel read doesn't tear down and restart the refresh.
  const getLastRead = useBulletinReadStore((s) => s.getLastRead);
  const markTopicRead = useBulletinReadStore((s) => s.markTopicRead);

  useEffect(() => {
    if (!loaded) loadProjects();
  }, [loaded, loadProjects]);

  const displayName = project?.name || 'Group Project';

  // On a copy of a network group project, the host decides these (#3363).
  const copy = !ctx.isRemote && project?.network?.role === 'replica';
  const hostName = project?.hostName ?? 'the computer that holds it';
  const hostOnlyReason = copy ? `Only ${hostName} can do this. This computer holds a copy.` : null;
  const readOnly = copy && project?.network?.state === 'host-removed';

  const loadBoard = useCallback(async (current: () => boolean): Promise<boolean> => {
    let ok = true;
    try {
      const digest = await fetchDigest(groupProjectId, getLastRead(groupProjectId));
      if (current()) {
        // The channel the user has open counts as read, including messages
        // that arrive while they are sitting on it.
        const open = openChannel(digest, selectedTopic);
        const nextTopics = clearUnread(digest, open);
        if (!sameTopics(topicsRef.current, nextTopics)) {
          topicsRef.current = nextTopics;
          setTopics(nextTopics);
        }
        const nextTopicsRead: ReadMark = { about: groupProjectId, ok: true };
        if (!sameReadMark(topicsReadRef.current, nextTopicsRead)) {
          topicsReadRef.current = nextTopicsRead;
          setTopicsRead(nextTopicsRead);
        }
        if (open) markTopicRead(groupProjectId, open.topic, open.latestTimestamp);
      }
    } catch {
      ok = false; // telemetry-exempt: read again shortly
      if (current()) {
        const nextFailed = failedRead(topicsReadRef.current, groupProjectId);
        if (!sameReadMark(topicsReadRef.current, nextFailed)) {
          topicsReadRef.current = nextFailed;
          setTopicsRead(nextFailed);
        }
      }
    }

    // Message fetches stay unfiltered: `since` drives unread counts only,
    // the panes still show the full history of the selected channel.
    try {
      const shown = await (selectedTopic === ALL_TOPICS_KEY ? fetchAllMessages(groupProjectId) : fetchTopicMessages(groupProjectId, selectedTopic));
      if (current()) {
        if (!sameMessages(messagesRef.current, shown)) {
          messagesRef.current = shown;
          setMessages(shown);
        }
        const nextMessagesRead: ReadMark = { about: messagesKey, ok: true };
        if (!sameReadMark(messagesReadRef.current, nextMessagesRead)) {
          messagesReadRef.current = nextMessagesRead;
          setMessagesRead(nextMessagesRead);
        }
      }
    } catch {
      ok = false; // telemetry-exempt: read again shortly
      if (current()) {
        const nextFailed = failedRead(messagesReadRef.current, messagesKey);
        if (!sameReadMark(messagesReadRef.current, nextFailed)) {
          messagesReadRef.current = nextFailed;
          setMessagesRead(nextFailed);
        }
      }
    }
    return ok;
  }, [groupProjectId, selectedTopic, messagesKey, fetchDigest, fetchAllMessages, fetchTopicMessages, getLastRead, markTopicRead]);
  useBoardRefresh({ groupProjectId, isRemote: ctx.isRemote, satelliteId: ctx.satelliteId }, loadBoard);

  // Sort messages newest-first by the numeric timestamp embedded in the message ID
  // (msg_<epoch_ms>_<random>) to match the backend's numeric sort order and avoid
  // localeCompare producing wrong results for same-millisecond messages.
  const sortedMessages = useMemo(
    () => messages
      .map((message, index) => ({ message, ts: messageIdTimestamp(message.id), index }))
      .sort((a, b) => (b.ts - a.ts) || (a.index - b.index))
      .map((entry) => entry.message),
    [messages],
  );

  const selectedMessage = useMemo(
    () => messages.find((m) => m.id === selectedMessageId) ?? null,
    [messages, selectedMessageId],
  );
  const selectedMessageHtml = useMemo(
    () => (selectedMessage ? renderMarkdownSafe(selectedMessage.body) : ''),
    [selectedMessage],
  );

  /** Moves to a topic, with nothing open; its messages are listed once they are read. */
  const goTo = useCallback((topic: string) => {
    setSelectedTopic(topic);
    setSelectedMessageId(null);
    setNarrowPane('messages');
  }, []);

  const handleTopicClick = useCallback((topic: string) => {
    goTo(topic);
    // Clear the badge immediately rather than waiting for the next read.
    const open = openChannel(topics, topic);
    if (open) {
      markTopicRead(groupProjectId, open.topic, open.latestTimestamp);
      setTopics((prev) => clearUnread(prev, open));
    }
  }, [topics, groupProjectId, markTopicRead, goTo]);

  const handleWheelContainment = useWheelContainment();

  const handleDeleteMessage = useCallback(async (topic: string, messageId: string) => {
    if (!(await showConfirmDialog('Delete this message?').promise)) return;
    await deleteMessage(groupProjectId, topic, messageId);
    // On a copy the change waits for its host, so the message stays until the host's board says otherwise.
    if (copy) return;
    setMessages((prev) => prev.filter((m) => m.id !== messageId));
    setSelectedMessageId((prev) => (prev === messageId ? null : prev));
  }, [groupProjectId, deleteMessage, copy]);

  const handleDeleteTopic = useCallback(async (topic: string) => {
    if (!(await showConfirmDialog(`Delete the "${topic}" topic and its messages?`).promise)) return;
    await deleteTopic(groupProjectId, topic);
    if (copy) return;
    setTopics((prev) => prev.filter((t) => t.topic !== topic));
    if (selectedTopic === topic) goTo(ALL_TOPICS_KEY);
  }, [groupProjectId, deleteTopic, selectedTopic, copy, goTo]);

  const handleToggleProtection = useCallback(async (topic: string, currentlyProtected: boolean) => {
    await setTopicProtection(groupProjectId, topic, !currentlyProtected);
    if (copy) return;
    setTopics((prev) => prev.map((t) => t.topic === topic ? { ...t, isProtected: !currentlyProtected } : t));
  }, [groupProjectId, setTopicProtection, copy]);

  const [remoteBoardNote, setRemoteBoardNote] = useState<RemoteBoardOutcome | null>(null);
  const handleClearAll = useCallback(async () => {
    if (ctx.remoteBoard) {
      // The computer that holds the board previews exactly what goes; the board refreshes when it says so.
      const note = await runRemoteBoardChange(ctx.remoteBoard, { action: 'clear' });
      if (note) setRemoteBoardNote(note);
      return;
    }
    if (!(await showConfirmDialog('Clear every message? The description, instructions and connections stay.').promise)) return;
    await clearAllMessages(groupProjectId);
    // Known to be empty now, without waiting for the next read.
    setTopics([]);
    setMessages([]);
    setMessagesRead({ about: JSON.stringify([groupProjectId, ALL_TOPICS_KEY]), ok: true });
    goTo(ALL_TOPICS_KEY);
  }, [groupProjectId, clearAllMessages, ctx.remoteBoard, goTo]);

  const handlePostBulletin = async () => {
    const topic = bulletinTopic.trim();
    const body = bulletinBody.trim();
    if (!topic || !body || postingBulletin) return;
    // A failure is shown beside the post box, and what was typed stays.
    await runPost(async () => {
      await postBulletinMessage(groupProjectId, topic, body);
      setBulletinTopic('');
      setBulletinBody('');
    }, (err) => (errorText(err).includes(GROUP_SAVED_ON_HOST_MESSAGE) ? GROUP_SAVED_ON_HOST_MESSAGE : `Not posted. ${errorText(err)}`));
  };

  const narrow = columns.mode === 'narrow';
  const showTopics = !narrow || (!selectedMessage && narrowPane === 'topics');
  const showMessages = !narrow || (!selectedMessage && narrowPane === 'messages');
  // A collapsed message list has nothing to fill, so its preview stays.
  const showDetail = columns.mode === 'wide' || !!selectedMessage || (columns.mode === 'medium' && messagesCollapsed);

  const totalMessages = topics.reduce((sum, t) => sum + t.messageCount, 0);

  return (
    <div className="flex flex-col h-full text-ctp-text">
      <BoardHeader
        variant={variant}
        displayName={displayName}
        groupProjectId={groupProjectId}
        update={update}
        onUpdateMetadata={onUpdateMetadata}
        notificationLabel={project ? postNotificationLabel(project) : 'Loading post notifications...'}
        onToggleRetention={() => setShowRetentionSettings((v) => !v)}
        showRetentionSettings={showRetentionSettings}
        onClearAll={() => void handleClearAll()}
        clearAllDisabledReason={hostOnlyReason}
        actions={headerActions}
      />

      {project && copy && (
        <div className="px-3 py-1.5 border-b border-surface-0 text-xs text-ctp-overlay1" data-testid="group-project-copy-note">
          <p>{hostLine(project)}</p>
          <p>
            {readOnly
              ? `Read-only: ${hostName} left your network. Saved messages stay readable, and you can’t post.`
              : `This is a copy. Only ${hostName} can clear the board or change retention.`}
          </p>
          <GroupOperationStatus groupProjectId={groupProjectId} sections={['cleanup']} label="Cleanup changes" />
        </div>
      )}

      {ctx.remoteBoard && remoteBoardNote && (
        <div className="px-3 py-1.5 border-b border-surface-0">
          <RemoteBoardNote remote={ctx.remoteBoard} outcome={remoteBoardNote} onChange={setRemoteBoardNote} testId="group-project-remote-board-note" />
        </div>
      )}

      {showRetentionSettings && <RetentionSettings groupProjectId={groupProjectId} disabledReason={hostOnlyReason} remote={ctx.remoteBoard} />}

      {/* Post to the board */}
      <div className="flex items-start gap-2 px-3 py-2 border-b border-surface-0">
        {/* FIELD is full width, so the box around it sets the width. */}
        <div className="w-28 flex-shrink-0">
          <input
            value={bulletinTopic}
            onChange={(e) => setBulletinTopic(e.target.value)}
            placeholder="Topic"
            aria-label="Bulletin topic"
            className={`${FIELD} h-7`}
          />
        </div>
        <textarea
          value={bulletinBody}
          onChange={(e) => setBulletinBody(e.target.value)}
          placeholder="Post a message to the board"
          aria-label="Bulletin message"
          rows={2}
          className={`${FIELD} py-1.5 min-w-0 flex-1 resize-none`}
        />
        <Button
          kind="primary"
          onClick={() => void handlePostBulletin()}
          disabled={!bulletinTopic.trim() || !bulletinBody.trim() || postingBulletin || readOnly}
        >
          {postingBulletin ? 'Posting…' : 'Post'}
        </Button>
      </div>
      {postError && <div role="alert" className="px-3 py-1 text-xs text-ctp-error border-b border-surface-0">{postError}</div>}
      {project?.network?.role === 'replica' && project.network.state === 'cached' && (
        <div className="px-3 py-1 text-xs text-ctp-overlay1 border-b border-surface-0">
          {hostName} is offline. A post waits for it and is not on the board until it returns.
        </div>
      )}

      {settingsBand}

      {/* Topics, messages and the open message */}
      {narrow && (
        <div className="h-9 flex-shrink-0 flex items-center gap-2 px-3 border-b border-surface-0 text-xs text-ctp-subtext1" data-testid="group-project-narrow-bar">
          {selectedMessage ? (
            <Button kind="quiet" className="-ml-2" onClick={() => setSelectedMessageId(null)}>Back to messages</Button>
          ) : (
            <>
              <span className="min-w-0 truncate">{showTopics ? 'Topics' : selectedTopic === ALL_TOPICS_KEY ? 'All topics' : selectedTopic}</span>
              <Button className="ml-auto" onClick={() => setNarrowPane(showTopics ? 'messages' : 'topics')}>{showTopics ? 'Show messages' : 'Choose topic'}</Button>
            </>
          )}
        </div>
      )}
      <div ref={panes} className="flex flex-1 min-h-0" data-testid="group-project-panes" data-layout={columns.mode}>
        {showTopics && <GroupProjectPanelSidebar
          width={columns.topics}
          fill={narrow}
          collapsed={topicsCollapsed}
          onResize={(delta) => resizeTopics(delta, columns.topics)}
          onToggleCollapse={toggleTopicsCollapse}
        >
          <div className="h-[30px] flex items-center px-3 text-xs text-ctp-overlay1 sticky top-0 z-10 bg-ctp-mantle">Topics</div>
          <ul className="px-1.5 pb-1.5">
            <li>
              <button
                onClick={() => handleTopicClick(ALL_TOPICS_KEY)}
                aria-current={selectedTopic === ALL_TOPICS_KEY || undefined}
                className={`w-full h-[30px] flex items-center gap-2 px-1.5 rounded-md text-left hover:bg-surface-0 ${selectedTopic === ALL_TOPICS_KEY ? 'bg-surface-0 text-ctp-text' : 'text-ctp-subtext1'}`}
              >
                <span className="text-[13px] flex-1 truncate">All</span>
                {topicsState === 'read' && <span className="text-xs text-ctp-overlay1">{totalMessages}</span>}
              </button>
            </li>
            {topics.map((t) => (
              <TopicRow
                key={t.topic}
                topic={t}
                selected={selectedTopic === t.topic}
                onSelect={() => handleTopicClick(t.topic)}
                onToggleProtection={() => void handleToggleProtection(t.topic, !!t.isProtected)}
                onDelete={() => void handleDeleteTopic(t.topic)}
              />
            ))}
          </ul>
          {topics.length === 0 && (
            <div role="status" className="px-3 py-1.5 text-xs text-ctp-overlay1">
              {topicsState === 'loading' ? 'Loading topics…' : topicsState === 'failed' ? 'Couldn’t read the topics. Trying again shortly.' : 'No topics yet'}
            </div>
          )}
        </GroupProjectPanelSidebar>}

        {showMessages && <GroupProjectPanelSidebar
          width={columns.messages}
          fill={!showDetail}
          collapsed={messagesCollapsed}
          onResize={(delta) => resizeMessages(delta, columns.messages)}
          onToggleCollapse={toggleMessagesCollapse}
        >
          {sortedMessages.length === 0 ? (
            <div role="status" className="px-3 py-2 text-xs text-ctp-overlay1">
              {messagesState === 'loading' ? 'Loading messages…' : messagesState === 'failed' ? 'Couldn’t read the messages. Trying again shortly.'
                : selectedTopic === ALL_TOPICS_KEY ? 'No messages yet' : `No messages in ${selectedTopic}`}
            </div>
          ) : (
            <ul className="p-1.5">
              {sortedMessages.map((m) => (
                <MessageRow
                  key={m.id}
                  message={m}
                  selected={selectedMessageId === m.id}
                  onSelect={setSelectedMessageId}
                  onDelete={handleDeleteMessage}
                />
              ))}
            </ul>
          )}
        </GroupProjectPanelSidebar>}

        {showDetail && <div
          className="flex-1 min-w-0 overflow-y-auto px-3 py-2"
          onWheel={handleWheelContainment}
          data-testid="group-project-message-detail-scroll"
        >
          {selectedMessage ? (
            <div>
              <div className="h-[30px] flex items-center gap-2 min-w-0">
                <span className="text-[13px] font-medium text-ctp-text truncate">{selectedMessage.sender}</span>
                <span className="text-xs text-ctp-overlay1 flex-shrink-0">
                  {selectedMessage.pending ? `Waiting for ${selectedMessage.pending.waitingFor}` : formatTime(selectedMessage.timestamp)}
                </span>
                {selectedTopic === ALL_TOPICS_KEY && (
                  <span className="text-xs text-ctp-overlay1 truncate">in {selectedMessage.topic}</span>
                )}
                {!selectedMessage.pending && (
                  <span className="ml-auto">
                    <IconButton label="Delete message" onClick={() => void handleDeleteMessage(selectedMessage.topic, selectedMessage.id)}>
                      <TrashIcon />
                    </IconButton>
                  </span>
                )}
              </div>
              <div
                className="border-t border-surface-0 pt-2 mt-1 text-[13px] prose prose-sm prose-invert max-w-none break-words"
                dangerouslySetInnerHTML={{ __html: selectedMessageHtml }}
              />
            </div>
          ) : (
            <div className="text-xs text-ctp-overlay1">Select a message</div>
          )}
        </div>}
      </div>


      <ProjectScopeLine ctx={ctx} />
      <div className="h-[30px] flex items-center px-3 border-t border-surface-0 text-xs text-ctp-overlay1 flex-shrink-0">
        {members.length} {members.length === 1 ? 'agent' : 'agents'} connected
      </div>

    </div>
  );
}

/** One message preview row, memoized so typing in the post box does not re-parse every row's markdown. */
const MessageRow = React.memo(function MessageRow({ message: m, selected, onSelect, onDelete }: {
  message: BulletinMessage;
  selected: boolean;
  onSelect: (id: string) => void;
  onDelete: (topic: string, id: string) => Promise<void>;
}) {
  const previewHtml = useMemo(() => renderMarkdownSafe(m.body.slice(0, 80)), [m.body]);
  return (
    <li className={`group/msg relative rounded-md hover:bg-surface-0 ${selected ? 'bg-surface-0' : ''}`}>
      <button
        onClick={() => onSelect(m.id)}
        aria-current={selected || undefined}
        className="w-full text-left px-1.5 py-1.5"
      >
        <div className="flex items-center gap-2 pr-7">
          <span className="text-xs font-medium text-ctp-text truncate">{senderShort(m.sender)}</span>
          <span className="ml-auto text-xs text-ctp-overlay1 flex-shrink-0">
            {m.pending ? `Waiting for ${m.pending.waitingFor}` : formatTime(m.timestamp)}
          </span>
        </div>
        <div
          className="text-xs text-ctp-overlay1 truncate mt-0.5 prose prose-xs prose-invert max-w-none [&>*]:inline [&>*]:m-0"
          dangerouslySetInnerHTML={{ __html: previewHtml }}
        />
      </button>
      {!m.pending && (
        <span className="absolute top-0.5 right-0.5 hidden group-hover/msg:block group-focus-within/msg:block">
          <IconButton label="Delete message" onClick={(e) => { e.stopPropagation(); void onDelete(m.topic, m.id); }}>
            <TrashIcon />
          </IconButton>
        </span>
      )}
    </li>
  );
});

/** One topic: name (with a shield when protected) and its count, or how many are new. */
function TopicRow({ topic: t, selected, onSelect, onToggleProtection, onDelete }: {
  topic: TopicDigest;
  selected: boolean;
  onSelect: () => void;
  onToggleProtection: () => void;
  onDelete: () => void;
}) {
  return (
    <li className={`group/topic relative rounded-md hover:bg-surface-0 ${selected ? 'bg-surface-0' : ''}`}>
      <button
        onClick={onSelect}
        aria-current={selected || undefined}
        className={`w-full h-[30px] flex items-center gap-1.5 px-1.5 text-left ${selected ? 'text-ctp-text' : 'text-ctp-subtext1'}`}
      >
        {t.isProtected && <span className="text-ctp-overlay1 flex-shrink-0" aria-label="Protected" title="Protected: retention keeps its messages"><ShieldIcon size={12} /></span>}
        <span className="text-[13px] flex-1 truncate">{t.topic}</span>
        {t.newMessageCount > 0 ? (
          <span className="text-xs font-medium text-ctp-text flex-shrink-0 group-hover/topic:hidden group-focus-within/topic:hidden" data-testid="group-project-topic-unread">
            {t.newMessageCount} new
          </span>
        ) : (
          <span className="text-xs text-ctp-overlay1 flex-shrink-0 group-hover/topic:hidden group-focus-within/topic:hidden">{t.messageCount}</span>
        )}
      </button>
      <span className="absolute inset-y-0 right-0.5 hidden group-hover/topic:flex group-focus-within/topic:flex items-center">
        <IconButton
          label="Protect topic"
          tooltip={t.isProtected ? 'Protected: retention keeps its messages. Click to unprotect.' : 'Protect topic: retention keeps its messages'}
          pressed={!!t.isProtected}
          onClick={(e) => { e.stopPropagation(); onToggleProtection(); }}
        >
          <ShieldIcon />
        </IconButton>
        <IconButton label="Delete topic" tooltip={`Delete ${t.topic} and its messages`} onClick={(e) => { e.stopPropagation(); onDelete(); }}>
          <TrashIcon />
        </IconButton>
      </span>
    </li>
  );
}

/* ---------- Header ---------- */

function BoardHeader({
  variant,
  displayName,
  groupProjectId,
  update,
  onUpdateMetadata,
  notificationLabel,
  onToggleRetention,
  showRetentionSettings,
  onClearAll,
  clearAllDisabledReason,
  actions,
}: {
  variant: 'card' | 'workspace';
  displayName: string;
  groupProjectId: string;
  update: GroupProjectContextValue['update'];
  onUpdateMetadata?: (updates: Record<string, unknown>) => void;
  notificationLabel: string;
  onToggleRetention: () => void;
  showRetentionSettings: boolean;
  onClearAll: () => void;
  clearAllDisabledReason: string | null;
  actions?: React.ReactNode;
}) {
  const [editing, setEditing] = useState(false);
  const [editName, setEditName] = useState('');

  const handleSaveEdit = async () => {
    const trimmed = editName.trim();
    if (trimmed && trimmed !== displayName) {
      await update(groupProjectId, { name: trimmed });
      onUpdateMetadata?.({ name: trimmed });
    }
    setEditing(false);
  };

  return (
    <div className="h-[30px] flex items-center gap-1 pl-3 pr-1.5 border-b border-surface-0 flex-shrink-0">
      {variant === 'card' && (editing ? (
        <input
          type="text"
          value={editName}
          onChange={(e) => setEditName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void handleSaveEdit();
            if (e.key === 'Escape') setEditing(false);
          }}
          onBlur={handleSaveEdit}
          aria-label="Group project name"
          className={`${FIELD} h-6 text-[13px] max-w-[240px]`}
          autoFocus
        />
      ) : (
        <Tooltip content="Rename">
          <button
            onClick={() => { setEditName(displayName); setEditing(true); }}
            className="h-6 px-1.5 -ml-1.5 rounded-md text-[13px] font-medium text-ctp-text hover:bg-surface-0 truncate min-w-0"
          >
            {displayName}
          </button>
        </Tooltip>
      ))}
      <span className="flex-1" />
      <Tooltip content={clearAllDisabledReason ?? 'Delete every message on the board'}>
        <Button kind="danger" onClick={onClearAll} disabled={!!clearAllDisabledReason} data-testid="group-project-clear-all">
          Clear all messages
        </Button>
      </Tooltip>
      <IconButton label="Retention settings" pressed={showRetentionSettings} onClick={onToggleRetention}><GearIcon /></IconButton>
      <Tooltip content={`${notificationLabel}. Saved configuration, not confirmation that messages reached members on other computers.`}>
        <span role="status" aria-label="Post notifications" tabIndex={0} className="min-w-0 truncate rounded-sm text-xs text-ctp-subtext1 focus-visible:outline focus-visible:outline-1 focus-visible:outline-ctp-accent">{notificationLabel}</span>
      </Tooltip>
      {actions}
    </div>
  );
}
