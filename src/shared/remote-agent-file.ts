/**
 * What two computers say to each other about one file of one agent: a view of it, a change to it, the
 * host's answer to that change and what became of it. Instructions, skills, permission rules and MCP
 * servers each add their own text rule.
 */
import { isHostOperationAdmission, isHostOperationReceipt, isRevision, type HostOperationAdmission, type HostOperationReceipt } from './remote-host-operation';
import { isRecord } from './records';

export interface AgentFileTarget { projectId: string; agentId: string }
export interface AgentFileSource {
  provider: string;
  /** Provider-owned relative path, never a path of the computer that asks. */
  relative: string;
  scope: 'agent-worktree' | 'shared-project-root';
}
export type AgentFileView<Target, Source, Reason extends string> = Source & {
  version: 1; target: Target; revision: string;
  /** The whole text. A shortened one could never be edited as a complete file. */
  content: string;
  editable: boolean; reason?: Reason;
};
export interface AgentFileChange<Target> { target: Target; revision: string; content: string }
/** Repeats the complete proposed text for review. A receipt never does. */
export type AgentFileSummary<Source> = Source & { content: string };

export const onlyKeys = (value: Record<string, unknown>, allowed: readonly string[]): boolean => Object.keys(value).every(key => allowed.includes(key));
const isId = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,200}$/.test(value);
const isAgentWith = (value: unknown, extra: readonly string[]): value is AgentFileTarget => isRecord(value)
  && onlyKeys(value, ['projectId', 'agentId', ...extra]) && isId(value.projectId) && isId(value.agentId) && value.projectId !== 'dispatcher';
/** Exactly one agent of an ordinary project. */
export const isAgentFileTarget = (value: unknown): value is AgentFileTarget => isAgentWith(value, []);
/** One of several files of that agent, by name. */
export const isNamedAgentFileTarget = (value: unknown, isName: (name: unknown) => boolean): value is AgentFileTarget & { name: string } =>
  isAgentWith(value, ['name']) && isName((value as { name?: unknown }).name);
export const sameAgentFileTarget = (a: AgentFileTarget, b: AgentFileTarget): boolean => a.projectId === b.projectId && a.agentId === b.agentId;

/** Where the file is. The path stays inside the folder it is relative to, on every platform. */
export const isAgentFileSource = (value: Record<string, unknown>): boolean => typeof value.provider === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(value.provider)
  && typeof value.relative === 'string' && value.relative.length <= 4096
  && ![...value.relative].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127 || char === ':')
  && value.relative.split(/[\\/]/).every(part => !!part && part !== '.' && part !== '..')
  && (value.scope === 'agent-worktree' || value.scope === 'shared-project-root');

/** Text that comes back from UTF-8 as it went in. */
const survivesUtf8 = (text: string, bytes: Uint8Array): boolean => new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes) === text;
/** Text with a limit of its own. */
export function isBoundedText(value: unknown, maxBytes: number): value is string {
  if (typeof value !== 'string' || value.length > maxBytes) return false;
  const bytes = new TextEncoder().encode(value);
  return bytes.length <= maxBytes && survivesUtf8(value, bytes);
}
export function messageFits(value: unknown, maxBytes: number): boolean {
  try { return new TextEncoder().encode(JSON.stringify(value)).length <= maxBytes; } catch { return false; /* telemetry-exempt: what cannot be encoded does not fit. */ }
}
/** Text limited only by the size of the message that carries it. */
export function isMessageText(value: unknown, maxBytes: number): value is string {
  // Encoding never shrinks text, so its length is enough to refuse one that is far too long without encoding it.
  return typeof value === 'string' && value.length <= maxBytes && survivesUtf8(value, new TextEncoder().encode(value)) && messageFits({ content: value }, maxBytes);
}

export interface AgentFileContract<Target extends AgentFileTarget, Result> {
  /** Starts every error code of this file. */
  prefix: string;
  /** The largest message about it. */
  bytes: number;
  isTarget(value: unknown): value is Target;
  sameTarget(a: Target, b: Target): boolean;
  isText(value: unknown): value is string;
  /** Whether a whole message fits, for text without a limit of its own. */
  fits?(message: unknown): boolean;
  /** A rule for text that is shown, beyond the one for text that is sent. */
  isShown?(content: string): boolean;
  /** What this file says about itself beyond its source. */
  extra?: { keys: readonly string[]; isValid(value: Record<string, unknown>): boolean };
  /** Whether a path can be the target's file. */
  isPathOf?(relative: string, target: Target): boolean;
  readOnly: string;
  /** Without it, the only result is that the text was saved. */
  result?: { isResult(value: Record<string, unknown>): boolean; agrees(result: Result, applied: boolean | null): boolean };
}

export function agentFileContract<Target extends AgentFileTarget, Source extends AgentFileSource, Reason extends string, Result>(file: AgentFileContract<Target, Result>) {
  type View = AgentFileView<Target, Source, Reason>;
  type Change = AgentFileChange<Target>;
  const sourceKeys = ['provider', 'relative', 'scope', ...file.extra?.keys ?? []];
  const fits = (message: unknown) => !file.fits || file.fits(message);
  const isSource = (value: Record<string, unknown>, target: Target) => isAgentFileSource(value) && (!file.extra || file.extra.isValid(value))
    && (!file.isPathOf || file.isPathOf(value.relative as string, target));
  const isResult = (value: unknown): value is Result => isRecord(value) && (file.result ? file.result.isResult(value) : onlyKeys(value, ['saved']) && value.saved === true);
  const isChangeShape = (value: unknown): value is Change => isRecord(value) && onlyKeys(value, ['target', 'revision', 'content'])
    && file.isTarget(value.target) && isRevision(value.revision) && typeof value.content === 'string';
  return {
    prefix: file.prefix, bytes: file.bytes, readOnly: file.readOnly,
    isTarget: file.isTarget, sameTarget: file.sameTarget, isText: file.isText,
    /** Only for text without a limit of its own: tells a change that is too large from a malformed one. */
    size: file.fits && { isShape: isChangeShape, fits: file.fits },
    isChange: (value: unknown): value is Change => isChangeShape(value) && file.isText(value.content),
    isView: (value: unknown, target: Target): value is View => isRecord(value)
      && onlyKeys(value, ['version', 'target', 'revision', 'content', ...sourceKeys, 'editable', 'reason'])
      && value.version === 1 && file.isTarget(value.target) && file.sameTarget(value.target, target) && isRevision(value.revision)
      && file.isText(value.content) && (!file.isShown || file.isShown(value.content)) && isSource(value, target) && typeof value.editable === 'boolean'
      && (value.reason === undefined || value.reason === file.readOnly && value.editable === false) && fits(value),
    isAdmission: (value: unknown, change: Change): value is HostOperationAdmission<AgentFileSummary<Source>> =>
      isHostOperationAdmission(value, (summary): summary is AgentFileSummary<Source> => isRecord(summary) && onlyKeys(summary, [...sourceKeys, 'content'])
        && isSource(summary, change.target) && summary.content === change.content && file.isText(summary.content)) && fits(value),
    isReceipt: (value: unknown, target: Target, operation: string): value is HostOperationReceipt<Target, Result> =>
      isHostOperationReceipt(value, operation, file.prefix, file.isTarget, isResult) && file.sameTarget(value.subject, target)
        && (value.result === undefined || (file.result ? file.result.agrees(value.result, value.applied) : value.applied === true)),
  };
}
