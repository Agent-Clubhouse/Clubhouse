/**
 * Pure derivations from a ChatViewState into what ChatView renders. Kept out
 * of the components so the grouping rules are testable on fixture streams.
 *
 * Every downgrade here reads ChatCapabilities, never the provider or driver
 * id (docs/structured-chat-research.md §7, "Capabilities, not provider checks").
 */

import { PERMISSION_LEVEL_LABELS, isHumanArtifactPart, messageDisplay, stripTaskMarker } from '../../../../shared/chat';
import type { ChatCapabilities, PermissionLevel, ToolCallContent } from '../../../../shared/chat';
import type { ChatItem, ChatViewState, PendingPermission, PlanDocumentItem, SubagentInfo, ToolCallItem, TurnEndItem } from '../../../stores/chatStore';

// ── Stream blocks ───────────────────────────────────────────────────────────

export interface ItemBlock {
  type: 'item';
  key: string;
  item: ChatItem;
  /** The hidden tool call a question row or plan card stands for, so its error still shows. */
  tool?: ToolCallItem;
}
/** A run of read-only tool calls, shown as one "Explored" row. `items` also has the thoughts between them, in order. */
export interface ExploreBlock { type: 'explore'; key: string; tools: ToolCallItem[]; items: ChatItem[] }
/** A run of tool calls, shown as one "Made 6 tool calls" row (#2664). `items` also has the thoughts between them, in order. */
export interface GroupBlock { type: 'group'; key: string; tools: ToolCallItem[]; items: ChatItem[] }
/** A subagent with its own work folded underneath. */
export interface SubagentBlock { type: 'subagent'; key: string; info: SubagentInfo; tool?: ToolCallItem; children: ChatItem[] }
export type StreamBlock = ItemBlock | ExploreBlock | GroupBlock | SubagentBlock;

/** Saved settlement notices remove a silent-progress hint on live updates and transcript reloads. */
export function dispatcherRecoveryNotices(items: readonly ChatItem[]): { hidden: Set<string>; actionableId?: string } {
  const hidden = new Set<string>();
  let settled = false;
  let actionableId: string | undefined;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.kind !== 'notice') continue;
    if (item.code === 'dispatcher_work_progress_resumed' || item.code === 'dispatcher_work_silence_ended') { hidden.add(item.id); settled = true; }
    else if (item.code === 'dispatcher_work_started_fresh') settled = true;
    else if (item.code === 'dispatcher_work_silent' || item.code === 'dispatcher_restart_needed') {
      if (settled && item.code === 'dispatcher_work_silent') hidden.add(item.id);
      if (!settled && !actionableId) actionableId = item.id;
    }
  }
  return { hidden, actionableId };
}

const READ_ONLY_KINDS = new Set(['read', 'search', 'fetch', 'think']);

function isReadOnlyTool(tool: ToolCallItem): boolean {
  return READ_ONLY_KINDS.has(tool.toolKind) && !tool.content.some((c) => c.type === 'diff' || c.type === 'terminal');
}

/** A command that exited non-zero failed, whatever status its driver reported. */
function exitedNonZero(tool: ToolCallItem): boolean {
  const exit = terminalExitCode(tool);
  return exit !== undefined && exit !== 0;
}

export interface StreamBlockOptions {
  mediaVisible?: boolean;
  /** Tool calls with a permission request still open: these stay out of a group. */
  awaitingApproval?: ReadonlySet<string>;
  /** Precomputed recovery-notice scan, so callers that also inspect it avoid scanning twice. */
  recovery?: ReturnType<typeof dispatcherRecoveryNotices>;
}

/**
 * How an item takes part in a group (docs/mobile-control-v1.md, "Chat reading
 * rules"): 'counted' can start or extend one, 'carried' is kept in one, in
 * order, only when something counted follows, and null ends one. A message,
 * from anyone, is always null: it stays visible where it arrived (#3614).
 */
function groupRole(item: ChatItem, opts: StreamBlockOptions): 'counted' | 'carried' | null {
  switch (item.kind) {
    case 'tool_call':
      if (item.status === 'failed' || exitedNonZero(item)) return null;
      if (opts.awaitingApproval?.has(item.toolCallId)) return null;
      if (opts.mediaVisible && item.media?.length) return null;
      return 'counted';
    case 'thought':
      return 'carried';
    case 'agent_message':
      return !item.text && !item.streaming ? 'carried' : null;
    default:
      return null;
  }
}

/**
 * Turn the flat item list into render blocks.
 *
 * - With `subagents: 'full'`, items tagged with a known subagent move under
 *   that subagent's card, which replaces its parent tool call. With 'ids_only'
 *   or 'none' they stay in the main stream as ordinary rows.
 * - Two or more adjacent tool calls fold into one row: an ExploreBlock when
 *   all are read-only tools, else a GroupBlock. Anything
 *   the user should see or act on ends the run and stays in place (groupRole).
 */
