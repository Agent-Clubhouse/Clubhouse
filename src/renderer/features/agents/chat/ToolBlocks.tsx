import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { TERMINAL_REFUSALS, isTerminalRefusal } from '../../../../shared/provider-move-guidance';
import type { ChatMcpServer, ToolCallContent, ToolKind } from '../../../../shared/chat';
import type { ChatItem, ToolCallItem } from '../../../stores/chatStore';
import type { GroupBlock, SubagentBlock } from './view-model';
import {
  argSummary,
  commandOf,
  diffContent,
  exploreLabel,
  formatDuration,
  formatTokens,
  groupCopyText,
  groupLabel,
  isLongFailedOutput,
  lastOutputLine,
  mcpTool,
  shortName,
  terminalExitCode,
  terminalOutput,
  toolArgs,
  toolErrorText,
  toolOpenByDefault,
  toolResultText,
  toolTarget,
} from './view-model';
import { AgentsIcon, BrainIcon, ChevronDown, ChevronRight, EditIcon, FileIcon, GlobeIcon, ImageIcon, SearchIcon, TerminalIcon, ToolIcon } from './icons';
import { CardHeader, DiffCard } from './DiffCard';
import { AgentMessage, CopyButton, ThoughtRow } from './MessageBlocks';
import { useOpenState } from './transcript-expansion';
import { RichText } from './rich/RichLinks';
import { ChatMediaContext, ToolImages } from './rich/ChatImages';

const KIND_ICONS: Record<ToolKind, (p: { className?: string }) => ReactNode> = {
  read: FileIcon,
  edit: EditIcon,
  delete: EditIcon,
  move: FileIcon,
  search: SearchIcon,
  execute: TerminalIcon,
  think: BrainIcon,
  fetch: GlobeIcon,
  switch_mode: ToolIcon,
  other: ToolIcon,
};

const KIND_VERBS: Record<ToolKind, string> = {
  read: 'Read',
  edit: 'Edit',
  delete: 'Delete',
  move: 'Move',
  search: 'Search',
  execute: 'Run',
  think: 'Think',
  fetch: 'Fetch',
  switch_mode: 'Mode',
  other: 'Tool',
};

function Spin() {
  return <span className="inline-block w-2.5 h-2.5 rounded-full border-[1.5px] border-surface-1 border-t-ctp-success animate-spin" aria-label="Running" />;
}

/**
 * Tool calls with a permission request still waiting for an answer. A call
 * can be `pending` without one (e.g. auto-approved under Full access, not
 * started yet); only these get "waiting for approval". ChatStream provides it.
 */
export const AwaitingApprovalContext = createContext<ReadonlySet<string>>(new Set());

function isActiveStatus(status: ToolCallItem['status']): boolean {
  return status === 'pending' || status === 'in_progress';
}

function hasActiveTool(tools: readonly ToolCallItem[]): boolean {
  for (let i = 0; i < tools.length; i++) {
    if (isActiveStatus(tools[i].status)) return true;
  }
  return false;
}

function useAwaitingApproval(tool: ToolCallItem): boolean {
  const awaiting = useContext(AwaitingApprovalContext);
  return tool.status === 'pending' && awaiting.has(tool.toolCallId);
}

/**
 * The running turn's id (null when idle). ChatStream provides it; elsewhere
 * (agent map, tests) it's unknown, and unfinished calls count as running.
 */
export const LiveTurnContext = createContext<string | null | undefined>(undefined);

/**
 * A call that hasn't finished and isn't waiting for approval is running:
 * Claude reports nothing between the call and its result, so `pending` alone
 * means it's under way. Once its turn is over it isn't, and says so.
 */
function unfinishedState(tool: ToolCallItem, liveTurn: string | null | undefined): 'running' | 'stopped' | null {
  if (!isActiveStatus(tool.status)) return null;
  if (liveTurn === undefined) return 'running';
  return liveTurn !== null && (tool.turnId === undefined || tool.turnId === liveTurn) ? 'running' : 'stopped';
}

function useUnfinished(tool: ToolCallItem): 'running' | 'stopped' | null {
  return unfinishedState(tool, useContext(LiveTurnContext));
}

function useAnyRunning(tools: ToolCallItem[]): boolean {
  const liveTurn = useContext(LiveTurnContext);
  return tools.some((t) => unfinishedState(t, liveTurn) === 'running');
}