export function buildStreamBlocks(state: Pick<ChatViewState, 'items' | 'subagents' | 'capabilities'>, opts: StreamBlockOptions = {}): StreamBlock[] {
  const { subagents } = state;
  const recovery = opts.recovery ?? dispatcherRecoveryNotices(state.items);
  const items = recovery.hidden.size ? state.items.filter((item) => !recovery.hidden.has(item.id)) : state.items;
  const nestSubagents = state.capabilities?.subagents === 'full';

  const childrenOf = new Map<string, ChatItem[]>();
  const byParentTool = new Map<string, SubagentInfo>();
  if (nestSubagents) {
    for (const info of Object.values(subagents)) {
      childrenOf.set(info.subagentId, []);
      if (info.parentToolCallId) byParentTool.set(info.parentToolCallId, info);
    }
  }

  const top: Array<ChatItem | SubagentBlock> = [];
  const placed = new Set<string>();
  const placeSubagent = (info: SubagentInfo, tool?: ToolCallItem) => {
    placed.add(info.subagentId);
    top.push({ type: 'subagent', key: `sub:${info.subagentId}`, info, ...(tool && { tool }), children: childrenOf.get(info.subagentId) ?? [] });
  };

  // A question row or plan card already stands for its tool call (Claude's
  // AskUserQuestion, ExitPlanMode); don't show the call's raw input as well.
  const shownElsewhere = new Set<string>();
  for (const item of items) {
    if ((item.kind === 'question' || item.kind === 'plan_document') && item.toolCallId) shownElsewhere.add(item.toolCallId);
  }
  // ...but its outcome (a denial message, an error) shows on the row that stands for it.
  const standIns = new Map<string, ToolCallItem>();

  for (const item of items) {
    if (item.kind === 'tool_call' && shownElsewhere.has(item.toolCallId)) {
      standIns.set(item.toolCallId, item);
      continue;
    }
    const subId = 'subagentId' in item ? item.subagentId : undefined;
    if (nestSubagents && subId && childrenOf.has(subId)) {
      childrenOf.get(subId)!.push(item);
      // A subagent without a parent tool call appears where its work starts.
      if (!placed.has(subId)) placeSubagent(subagents[subId]);
      continue;
    }
    if (nestSubagents && item.kind === 'tool_call' && byParentTool.has(item.toolCallId)) {
      const info = byParentTool.get(item.toolCallId)!;
      if (!placed.has(info.subagentId)) placeSubagent(info, item);
      continue;
    }
    top.push(item);
  }

  const blocks: StreamBlock[] = [];
  let run: ChatItem[] = [];
  let counted = 0;
  let carried: ChatItem[] = [];
  const pushItem = (item: ChatItem) => {
    const tool = (item.kind === 'question' || item.kind === 'plan_document') && item.toolCallId ? standIns.get(item.toolCallId) : undefined;
    blocks.push(tool ? { type: 'item', key: item.id, item, tool } : { type: 'item', key: item.id, item });
  };
  const flush = () => {
    if (counted >= 2) {
      const tools = run.filter((i): i is ToolCallItem => i.kind === 'tool_call');
      // One key whichever it is, so a row that grows into a group keeps its open state.
      const key = `run:${run[0].id}`;
      if (tools.every(isReadOnlyTool)) blocks.push({ type: 'explore', key, tools, items: run });
      else blocks.push({ type: 'group', key, tools, items: run });
    } else {
      run.forEach(pushItem);
    }
    carried.forEach(pushItem);
    run = [];
    counted = 0;
    carried = [];
  };
  const runSubagent = () => (run[0] && 'subagentId' in run[0] ? run[0].subagentId : undefined);
  for (const entry of top) {
    if ('type' in entry && entry.type === 'subagent') {
      flush();
      blocks.push(entry);
      continue;
    }
    const item = entry as ChatItem;
    const role = groupRole(item, opts);
    // Inline work by different subagents stays apart, so a jump to one finds it.
    if (counted > 0 && ('subagentId' in item ? item.subagentId : undefined) !== runSubagent()) flush();
    if (role === 'counted') {
      run.push(...carried, item);
      carried = [];
      counted++;
    } else if (role === 'carried' && counted > 0) {
      carried.push(item);
    } else {
      flush();
      pushItem(item);
    }
  }
  flush();
  return blocks;
}

/** "Made 6 tool calls", or "Making 1 tool call" while one runs. */
export function groupLabel(toolCount: number, running: boolean): string {
  return `${running ? 'Making' : 'Made'} ${toolCount} ${toolCount === 1 ? 'tool call' : 'tool calls'}`;
}

/** Everything in a group as plain text, built only when the user copies it. */
export function groupCopyText(items: ChatItem[]): string {
  const sections: string[] = [];
  for (const item of items) {
    if (item.kind === 'thought' && item.text) sections.push(item.text);
    else if (item.kind === 'tool_call') {
      const diffs = diffContent(item).map((d) => `${d.path}\n${d.unifiedDiff ?? d.newText ?? ''}`);
      const output = terminalOutput(item);
      const label = output === undefined ? item.title : `$ ${commandOf(item)}`;
      sections.push([label, ...diffs, output ?? toolResultText(item)].filter(Boolean).join('\n'));
    }
  }
  return sections.join('\n\n');
}

/**
 * Previous and next land on what the agent wrote for the user and on messages
 * routed from others, one stop per item (docs/mobile-control-v1.md, "Chat
 * reading rules"): not tools, thoughts, your own messages or a subagent's work.
 */
export function isNavigationStop(block: StreamBlock): boolean {
  if (block.type !== 'item') return false;
  const { item } = block;
  if (item.kind === 'plan_document' || item.kind === 'question') return true;
  if (item.kind === 'user_message') return messageDisplay(item).from === 'others';
  return item.kind === 'agent_message' && !item.subagentId && stripTaskMarker(item.text).trim() !== '';
}

/** Failed output past this many lines starts collapsed, with its last line showing. */
export const FAILED_OUTPUT_OPEN_LINES = 6;

/** Count only far enough to decide whether the card starts collapsed. */
export function isLongFailedOutput(text: string): boolean {
  let lines = 0;
  for (let start = 0; start < text.length;) {
    const newline = text.indexOf('\n', start);
    const end = newline < 0 ? text.length : newline;
    if (text.slice(start, end).trim()) lines++;
    if (lines > FAILED_OUTPUT_OPEN_LINES) return true;
    start = end + 1;
  }
  return false;
}

/** Locate the last nonblank line, but keep its original spaces and CR in the preview. */
export function lastOutputLine(text: string): string {
  const contentEnd = text.trimEnd().length;
  let start = 0;
  while (start < contentEnd) {
    const newline = text.indexOf('\n', start);
    if (newline < 0) return text.slice(start);
    if (newline >= contentEnd) return text.slice(start, newline);
    start = newline + 1;
  }
  return '';
}

/** "Explored 3 files, 2 searches". */
export function exploreLabel(tools: ToolCallItem[], running: boolean): string {
  let files = 0;
  let searches = 0;
  let other = 0;
  for (const t of tools) {
    if (t.toolKind === 'read') files++;
    else if (t.toolKind === 'search') searches++;
    else other++;
  }
  const parts: string[] = [];
  if (files) parts.push(`${files} ${files === 1 ? 'file' : 'files'}`);
  if (searches) parts.push(`${searches} ${searches === 1 ? 'search' : 'searches'}`);
  if (other) parts.push(`${other} ${other === 1 ? 'lookup' : 'lookups'}`);
  return `${running ? 'Exploring' : 'Explored'} ${parts.join(', ')}`;
}

/** The target to show next to a tool's verb: first location, else the title. */
export function toolTarget(tool: ToolCallItem): string {
  return tool.locations?.[0]?.path ?? tool.title;
}

/**
 * Tool cards in the transcript start collapsed to one row (#2110). Failed calls
 * start open so the error and output are in view, and so do calls waiting for
 * approval, so you can see what you're approving. Running calls stay collapsed:
 * their live output is what floods the transcript. A row the user toggled keeps
 * the user's choice; otherwise it follows the status, so a running call that
 * fails opens itself.
 */
export function toolOpenByDefault(status: ToolCallItem['status']): boolean {
  return status === 'failed' || status === 'pending';
}

/**
 * Server and tool of an MCP call, from the `mcp__<server>__<tool>` name every
 * driver reports. Tool names can contain `__` (Clubhouse's own
 * `group__<project>__post_bulletin`), so the longest known server name wins,
 * and without one the name splits at the first `__` after the prefix.
 */
export function mcpTool(tool: ToolCallItem, servers?: ReadonlyArray<{ name: string }> | null): { server: string; tool: string } | null {
  const name = tool.toolName ?? '';
  if (!name.startsWith('mcp__')) return null;
  const rest = name.slice('mcp__'.length);
  const known = (servers ?? [])
    .map((s) => s.name)
    .filter((n) => n && rest.startsWith(`${n}__`) && rest.length > n.length + 2)
    .sort((a, b) => b.length - a.length)[0];
  if (known) return { server: known, tool: rest.slice(known.length + 2) };
  const m = /^(.+?)__(.+)$/.exec(rest);
  return m ? { server: m[1], tool: m[2] } : null;
}

/** The tool's input as an object with at least one key, else null. */
export function toolArgs(tool: ToolCallItem): Record<string, unknown> | null {
  const input = tool.rawInput;
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null;
  return Object.keys(input).length > 0 ? input as Record<string, unknown> : null;
}

/** A one-line hint for a collapsed tool row: the first short string argument. */
export function argSummary(tool: ToolCallItem): string {
  const first = Object.values(toolArgs(tool) ?? {}).find((v): v is string => typeof v === 'string' && v.trim() !== '');
  return first ? first.replace(/\s+/g, ' ').trim() : '';
}

/** Claude wraps tool-level failures in `<tool_use_error>` tags (#2184); show the message alone. */
export function stripToolUseError(text: string): string {
  return text.replace(/<\/?tool_use_error>/g, '');
}

/** What a finished tool returned: its text content, else its raw output. */
export function toolResultText(tool: ToolCallItem): string {
  const text = tool.content
    .filter((c): c is Extract<ToolCallContent, { type: 'text' }> => c.type === 'text')
    .map((c) => stripToolUseError(c.text))
    .join('\n');
  if (text) return text;
  if (tool.rawOutput === undefined || tool.rawOutput === null) return '';
  return typeof tool.rawOutput === 'string' ? tool.rawOutput : JSON.stringify(tool.rawOutput, null, 2);
}

/**
 * The tool's error for display, unless `shown` (what the card already shows)
 * is that same message: drivers often send a failure's message as both the
 * result and the error (#2182). Only the same text, whitespace aside, counts:
 * a result that merely mentions the error's words doesn't hide it.
 */