function ActiveStatusMeta({ tool }: { tool: ToolCallItem }) {
  const awaiting = useAwaitingApproval(tool);
  const unfinished = useUnfinished(tool);
  if (awaiting) return <span className="text-ctp-warning">waiting for approval</span>;
  if (unfinished === 'running') return <><Spin /> running</>;
  if (unfinished === 'stopped') return <span>stopped</span>;
  return tool.durationMs !== undefined ? <span>{formatDuration(tool.durationMs)}</span> : null;
}

function StatusMeta({ tool }: { tool: ToolCallItem }) {
  if (isActiveStatus(tool.status)) return <ActiveStatusMeta tool={tool} />;
  if (tool.status === 'failed') return <span className="text-ctp-error">failed</span>;
  if (tool.status === 'cancelled') return <span>cancelled</span>;
  return tool.durationMs !== undefined ? <span>{formatDuration(tool.durationMs)}</span> : null;
}

function ToolRowView({ tool, pending }: { tool: ToolCallItem; pending: boolean }) {
  const Ico = KIND_ICONS[tool.toolKind] ?? ToolIcon;
  const target = toolTarget(tool);
  const error = toolErrorText(tool);
  return (
    <div className="flex flex-col" data-testid="chat-tool-row" data-status={tool.status}>
      <div className={`flex items-center gap-2 min-w-0 text-[12.5px] text-ctp-overlay1 ${pending ? 'h-[30px] px-2 rounded-md bg-surface-0/60' : 'h-6'}`}>
        <Ico className="text-ctp-overlay1" />
        <span className="font-medium text-ctp-subtext1 flex-shrink-0">{KIND_VERBS[tool.toolKind]}</span>
        <span className="font-mono text-[11.5px] text-ctp-subtext0 truncate min-w-0" title={target}>{target}</span>
        <span className="ml-auto flex items-center gap-1.5 text-[11.5px] text-ctp-muted-text whitespace-nowrap"><StatusMeta tool={tool} /></span>
      </div>
      {error && <div className="ml-6 text-[12px] text-ctp-error break-words">{error}</div>}
      <ToolImages media={tool.media} className="ml-6" />
    </div>
  );
}

function PendingToolRow({ tool }: { tool: ToolCallItem }) {
  return <ToolRowView tool={tool} pending={useAwaitingApproval(tool)} />;
}

export function ToolRow({ tool }: { tool: ToolCallItem }) {
  if (tool.status === 'pending') return <PendingToolRow tool={tool} />;
  return <ToolRowView tool={tool} pending={false} />;
}

function ActiveExploreHeading({ tools }: { tools: ToolCallItem[] }) {
  const running = useAnyRunning(tools);
  return (
    <>
      <span className="font-medium text-ctp-subtext1">{exploreLabel(tools, running)}</span>
      {running && <Spin />}
    </>
  );
}

export function ExploreGroup({ tools, items = tools, expansionKey }: { tools: ToolCallItem[]; items?: ChatItem[]; expansionKey?: string }) {
  const [open, toggle] = useOpenState(false, expansionKey);
  const active = hasActiveTool(tools);
  return (
    <div className="flex flex-col" data-testid="chat-explore-group">
      <button
        type="button"
        className="flex items-center gap-2 h-6 text-[12.5px] text-left text-ctp-overlay1 hover:text-ctp-subtext0"
        onClick={toggle}
        aria-expanded={open}
      >
        {open ? <ChevronDown className="text-ctp-overlay0" /> : <ChevronRight className="text-ctp-overlay0" />}
        {active ? <ActiveExploreHeading tools={tools} /> : <span className="font-medium text-ctp-subtext1">{exploreLabel(tools, false)}</span>}
      </button>
      {open && (
        <div className="ml-[7px] pl-3 border-l border-surface-1 flex flex-col">
          {items.map((i) => (
            i.kind === 'tool_call' ? <ToolRow key={i.id} tool={i} />
              : i.kind === 'thought' ? <ThoughtRow key={i.id} item={i} />
                : null
          ))}
        </div>
      )}
    </div>
  );
}

function ActiveChatterHeading({ tools }: { tools: ToolCallItem[] }) {
  const running = useAnyRunning(tools);
  return (
    <>
      <span className="font-medium text-ctp-subtext1 min-w-0 wrap-anywhere">{groupLabel(tools.length, running)}</span>
      {running && <Spin />}
    </>
  );
}

/**
 * A run of tool calls on one row (#2664). Its rows aren't built until it
 * opens, and each then keeps its own open state. Messages from others never
 * fold into it (#3614).
 */