export function toolErrorText(tool: ToolCallItem, shown = ''): string | undefined {
  if (!tool.error) return undefined;
  const error = stripToolUseError(tool.error);
  const squash = (s: string) => s.replace(/\s+/g, ' ').trim();
  const message = squash(error);
  if (!message) return undefined;
  return squash(stripToolUseError(shown)) === message ? undefined : error;
}

export function diffContent(tool: ToolCallItem): Array<Extract<ToolCallContent, { type: 'diff' }>> {
  return tool.content.filter((c): c is Extract<ToolCallContent, { type: 'diff' }> => c.type === 'diff');
}

/** Grouping needs only the last terminal chunk, even if it has no exit code. */
export function terminalExitCode(tool: ToolCallItem): number | undefined {
  for (let i = tool.content.length - 1; i >= 0; i--) {
    const chunk = tool.content[i];
    if (chunk.type === 'terminal') return chunk.exitCode;
  }
}

function terminalCommand(tool: ToolCallItem): string | undefined {
  for (const chunk of tool.content) {
    if (chunk.type === 'terminal' && chunk.command) return chunk.command;
  }
}

/** Only display and copy need the joined output. An empty terminal differs from no terminal. */
export function terminalOutput(tool: ToolCallItem): string | undefined {
  const chunks: string[] = [];
  for (const chunk of tool.content) {
    if (chunk.type === 'terminal') chunks.push(chunk.output);
  }
  return chunks.length ? chunks.join('') : undefined;
}

/** The command a tool ran, from its terminal content or its raw input. */
export function commandOf(tool: ToolCallItem): string {
  const command = terminalCommand(tool);
  if (command) return command;
  const input = tool.rawInput as { command?: unknown } | undefined;
  if (input && typeof input.command === 'string') return input.command;
  return tool.title;
}

/** Longest accessible name built from content (a command, a path, a prompt), ellipsis included. */
export const ACCESSIBLE_NAME_MAX = 80;

/**
 * A short name for content that can run to kilobytes (a heredoc command, a
 * long prompt): its first line, cut to `max` characters with an ellipsis when
 * anything is left out. Screen readers read a button's whole name, and role
 * queries match against it, so content never goes into one in full.
 */
export function shortName(text: string, max = ACCESSIBLE_NAME_MAX): string {
  const all = text.trim();
  const first = all.split('\n', 1)[0].trimEnd();
  // Count and cut by code points, so an emoji or other astral character is never split in half.
  const chars = Array.from(first);
  if (first.length === all.length && chars.length <= max) return first;
  return `${chars.slice(0, max - 1).join('').trimEnd()}…`;
}

// ── Diffs ───────────────────────────────────────────────────────────────────

export interface DiffLine {
  type: 'add' | 'del' | 'ctx' | 'hunk';
  text: string;
  oldNo?: number;
  newNo?: number;
}

export function parseUnifiedDiff(raw: string): DiffLine[] {
  const out: DiffLine[] = [];
  let oldNo = 0;
  let newNo = 0;
  for (const line of raw.split('\n')) {
    if (line.startsWith('---') || line.startsWith('+++') || line.startsWith('diff ') || line.startsWith('index ')) continue;
    if (line.startsWith('@@')) {
      const m = line.match(/@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (m) { oldNo = Number(m[1]); newNo = Number(m[2]); }
      out.push({ type: 'hunk', text: line });
    } else if (line.startsWith('+')) {
      out.push({ type: 'add', text: line.slice(1), newNo: newNo++ });
    } else if (line.startsWith('-')) {
      out.push({ type: 'del', text: line.slice(1), oldNo: oldNo++ });
    } else if (line.startsWith(' ')) {
      out.push({ type: 'ctx', text: line.slice(1), oldNo: oldNo++, newNo: newNo++ });
    }
  }
  return out;
}

/** A text's lines. A final newline ends the last line rather than starting an empty one. */
function textLines(text: string | undefined): string[] {
  if (!text) return [];
  const lines = text.split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Line diff of old/new text (LCS). Fine for the edit sizes a single tool call makes. */
export function diffTexts(oldText: string | undefined, newText: string | undefined, startLine = 1): DiffLine[] {
  const a = textLines(oldText);
  const b = textLines(newText);
  if (a.length * b.length > 4_000_000) {
    // Too large to diff in the renderer: show it as a replace.
    return [
      ...a.map((text, i) => ({ type: 'del' as const, text, oldNo: startLine + i })),
      ...b.map((text, i) => ({ type: 'add' as const, text, newNo: startLine + i })),
    ];
  }
  const dp: Uint32Array[] = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      out.push({ type: 'ctx', text: a[i], oldNo: startLine + i, newNo: startLine + j }); i++; j++;
    } else if (i < a.length && (j >= b.length || dp[i + 1][j] >= dp[i][j + 1])) {
      // Removals before additions, as in a unified diff.
      out.push({ type: 'del', text: a[i], oldNo: startLine + i }); i++;
    } else {
      out.push({ type: 'add', text: b[j], newNo: startLine + j }); j++;
    }
  }
  return out;
}

export function diffLines(diff: Extract<ToolCallContent, { type: 'diff' }>, startLine?: number): DiffLine[] {
  if (diff.unifiedDiff) return parseUnifiedDiff(diff.unifiedDiff);
  return diffTexts(diff.oldText, diff.newText, startLine);
}

export function diffStats(lines: DiffLine[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const l of lines) {
    if (l.type === 'add') added++;
    else if (l.type === 'del') removed++;
  }
  return { added, removed };
}

// ── Composer and dock ───────────────────────────────────────────────────────

export type SendAction = 'send' | 'steer' | 'stop_and_send' | 'queue';

export interface ComposerModes {
  /** What Enter does. */
  primary: SendAction;
  /** What Cmd+Enter (Ctrl+Enter off macOS) does, or null when there's no second action. */
  secondary: SendAction | null;
  /** Stop (Esc) cancels the running turn. */
  canStop: boolean;
}

/**
 * Idle: Enter sends. Running: Enter steers when the driver can, otherwise
 * "Stop and send" when it can interrupt, otherwise it queues. Cmd+Enter
 * (Ctrl+Enter off macOS) queues when any queue exists. Shift+Enter is always a newline.
 */
export function composerModes(caps: ChatCapabilities | null, running: boolean): ComposerModes {
  if (!running) return { primary: 'send', secondary: null, canStop: false };
  const canQueue = !!caps && caps.queue !== 'none';
  const canStop = !!caps?.interrupt;
  if (caps?.steer) return { primary: 'steer', secondary: canQueue ? 'queue' : null, canStop };
  if (canStop) return { primary: 'stop_and_send', secondary: canQueue ? 'queue' : null, canStop };
  return { primary: 'queue', secondary: null, canStop };
}

export const LEVEL_LABELS: Readonly<Record<PermissionLevel, string>> = PERMISSION_LEVEL_LABELS;


export function isRunningState(state: ChatViewState['state']): boolean {
  return state === 'running' || state === 'waiting_permission' || state === 'waiting_input';
}

/**
 * The session is over: it slept or stopped, or it failed with a fatal error.
 * A turn that ended in error leaves the session alive, so it isn't "ended".
 */
export function isSessionEnded(state: ChatViewState): boolean {
  if (state.state === 'sleeping') return true;
  if (state.state !== 'error') return false;
  for (let i = state.items.length - 1; i >= 0; i--) {
    const it = state.items[i];
    if (it.kind === 'error') return it.fatal;
    if (it.kind === 'turn_end' || it.kind === 'user_message') return false;
  }
  return false;
}

/** The last item of a kind that belongs to a tool call; none without the call's id. */
function lastItemOf<K extends 'tool_call' | 'plan_document'>(items: ChatItem[], kind: K, toolCallId: string | undefined): Extract<ChatItem, { kind: K }> | undefined {
  if (!toolCallId) return undefined;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind === kind && 'toolCallId' in it && it.toolCallId === toolCallId) return it as Extract<ChatItem, { kind: K }>;
  }
  return undefined;
}

/**
 * The file changes a permission request would allow: the diff content of its
 * tool call, whichever driver supplied it (Claude from the tool input,
 * Copilot from the permission request's diff). Empty when there's nothing to preview.
 */
export function diffsForRequest(items: ChatItem[], req: PendingPermission): Array<Extract<ToolCallContent, { type: 'diff' }>> {
  const tool = lastItemOf(items, 'tool_call', req.toolCallId);
  return tool ? diffContent(tool) : [];
}

/** A command from a tool input: a string, or an argv array (Codex). */
function inputCommand(input: unknown): string | undefined {
  if (typeof input !== 'object' || input === null) return undefined;
  const cmd = (input as { command?: unknown }).command;
  if (typeof cmd === 'string' && cmd.trim()) return cmd;
  if (Array.isArray(cmd) && cmd.length > 0 && cmd.every((c) => typeof c === 'string')) return cmd.join(' ');
  return undefined;
}

/**
 * The command a permission request would run, so the card never asks to
 * approve one blind: from the request's input (Claude's Bash), else from its
 * execute tool call (Codex, Copilot). Undefined when it isn't a command.
 */
export function commandForRequest(items: ChatItem[], req: PendingPermission): string | undefined {
  const fromInput = inputCommand(req.rawInput);
  if (fromInput) return fromInput;
  const tool = lastItemOf(items, 'tool_call', req.toolCallId);
  if (!tool || (tool.toolKind !== 'execute' && !tool.content.some((c) => c.type === 'terminal'))) return undefined;
  return terminalCommand(tool) || inputCommand(tool.rawInput);
}

/** The plan document a permission request approves, if it's a plan approval. */
export function planForRequest(items: ChatItem[], req: PendingPermission): PlanDocumentItem | undefined {
  return lastItemOf(items, 'plan_document', req.toolCallId);
}

/** What a permission card shows of the request besides its own text. */
export const requestPreview = (items: ChatItem[], req: PendingPermission) => ({
  plan: planForRequest(items, req),
  diffs: diffsForRequest(items, req),
  command: commandForRequest(items, req),
});

/**
 * Without structured plan approval, a session in Plan with a plan ready and no
 * turn running gets Clubhouse's own "switch level and implement" action.
 */
export function needsManualPlanHandoff(state: ChatViewState): boolean {
  if (state.capabilities?.planApproval) return false;
  if (state.level !== 'plan' || isRunningState(state.state)) return false;
  const hasPlan = state.plan.length > 0 || state.items.some((i) => i.kind === 'plan_document' && i.status === 'ready');
  return hasPlan;
}