export function ChatterGroup({ block, expansionKey, renderItem }: { block: GroupBlock; expansionKey?: string; renderItem: (item: ChatItem) => ReactNode }) {
  const [open, toggle] = useOpenState(false, expansionKey);
  const active = hasActiveTool(block.tools);
  return (
    <div className="flex flex-col" data-testid="chat-group">
      <div className="flex items-center gap-2 min-w-0">
        <button
          type="button"
          className="flex-1 flex items-center gap-2 min-h-6 min-w-0 text-[12.5px] text-left text-ctp-overlay1 hover:text-ctp-subtext0"
          onClick={toggle}
          aria-expanded={open}
          data-testid="chat-group-toggle"
        >
          {open ? <ChevronDown className="text-ctp-overlay0 flex-shrink-0" /> : <ChevronRight className="text-ctp-overlay0 flex-shrink-0" />}
          {active
            ? <ActiveChatterHeading tools={block.tools} />
            : <span className="font-medium text-ctp-subtext1 min-w-0 wrap-anywhere">{groupLabel(block.tools.length, false)}</span>}
        </button>
        {open && <CopyButton text={() => groupCopyText(block.items)} label="Copy all of this group" />}
      </div>
      {open && (
        <div className="ml-[7px] mt-1 pl-3 border-l border-surface-1 flex flex-col gap-1.5" data-testid="chat-group-body">
          {block.items.map((item) => <div key={item.id} className="min-w-0">{renderItem(item)}</div>)}
        </div>
      )}
    </div>
  );
}

/**
 * Open state for a tool card: follows the status until the user toggles it (see
 * toolOpenByDefault). A failure with long `output` starts closed, on its last line.
 */
function useToolOpen(status: ToolCallItem['status'] | undefined, expansionKey?: string, output = ''): [boolean, () => void] {
  const longFailure = status === 'failed' && isLongFailedOutput(output);
  return useOpenState(status !== undefined && toolOpenByDefault(status) && !longFailure, expansionKey);
}

/** A closed card's failure when it has no error of its own: the line that usually says what went wrong. */
function FailureLine({ output }: { output: string }) {
  const line = useMemo(() => lastOutputLine(output), [output]);
  return <div className="px-3 py-1.5 text-[12px] text-ctp-error border-t border-surface-0 truncate" title={line} data-testid="chat-tool-failure-line">{line}</div>;
}

/** Diff lines an approval card shows per file before "Show all". */
const APPROVAL_PREVIEW_LINES = 12;

/**
 * What a permission request would change, for the approval card: one compact
 * diff per file from generic diff content, so any driver's edit requests
 * (Claude Edit/MultiEdit/Write, Copilot write requests) preview the same way.
 */
export function ApprovalDiffPreview({ diffs }: { diffs: Array<Extract<ToolCallContent, { type: 'diff' }>> }) {
  if (diffs.length === 0) return null;
  return (
    <div className="flex flex-col gap-1.5 max-h-72 overflow-y-auto" data-testid="chat-permission-diff">
      {diffs.map((d, i) => <DiffCard key={`${d.path}:${i}`} diff={d} previewLines={APPROVAL_PREVIEW_LINES} />)}
    </div>
  );
}

function PendingTranscriptDiffCard({ diff, line, tool, open, onToggle }: {
  diff: Extract<ToolCallContent, { type: 'diff' }>;
  line?: number;
  tool: ToolCallItem;
  open: boolean;
  onToggle: () => void;
}) {
  return <DiffCard diff={diff} line={line} status={tool.status} awaitingApproval={useAwaitingApproval(tool)} open={open} onToggle={onToggle} />;
}

/** A diff card in the transcript: collapsed to its header until opened. */
function TranscriptDiffCard({ diff, line, tool, expansionKey }: { diff: Extract<ToolCallContent, { type: 'diff' }>; line?: number; tool: ToolCallItem; expansionKey?: string }) {
  const [open, toggle] = useToolOpen(tool.status, expansionKey);
  if (tool.status === 'pending') {
    return <PendingTranscriptDiffCard diff={diff} line={line} tool={tool} open={open} onToggle={toggle} />;
  }
  return <DiffCard diff={diff} line={line} status={tool.status} awaitingApproval={false} open={open} onToggle={toggle} />;
}

/** Output lines kept visible; older lines scroll inside the card. */
const OUTPUT_MAX_HEIGHT = 'max-h-56';