/** Level to continue in after a manual plan hand-off: the first non-plan level the driver can switch to live. */
export function implementLevel(caps: ChatCapabilities | null): PermissionLevel | null {
  const live = caps?.liveLevels ?? [];
  for (const level of ['auto_edit', 'ask', 'auto'] as const) {
    if (live.includes(level)) return level;
  }
  return null;
}

// ── Command output ──────────────────────────────────────────────────────────

/** The command a message starts with, when it's one the session offers. */
export function slashCommandOf(text: string, commands: ReadonlyArray<{ name: string }>): string | null {
  const m = /^\/([\w:.-]+)(?:\s|$)/.exec(text.trimStart());
  return m && commands.some((c) => c.name === m[1]) ? m[1] : null;
}

/**
 * Text laid out in lines and space-aligned columns, like a CLI's own command
 * output, which markdown would join into one paragraph (#2179).
 */
export function looksPreformatted(text: string): boolean {
  if (text.includes('```')) return false;
  const lines = text.split('\n').filter((l) => l.trim() !== '');
  if (lines.length < 2 || lines.some((l) => /^\s*(\||#{1,6} )/.test(l))) return false;
  return lines.some((l) => /\S {2,}\S/.test(l));
}

/**
 * Ids of agent messages that show the agent's name: the first one after
 * anything from someone else or the end of a turn. A turn's later messages,
 * split up by its tool calls, are still the same speaker.
 */
export function agentMessagesToName(items: ChatItem[]): Set<string> {
  const ids = new Set<string>();
  let speakerChanged = true;
  for (const item of items) {
    if (item.kind === 'user_message' || item.kind === 'turn_end') {
      speakerChanged = true;
    } else if (speakerChanged && item.kind === 'agent_message' && !item.subagentId && (item.text || item.streaming)) {
      ids.add(item.id);
      speakerChanged = false;
    }
  }
  return ids;
}

/**
 * Ids of agent messages that are a slash command's own laid-out output: only
 * the first reply after the command, in the same turn and with no tool call
 * in between. Anything later is the agent talking, which stays markdown.
 */
export function commandOutputIds(items: ChatItem[], commands: ReadonlyArray<{ name: string }>): Set<string> {
  const ids = new Set<string>();
  let afterCommand = false;
  for (const item of items) {
    if (item.kind === 'user_message') {
      afterCommand = !item.routed?.some(isHumanArtifactPart) && slashCommandOf(item.text, commands) !== null;
      continue;
    }
    if (!afterCommand || ('subagentId' in item && item.subagentId)) continue;
    if (item.kind === 'agent_message') {
      if (looksPreformatted(item.text)) ids.add(item.id);
      afterCommand = false;
    } else if (item.kind !== 'thought') {
      // A tool call, turn end, divider, notice...: the command's reply is over.
      afterCommand = false;
    }
  }
  return ids;
}

export interface ChatStreamModelInput {
  items: ChatItem[];
  subagents: ChatViewState['subagents'];
  capabilities: ChatCapabilities | null;
  rich: boolean;
  awaiting: ReadonlySet<string>;
  commands: ReadonlyArray<{ name: string }>;
}

export interface ChatStreamModel {
  readonly input: ChatStreamModelInput;
  readonly recovery: ReturnType<typeof dispatcherRecoveryNotices>;
  readonly blocks: StreamBlock[];
  readonly stops: number[];
  readonly commandOutput: Set<string>;
  readonly named: Set<string>;
  readonly turnNumbers: Map<string, number>;
}

function isTailAfterSlashCommand(items: readonly ChatItem[], commands: ReadonlyArray<{ name: string }>): boolean {
  if (commands.length === 0) return false;
  for (let i = items.length - 2; i >= 0; i--) {
    const cur = items[i];
    if (cur.kind === 'user_message') {
      return !cur.routed?.some(isHumanArtifactPart) && slashCommandOf(cur.text, commands) !== null;
    }
    if ('subagentId' in cur && cur.subagentId) continue;
    if (cur.kind === 'thought') continue;
    return false;
  }
  return false;
}

function canReuseTailUpdate(prev: ChatStreamModel, input: ChatStreamModelInput): boolean {
  const p = prev.input;
  if (
    p.subagents !== input.subagents
    || p.capabilities !== input.capabilities
    || p.rich !== input.rich
    || p.awaiting !== input.awaiting
    || p.commands !== input.commands
  ) return false;
  const n = input.items.length;
  if (n === 0 || p.items.length !== n) return false;
  const lastIdx = n - 1;
  const prevLast = p.items[lastIdx];
  const nextLast = input.items[lastIdx];
  if (prevLast === nextLast) {
    for (let i = lastIdx - 1; i >= 0; i--) {
      if (p.items[i] !== input.items[i]) return false;
    }
    return true;
  }
  if (prevLast.kind !== 'agent_message' || nextLast.kind !== 'agent_message') return false;
  if (prevLast.id !== nextLast.id || prevLast.subagentId !== nextLast.subagentId || prevLast.ts !== nextLast.ts) return false;
  if (!(prevLast.text || prevLast.streaming) || !(nextLast.text || nextLast.streaming)) return false;
  if (input.capabilities?.subagents === 'full' && nextLast.subagentId && nextLast.subagentId in input.subagents) return false;
  const prevLastBlock = prev.blocks[prev.blocks.length - 1];
  if (!prevLastBlock || prevLastBlock.type !== 'item' || prevLastBlock.item !== prevLast) return false;
  for (let i = lastIdx - 1; i >= 0; i--) {
    if (p.items[i] !== input.items[i]) return false;
  }
  return true;
}

/**
 * Derive all transcript-level view structures in one pass, reusing prefix work
 * when only the tail streaming agent message changed.
 */
export function deriveChatStreamModel(prev: ChatStreamModel | null, input: ChatStreamModelInput): ChatStreamModel {
  if (prev && canReuseTailUpdate(prev, input)) {
    const lastIdx = input.items.length - 1;
    const prevLast = prev.input.items[lastIdx];
    const nextLast = input.items[lastIdx];
    if (prevLast === nextLast) return { ...prev, input };

    const prevLastBlock = prev.blocks[prev.blocks.length - 1];
    const nextLastBlock: ItemBlock = { type: 'item', key: nextLast.id, item: nextLast };
    const blocks = prev.blocks.slice();
    blocks[blocks.length - 1] = nextLastBlock;

    const wasStop = isNavigationStop(prevLastBlock);
    const nowStop = isNavigationStop(nextLastBlock);
    const stops = wasStop === nowStop
      ? prev.stops
      : nowStop
        ? [...prev.stops, blocks.length - 1]
        : prev.stops.slice(0, -1);

    let commandOutput = prev.commandOutput;
    if (nextLast.kind === 'agent_message' && !nextLast.subagentId && isTailAfterSlashCommand(input.items, input.commands)) {
      const shouldInclude = looksPreformatted(nextLast.text);
      if (shouldInclude !== prev.commandOutput.has(nextLast.id)) {
        commandOutput = new Set(prev.commandOutput);
        if (shouldInclude) commandOutput.add(nextLast.id);
        else commandOutput.delete(nextLast.id);
      }
    }

    return {
      input,
      recovery: prev.recovery,
      blocks,
      stops,
      commandOutput,
      named: prev.named,
      turnNumbers: prev.turnNumbers,
    };
  }

  const recovery = dispatcherRecoveryNotices(input.items);
  const blocks = buildStreamBlocks(
    { items: input.items, subagents: input.subagents, capabilities: input.capabilities },
    { mediaVisible: input.rich, awaitingApproval: input.awaiting, recovery },
  );
  const stops = blocks.flatMap((b, i) => (isNavigationStop(b) ? [i] : []));
  const commandOutput = commandOutputIds(input.items, input.commands);
  const named = agentMessagesToName(input.items);
  const turnNumbers = new Map<string, number>();
  let turn = 0;
  for (const item of input.items) {
    if (item.kind === 'turn_end') turnNumbers.set(item.id, ++turn);
  }
  return { input, recovery, blocks, stops, commandOutput, named, turnNumbers };
}

// ── Formatting ──────────────────────────────────────────────────────────────

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rest = s % 60;
  if (m < 60) return rest ? `${m}m ${rest}s` : `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

/** Clock-style elapsed time for the header, e.g. "0:42". */
export function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, '0')}`;
}

export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 100_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
}

export function formatCost(usd: number, estimate?: boolean): string {
  const v = usd < 0.01 ? '<$0.01' : `$${usd.toFixed(2)}`;
  return estimate ? `≈ ${v} at API rates` : v;
}

// ── Agent map ───────────────────────────────────────────────────────────────

export type AgentMapStatus = 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown';

export interface AgentMapNode {
  subagentId: string;
  label: string;
  description?: string;
  status: AgentMapStatus;
  /** The subagent's own messages, thoughts and tool calls, in order. */
  items: ChatItem[];
  toolCount: number;
  tokens?: number;
  /** ts of the parent tool call, or of the subagent's first item. */
  startTs: number;
  /** Known once it has finished: the parent tool's duration, or first to last item. */
  durationMs?: number;
  /** The newest tool call's title, for a one-line "what it's doing". */
  activity?: string;
}

export interface AgentMap {
  /** 'full': named subagents with status; 'ids_only': work grouped by id, no names or status. */
  mode: 'full' | 'ids_only' | 'none';
  nodes: AgentMapNode[];
}

/**
 * The same map, field by field and item by item: a streamed chunk of the
 * agent's own reply rebuilds the map without changing it, and a view that
 * keeps the old one skips a redraw (#4463).
 */
export function sameAgentMap(a: AgentMap, b: AgentMap): boolean {
  if (a.mode !== b.mode || a.nodes.length !== b.nodes.length) return false;
  return a.nodes.every((n, i) => {
    const m = b.nodes[i];
    return n.subagentId === m.subagentId && n.label === m.label && n.description === m.description && n.status === m.status
      && n.toolCount === m.toolCount && n.tokens === m.tokens && n.startTs === m.startTs && n.durationMs === m.durationMs
      && n.activity === m.activity && n.items.length === m.items.length && n.items.every((item, j) => item === m.items[j]);
  });
}

function lastTool(items: ChatItem[]): ToolCallItem | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind === 'tool_call') return it;
  }
  return undefined;
}

/**
 * The subagents of this agent, for the agent map. Gated on
 * `capabilities.subagents`: 'full' uses the driver's subagent events, and
 * 'ids_only' groups items by their subagentId with generic labels.
 *
 * A subagent can't outlive its agent's turn. When the agent isn't working
 * any more, one still marked running is settled: cancelled if the last turn
 * was stopped or failed, otherwise its status is unknown (the driver never
 * said it finished).
 */
export function buildAgentMap(state: Pick<ChatViewState, 'items' | 'subagents' | 'capabilities' | 'state'>): AgentMap {
  const mode = state.capabilities?.subagents ?? 'none';
  if (mode === 'none') return { mode, nodes: [] };

  const itemsBy = new Map<string, ChatItem[]>();
  const order: string[] = [];
  const toolsById = new Map<string, ToolCallItem>();
  /** Where each subagent first shows up: its parent tool call or its first item. */
  const firstSeqBy = new Map<string, number>();
  const subByParent = new Map<string, string>();
  if (mode === 'full') {
    for (const info of Object.values(state.subagents)) {
      if (info.parentToolCallId) subByParent.set(info.parentToolCallId, info.subagentId);
    }
  }
  let lastStop: TurnEndItem['stopReason'] | undefined;
  for (const item of state.items) {
    if (item.kind === 'turn_end') lastStop = item.stopReason;
    if (item.kind === 'tool_call') {
      toolsById.set(item.toolCallId, item);
      const owner = subByParent.get(item.toolCallId);
      if (owner && !firstSeqBy.has(owner)) firstSeqBy.set(owner, item.seq);
    }
    const subId = 'subagentId' in item ? item.subagentId : undefined;
    if (!subId) continue;
    if (!firstSeqBy.has(subId)) firstSeqBy.set(subId, item.seq);
    if (!itemsBy.has(subId)) { itemsBy.set(subId, []); order.push(subId); }
    itemsBy.get(subId)!.push(item);
  }
  const rootWorking = isRunningState(state.state);
  const settled: AgentMapStatus = lastStop === 'cancelled' || lastStop === 'error' || lastStop === 'timeout' ? 'cancelled' : 'unknown';

  const nodeFor = (subagentId: string, index: number): AgentMapNode => {
    const items = itemsBy.get(subagentId) ?? [];
    const info = mode === 'full' ? state.subagents[subagentId] : undefined;
    const parent = info?.parentToolCallId ? toolsById.get(info.parentToolCallId) : undefined;
    const ownTools = items.filter((i) => i.kind === 'tool_call');
    const toolRunning = ownTools.some((t) => t.kind === 'tool_call' && (t.status === 'in_progress' || t.status === 'pending'));
    let status: AgentMapStatus = info ? info.status : toolRunning ? 'running' : 'unknown';
    if (status === 'running' && !rootWorking) status = settled;
    const startTs = parent?.ts ?? items[0]?.ts ?? 0;
    const lastTs = items.length > 0 ? items[items.length - 1].ts : startTs;
    const tokens = info?.usage ? (info.usage.total ?? ((info.usage.input ?? 0) + (info.usage.output ?? 0))) : undefined;
    const node: AgentMapNode = {
      subagentId,
      label: info?.name ?? `Subagent ${index + 1}`,
      status,
      items,
      toolCount: info?.toolCount ?? ownTools.length,
      startTs,
    };
    const description = info?.description ?? parent?.title;
    if (description) node.description = description;
    if (tokens) node.tokens = tokens;
    if (status !== 'running' && status !== 'unknown') {
      node.durationMs = parent?.durationMs ?? Math.max(0, lastTs - startTs);
    }
    const activity = lastTool(items);
    if (activity) node.activity = activity.title;
    return node;
  };

  // Full mode lists every reported subagent, in the order it appeared; ids
  // the driver tagged items with but never described still get a node.
  const seqOf = (id: string) => firstSeqBy.get(id) ?? Number.MAX_SAFE_INTEGER;
  const ids = mode === 'full'
    ? [...Object.keys(state.subagents).sort((a, b) => seqOf(a) - seqOf(b)), ...order.filter((id) => !state.subagents[id])]
    : order;
  return { mode, nodes: ids.map(nodeFor) };
}

// ── Model labels ────────────────────────────────────────────────────────────

const ONE_M = /\[1m\]$/i;
const CLAUDE_ID = /^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/i;

/**
 * The name to show for a model id, the same in the header and the composer.
 * The provider's own label wins; an id it doesn't list (a full Claude id such
 * as `claude-opus-5-5[1m]`, or an alias with the 1M context suffix) is named
 * the way the provider names its aliases, and anything else shows as-is.
 */
export function modelLabel(id: string, models: ReadonlyArray<{ id: string; label: string }> = []): string {
  const listed = models.find((m) => m.id === id);
  if (listed) return listed.label;
  const oneM = ONE_M.test(id);
  const base = id.replace(ONE_M, '');
  const suffix = oneM ? ' · 1M' : '';
  const alias = models.find((m) => m.id === base);
  if (alias) return `${alias.label}${suffix}`;
  const claude = CLAUDE_ID.exec(base);
  if (claude) {
    const [, family, major, minor] = claude;
    return `${family.charAt(0).toUpperCase()}${family.slice(1).toLowerCase()} ${major}${minor ? `.${minor}` : ''}${suffix}`;
  }
  return id;
}