function ActiveCommandStatus({ tool, exit }: { tool: ToolCallItem; exit: number | undefined }) {
  const awaiting = useAwaitingApproval(tool);
  const running = useUnfinished(tool) === 'running' && !awaiting;
  if (running) return <><Spin /> running</>;
  if (awaiting) return <span className="text-ctp-warning">waiting for approval</span>;
  if (exit !== undefined) {
    return <><span className={exit === 0 ? 'text-ctp-success font-mono' : 'text-ctp-error font-mono'}>exit {exit}</span>{tool.durationMs !== undefined && <span>· {formatDuration(tool.durationMs)}</span>}</>;
  }
  return <ActiveStatusMeta tool={tool} />;
}

export function CommandCard({ tool, expansionKey }: { tool: ToolCallItem; expansionKey?: string }) {
  const command = useMemo(() => commandOf(tool), [tool]);
  // Failure length determines the default expansion. Other closed cards need no output.
  const failedOutput = useMemo(() => tool.status === 'failed' ? terminalOutput(tool) : undefined, [tool]);
  const [open, toggle] = useToolOpen(tool.status, expansionKey, failedOutput);
  const output = useMemo(() => open && tool.status !== 'failed' ? terminalOutput(tool) : failedOutput, [open, tool, failedOutput]);
  const exit = terminalExitCode(tool);
  const error = toolErrorText(tool, open ? output : undefined);
  // The header and its accessible name carry a short form; the full command shows when the card is open.
  const shortCommand = useMemo(() => shortName(command), [command]);
  const cut = shortCommand !== command.trim();
  return (
    <div className="border border-surface-0 rounded-lg overflow-hidden bg-ctp-mantle" data-testid="chat-command-card" data-status={tool.status} data-open={open}>
      <CardHeader open={open} onToggle={toggle} label={`${open ? 'Collapse' : 'Expand'} command ${shortCommand}`}>
        <TerminalIcon />
        <span className="font-mono text-[11.5px] text-ctp-text truncate min-w-0" title={command}>$ {shortCommand}</span>
        <span className="ml-auto flex items-center gap-1.5 text-[11.5px] text-ctp-muted-text whitespace-nowrap">
          {isActiveStatus(tool.status) ? <ActiveCommandStatus tool={tool} exit={exit} />
            : exit !== undefined ? <><span className={exit === 0 ? 'text-ctp-success font-mono' : 'text-ctp-error font-mono'}>exit {exit}</span>{tool.durationMs !== undefined && <span>· {formatDuration(tool.durationMs)}</span>}</>
              : <StatusMeta tool={tool} />}
        </span>
      </CardHeader>
      {open && cut && (
        <pre className={`font-mono text-[11.5px] leading-[1.65] text-ctp-text px-3 py-2 whitespace-pre-wrap break-words overflow-y-auto ${OUTPUT_MAX_HEIGHT} m-0 border-b border-surface-0`} data-testid="chat-command-full">
          $ {command.trim()}
        </pre>
      )}
      {open && output && (
        <pre className={`font-mono text-[11.5px] leading-[1.65] text-ctp-subtext0 px-3 py-2 bg-ctp-crust whitespace-pre-wrap break-words overflow-y-auto ${OUTPUT_MAX_HEIGHT} m-0`}>
          <RichText text={output.replace(/\n$/, '')} />
        </pre>
      )}
      {/* The error stays visible on a collapsed card: it's the outcome, not detail. */}
      {error && <div className="px-3 py-1.5 text-[12px] text-ctp-error border-t border-surface-0 break-words" data-testid="chat-tool-error">{error}</div>}
      {!error && !open && failedOutput && <FailureLine output={failedOutput} />}
    </div>
  );
}

/** Keep the decision visible with details closed. Never promote arbitrary tool output. */
function terminalMoveNotice(mcp: ReturnType<typeof mcpTool>, args: ReturnType<typeof toolArgs>, result: string) {
  if (mcp?.server !== 'clubhouse' || !result || result.length > 65_536) return;
  const tool = mcp.tool === 'call_wire_tool' ? args?.tool : mcp.tool;
  if (typeof tool !== 'string' || !/^(?:clubhouse__[A-Za-z0-9_]+__)?(?:preview|change)_provider$|^(?:preview|change)_remote_agent_provider$/.test(tool)) return;
  let value: unknown;
  try {
    value = JSON.parse(result);
  } catch {
    // telemetry-exempt: plain tool output is normal. Keep it in the original details.
    return;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const row = value as Record<string, unknown>;
  const code = row.status === 'blocked' ? row.code : row.canSave === false ? row.blocked : null;
  if (!isTerminalRefusal(code)) return;
  const guidance = TERMINAL_REFUSALS[code];
  if (row.message === guidance.message && row.canMoveWithoutContext === guidance.canMoveWithoutContext) return guidance.message;
}

/**
 * Any other tool call, MCP included: one row with the tool and a short summary;
 * open it for the arguments and what came back.
 */
export function ToolCard({ tool, mcpServers, expansionKey }: { tool: ToolCallItem; mcpServers?: ChatMcpServer[] | null; expansionKey?: string }) {
  const mcp = useMemo(() => mcpTool(tool, mcpServers), [tool, mcpServers]);
  const args = useMemo(() => toolArgs(tool), [tool]);
  const result = useMemo(() => toolResultText(tool), [tool]);
  const notice = useMemo(() => terminalMoveNotice(mcp, args, result), [mcp, args, result]);
  const [open, toggle] = useToolOpen(tool.status, expansionKey, result);
  const error = toolErrorText(tool, open ? result : undefined);
  // A call that only carries an image (a generated image): shown as an image, not a generic tool.
  const mediaOnly = useContext(ChatMediaContext) !== null && tool.mediaOnly === true;
  const Ico = mediaOnly ? ImageIcon : KIND_ICONS[tool.toolKind] ?? ToolIcon;
  const label = mcp ? `${mcp.server} · ${mcp.tool}` : mediaOnly ? 'Image' : KIND_VERBS[tool.toolKind];
  const summary = mcp ? argSummary(tool) : toolTarget(tool);
  // Built-in tools show their input only when it isn't already the summary (e.g. a path).
  const showArgs = args !== null && (mcp !== null || tool.toolKind === 'other');
  const expandable = showArgs || result !== '';
  return (
    <div className="border border-surface-0 rounded-lg overflow-hidden bg-ctp-mantle" data-testid="chat-tool-card" data-status={tool.status} data-open={expandable && open} data-mcp={mcp ? 'true' : undefined}>
      <CardHeader open={expandable && open} onToggle={expandable ? toggle : undefined} indent label={`${open ? 'Collapse' : 'Expand'} ${label}`}>
        <Ico className="text-ctp-overlay1 flex-shrink-0" />
        <span className="font-medium text-ctp-subtext1 flex-shrink-0 max-w-[50%] truncate" title={label}>{label}</span>
        {summary && <span className="font-mono text-[11.5px] text-ctp-subtext0 truncate min-w-0" title={summary}>{summary}</span>}
        <span className="ml-auto flex items-center gap-1.5 text-[11.5px] text-ctp-muted-text whitespace-nowrap"><StatusMeta tool={tool} /></span>
      </CardHeader>
      {notice && <p data-testid="provider-move-notice" className="px-3 py-2 text-[12.5px] text-ctp-text break-words border-t border-surface-0">{notice}</p>}
      {expandable && open && (
        <div className="flex flex-col">
          {showArgs && (
            <pre className={`font-mono text-[11.5px] leading-[1.65] text-ctp-subtext0 px-3 py-2 whitespace-pre-wrap break-words overflow-y-auto ${OUTPUT_MAX_HEIGHT} m-0`} data-testid="chat-tool-args">
              {JSON.stringify(args, null, 2)}
            </pre>
          )}
          {result && (
            <pre className={`font-mono text-[11.5px] leading-[1.65] text-ctp-subtext0 px-3 py-2 bg-ctp-crust whitespace-pre-wrap break-words overflow-y-auto ${OUTPUT_MAX_HEIGHT} m-0 ${showArgs ? 'border-t border-surface-0' : ''}`} data-testid="chat-tool-result">
              <RichText text={result.replace(/\n$/, '')} />
            </pre>
          )}
        </div>
      )}
      {/* Images, like the error, stay visible on a collapsed card: they're the outcome. */}
      <ToolImages media={tool.media} className="px-3 border-t border-surface-0" />
      {/* The error stays visible on a collapsed card: it's the outcome, not detail. */}
      {error && <div className="px-3 py-1.5 text-[12px] text-ctp-error border-t border-surface-0 break-words" data-testid="chat-tool-error">{error}</div>}
      {!notice && !error && !open && tool.status === 'failed' && result && <FailureLine output={result} />}
    </div>
  );
}

/**
 * One tool call in the transcript: a diff card per file edit, a command card for
 * commands, a tool card otherwise. All start collapsed to one row (toolOpenByDefault).
 */
export function ToolCallView({ tool, mcpServers, expansionKey }: { tool: ToolCallItem; mcpServers?: ChatMcpServer[] | null; expansionKey?: string }) {
  const diffs = diffContent(tool);
  if (diffs.length > 0) {
    const error = toolErrorText(tool);
    return (
      <>
        {diffs.map((d, i) => <TranscriptDiffCard key={`${d.path}:${i}`} diff={d} line={tool.locations?.[0]?.line} tool={tool} expansionKey={expansionKey && `${expansionKey}:diff:${i}`} />)}
        {error && <div className="text-[12px] text-ctp-error break-words" data-testid="chat-tool-error">{error}</div>}
      </>
    );
  }
  if (tool.toolKind === 'execute' || tool.content.some((c) => c.type === 'terminal')) return <CommandCard tool={tool} expansionKey={expansionKey} />;
  return <ToolCard tool={tool} mcpServers={mcpServers} expansionKey={expansionKey} />;
}

const SUB_STATUS: Record<SubagentBlock['info']['status'], string> = {
  running: 'running',
  completed: 'done',
  failed: 'failed',
  cancelled: 'cancelled',
};

export function SubagentCard({ block, onOpenInMap, expansionKey }: { block: SubagentBlock; onOpenInMap?: (subagentId: string) => void; expansionKey?: string }) {
  const [open, toggle] = useOpenState(false, expansionKey);
  const { info, tool, children } = block;
  const toolCount = info.toolCount ?? children.filter((c) => c.kind === 'tool_call').length;
  const summary = [...children].reverse().find((c) => c.kind === 'agent_message');
  const meta: string[] = [];
  if (toolCount) meta.push(`${toolCount} ${toolCount === 1 ? 'tool' : 'tools'}`);
  if (tool?.durationMs !== undefined) meta.push(formatDuration(tool.durationMs));
  const tokens = info.usage?.total ?? ((info.usage?.input ?? 0) + (info.usage?.output ?? 0));
  if (tokens) meta.push(`${formatTokens(tokens)} tok`);
  return (
    <div className="border border-ctp-mauve/30 rounded-lg flex flex-col" data-testid="chat-subagent" data-status={info.status} data-subagent-id={info.subagentId}>
      <div className="flex items-center min-w-0">
        <button
          type="button"
          className="flex-1 flex items-center gap-2 h-[34px] px-3 text-[12.5px] text-left min-w-0"
          onClick={toggle}
          aria-expanded={open}
        >
          <AgentsIcon className="text-ctp-mauve" />
          <span className="font-semibold text-ctp-text flex-shrink-0">{info.name}</span>
          {(info.description || tool?.title) && <span className="text-ctp-subtext0 truncate min-w-0">{info.description ?? tool?.title}</span>}
          <span className="ml-auto flex items-center gap-1.5 text-[11.5px] text-ctp-muted-text whitespace-nowrap">
            {info.status === 'running' && <Spin />}
            <span className={info.status === 'failed' ? 'text-ctp-error' : ''}>{SUB_STATUS[info.status]}</span>
            {meta.length > 0 && <span>· {meta.join(' · ')}</span>}
          </span>
        </button>
        {onOpenInMap && (
          <button
            type="button"
            onClick={() => onOpenInMap(info.subagentId)}
            className="h-[34px] px-2.5 text-[11.5px] text-ctp-secondary-text hover:text-ctp-text flex-shrink-0"
            aria-label={`Open ${info.name} in the agent map`}
            data-testid="chat-subagent-open-map"
          >
            Agent map
          </button>
        )}
      </div>
      {summary && summary.kind === 'agent_message' && !open && (
        <div className="px-3 pb-2.5 pl-9 text-[12.5px] text-ctp-subtext0 line-clamp-3">{summary.text}</div>
      )}
      {open && (
        <div className="px-3 pb-2.5 pl-9 flex flex-col gap-1.5">
          {children.map((c) => {
            if (c.kind === 'tool_call') return <ToolRow key={c.id} tool={c} />;
            if (c.kind === 'agent_message') return <AgentMessage key={c.id} item={c} />;
            if (c.kind === 'thought') return <ThoughtRow key={c.id} item={c} />;
            return null;
          })}
        </div>
      )}
    </div>
  );
}
