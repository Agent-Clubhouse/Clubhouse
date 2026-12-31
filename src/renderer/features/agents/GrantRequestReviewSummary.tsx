/**
 * What a Clubhouse permission request says before anyone answers it, the same
 * for this computer's requests (GrantRequestList) and another computer's
 * (RemoteApprovals): description, reason, every reviewed fact as readable
 * fields, then the raw JSON behind a toggle.
 *
 * Only a JSON object whose fields are shown above is ever collapsed. Text that
 * isn't one (malformed arguments, prose, a bare list) stays in view, and so
 * does an argument its review card doesn't cover. Display only: digests and
 * answers use the request itself.
 */

import { useId, useState, type ReactNode } from 'react';
import { connectionApprovalView, type ConnectionApprovalView } from '../../../shared/approval-routing';
import type { AppUpdateApproval } from '../../../shared/app-update';
import { CONNECTION_SWITCHES, NEW_CONNECTION_DISABLED_TOOLS } from '../../../shared/connection-grants';
import {
  BROWSER_EVALUATE_WARNING, formatFileOfferSize, GRANT_MODE_LABELS,
  type FileOfferReview, type GrantChangeReview, type GrantRequest, type RemoteCreateReview,
} from '../../../shared/grant-requests';
import { isPlainRecord } from '../../../shared/records';
import type { MobileGrantRequest } from '../../../shared/mobile-control';
import type { ImportedAgentReview } from '../../../shared/project-import';
import { textRole } from '../../components/typography';
import { ImportAgentReview, ImportReview } from '../projects/ImportReview';
import { BrowserEvaluateReview } from './BrowserEvaluateReview';
import { ChevronDown, ChevronRight } from './chat/icons';
import { DeleteAgentsReview } from './DeleteAgentsReview';

// ── Reading the payload ─────────────────────────────────────────────

type JsonObject = Record<string, unknown>;
interface JsonPayload { raw: string; value: JsonObject }

export interface RawRequestPayload {
  /** The plain-words line, without any JSON that followed it. */
  detail?: string;
  /** Text that isn't a JSON object with fields. Always shown. */
  texts: Array<{ text: string; fromArguments: boolean }>;
  /** JSON objects, the call's arguments first. */
  json: JsonPayload[];
}

/** JSON nested deeper than this is shown as its text, so drawing its fields can't exhaust the stack. */
const MAX_DEPTH = 32;

/** Level by level, not by recursion: the value can be as deep as its text is long. */
function deeperThan(value: object, max: number): boolean {
  let level: object[] = [value];
  for (let depth = 1; level.length > 0; depth++) {
    if (depth > max) return true;
    level = level.flatMap((item) => Object.values(item).filter((child): child is object => typeof child === 'object' && child !== null));
  }
  return false;
}

/** A JSON object with at least one field; null for anything else, which is then shown as it is. */
function parseJsonObject(text: string): JsonObject | null {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0 && !deeperThan(value, MAX_DEPTH) ? value as JsonObject : null;
  } catch {
    // telemetry-exempt: text that isn't JSON is shown as written
    return null;
  }
}

/** Prose followed by a JSON object that starts on its own line and runs to the end. */
function splitTrailingJson(text: string): { prose: string; json?: JsonPayload } {
  const whole = parseJsonObject(text);
  if (whole) return { prose: '', json: { raw: text, value: whole } };
  for (let at = text.indexOf('\n{'); at !== -1; at = text.indexOf('\n{', at + 1)) {
    const raw = text.slice(at + 1);
    const value = parseJsonObject(raw);
    if (value) return { prose: text.slice(0, at).trim(), json: { raw, value } };
  }
  return { prose: text.trim() };
}

/** `details` repeats the plain-words line and the arguments (ask-first): what it says beyond them. */
function beyond(details: string, detail: string | undefined, argumentsText: string | undefined): string {
  let rest = details;
  if (detail && (rest === detail || rest.startsWith(`${detail}\n`))) rest = rest.slice(detail.length).replace(/^\n+/, '');
  if (argumentsText && (rest === argumentsText || rest.endsWith(`\n${argumentsText}`))) rest = rest.slice(0, rest.length - argumentsText.length);
  return rest.trim();
}

export function extractRawRequestPayload(request: { detail?: string | null; argumentsText?: string | null; details?: string | null }): RawRequestPayload {
  const { detail, argumentsText, details } = request;
  const texts: RawRequestPayload['texts'] = [];
  const json: JsonPayload[] = [];
  const add = (text: string, fromArguments: boolean) => {
    const split = splitTrailingJson(text);
    if (split.prose && !texts.some((t) => t.text === split.prose)) texts.push({ text: split.prose, fromArguments });
    if (split.json && !json.some((j) => JSON.stringify(j.value) === JSON.stringify(split.json!.value))) json.push(split.json);
  };
  if (argumentsText) {
    const value = parseJsonObject(argumentsText);
    if (value) json.push({ raw: argumentsText, value });
    else texts.push({ text: argumentsText, fromArguments: true });
  }
  const described = detail ? splitTrailingJson(detail) : undefined;
  if (described?.json) add(described.json.raw, false);
  const rest = details ? beyond(details, detail ?? undefined, argumentsText ?? undefined) : '';
  if (rest) add(rest, false);
  return { ...(described?.prose && { detail: described.prose }), texts, json };
}

export interface SummaryField { key: string; label: string; value: string }

// A Map: a request can name a field `constructor`, which a plain object would answer for.
const ACRONYMS: ReadonlyMap<string, string> = new Map([['id', 'ID'], ['url', 'URL'], ['cli', 'CLI'], ['mcp', 'MCP'], ['mcps', 'MCPs']]);

/** `projectPath` and `project_path` both read "Project path". */
export function humanizeKey(key: string): string {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[\s_-]+/).filter(Boolean)
    .map((word) => (word.length > 1 && word === word.toUpperCase() ? word : ACRONYMS.get(word.toLowerCase()) ?? word.toLowerCase()));
  const label = words.join(' ');
  return label ? label.charAt(0).toUpperCase() + label.slice(1) : key || '(unnamed)';
}

/** Deeper values are written as JSON, still in full. */
const NESTED_LEVELS = 4;
const indented = (text: string) => text.replace(/\n/g, '\n  ');

function compactJson(value: object): string {
  try {
    return JSON.stringify(value);
  } catch {
    // telemetry-exempt: too deep to write out; the reader is told, and the review still draws
    return '(nested too deeply to show here)';
  }
}

/** A JSON value in words, complete: nothing is cut or counted instead of shown. */
export function formatFieldValue(value: unknown, level = 0): string {
  if (value === null || value === undefined) return 'Not set';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'string') return value.trim() ? value : value ? JSON.stringify(value) : '(empty)';
  if (typeof value !== 'object') return String(value);
  const entries = Object.entries(value);
  if (entries.length === 0) return '(empty)';
  if (level >= NESTED_LEVELS) return compactJson(value);
  if (Array.isArray(value)) return value.map((item) => `• ${indented(formatFieldValue(item, level + 1))}`).join('\n');
  return entries.map(([key, item]) => {
    const text = formatFieldValue(item, level + 1);
    const nested = typeof item === 'object' && item !== null && Object.keys(item).length > 0 && level + 1 < NESTED_LEVELS;
    return `${humanizeKey(key)}:${nested ? `\n  ${indented(text)}` : ` ${indented(text)}`}`;
  }).join('\n');
}

/** Every top-level key of a JSON object, in its own order. Null when the text isn't one. */
export function parseStructuredJsonFields(text: string): SummaryField[] | null {
  const value = parseJsonObject(text);
  return value && fieldsOf(value);
}

function fieldsOf(value: object, except: readonly string[] = []): SummaryField[] {
  return Object.entries(value).filter(([key]) => !except.includes(key))
    .map(([key, item]) => ({ key, label: humanizeKey(key), value: formatFieldValue(item) }));
}

// ── Cards ───────────────────────────────────────────────────────────

const CARD = `rounded border border-surface-0 bg-ctp-mantle p-2 ${textRole.caption}`;

/** Facts as label and value. A long value scrolls in place, so the answers stay where they are (#3606). */
export function SummaryFields({ fields, testId }: { fields: readonly SummaryField[]; testId?: string }) {
  return (
    <dl className={`${CARD} grid grid-cols-[minmax(0,7.5rem)_minmax(0,1fr)] gap-x-3 gap-y-1`} data-testid={testId}>
      {fields.map(({ key, label, value }) => (
        <div key={key} className="contents">
          <dt className="break-words text-ctp-overlay1">{label}</dt>
          <dd className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words text-ctp-text">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

const field = (label: string, value: string): SummaryField => ({ key: label, label, value });

/** Structured before → after review for a self-permission change request (#5889). */
export function GrantChangeReviewCard({ review }: { review: GrantChangeReview }) {
  return (
    <div className={`rounded border border-surface-0 bg-ctp-mantle/60 p-2 ${textRole.caption} flex flex-col gap-1`} data-testid="grant-change-review">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className={`${textRole.emphasis} text-ctp-text`}>{review.actionLabel}</span>
        <span className="text-ctp-overlay1">({review.action})</span>
        <span>on</span>
        <span className={`${textRole.emphasis} text-ctp-text`}>{review.targetLabel}</span>
      </div>
      <div className="flex items-center gap-1.5" data-testid="grant-change-transition">
        <span>{GRANT_MODE_LABELS[review.beforeMode]}</span>
        <span aria-hidden="true">→</span>
        <span className={`${textRole.emphasis} text-ctp-text`}>{GRANT_MODE_LABELS[review.afterMode]}</span>
      </div>
      {review.widerAskLabel && (
        <p className="text-ctp-overlay1" data-testid="grant-change-wider-ask">
          Still asks first through {review.widerAskLabel}.
        </p>
      )}
      {review.triggeredByRemote && (
        <p className="text-ctp-warning" data-testid="grant-change-remote-warning">
          Requested during a remote or federated turn — requires your approval.
        </p>
      )}
    </div>
  );
}

/** All operation-bearing fields stay visible, even when an unsafe row cannot be answered here. */
export function ConnectionDetails({ view, testId }: { view: ConnectionApprovalView; testId?: string }) {
  const tools = (allow: string[] | undefined) => allow === undefined
    ? `New direction defaults: ${CONNECTION_SWITCHES.filter((s) => !NEW_CONNECTION_DISABLED_TOOLS.includes(s.tool)).map((s) => s.tool).join(', ')}. Existing direction switches stay as saved.`
    : `Allowed: ${allow.join(', ') || 'none'}. Disabled: ${CONNECTION_SWITCHES.filter((s) => !allow.includes(s.tool)).map((s) => s.tool).join(', ') || 'none'}.`;
  const disconnect = view.tool === 'disconnect_agents';
  return <SummaryFields testId={testId} fields={[
    field('Tool', view.tool),
    field('from', view.from ?? 'Unreadable'),
    field('to', view.to ?? 'Unreadable'),
    field('Direction (twoWay)', view.twoWay === undefined ? 'Unreadable' : view.twoWay ? 'true — both directions' : 'false — from → to only'),
    field('Tools', disconnect ? "Removes this agent's connection source; other sources and saved tool settings stay." : tools(view.allow)),
    ...(!disconnect && (view.twoWay || view.allowBack) ? [field('Reverse tools (when twoWay)', tools(view.allowBack ?? view.allow))] : []),
    ...(disconnect && (view.allow || view.allowBack) ? [field('Unexpected tools', [...(view.allow ?? []), ...(view.allowBack ?? [])].join(', '))] : []),
  ]} />;
}

/** A group project another computer asks to create here (#3547). */
export function RemoteCreateReviewCard({ review }: { review: RemoteCreateReview }) {
  return <SummaryFields testId="remote-create-review" fields={[
    field('Asked by', review.machineName),
    field('Computer ID', review.machine),
    field('Group project', review.name),
    field('Scope', review.scopeLabel),
    field('Members', review.membershipLabel),
    field('Excluded', review.excluded.join(', ') || 'None'),
  ]} />;
}

const SENDER_KINDS: ReadonlyMap<string, string> = new Map<FileOfferReview['sender']['actor'], string>([['human', 'Person'], ['agent', 'Agent'], ['dispatcher', 'Dispatcher']]);

/** A file another computer offers this one (#5167). */
export function FileOfferReviewCard({ review }: { review: FileOfferReview }) {
  const expires = new Date(review.offerExpiresAt);
  return <SummaryFields testId="file-offer-review" fields={[
    field('From', `${SENDER_KINDS.get(review.sender.actor) ?? review.sender.actor}: ${review.sender.name}`),
    field('Computer', review.machineName),
    field('Computer ID', review.machine),
    field('File', review.file.name),
    field('Size', formatFileOfferSize(review.file.size)),
    field('Reported type', review.file.reportedType || 'Not reported'),
    field('Offer expires', Number.isNaN(expires.getTime()) ? review.offerExpiresAt : expires.toLocaleString()),
  ]} />;
}

/** An app update, with the agents Restart now would interrupt. */
export function AppUpdateReviewCard({ update, machineName }: { update: AppUpdateApproval; machineName?: string }) {
  const agents = update.workingAgents ?? [];
  return (
    <div className={`${CARD} flex flex-col gap-1 break-words`} data-testid="app-update-review">
      <p>{`Update Clubhouse to ${update.version}${machineName ? ` on ${machineName}` : ''}.`}</p>
      <p>{agents.length > 0 ? `Working agents: ${agents.map((a) => `${a.name} (${a.agentId})`).join(', ')}.` : 'No agents are currently working.'}</p>
    </div>
  );
}

/** The orchestration policy's own names, apart from the agent's Access row. */
const HELPER_LABELS: ReadonlyMap<string, string> = new Map([['access', 'Helper access'], ['control', 'Helper control']]);

/** What ImportAgentReview leaves to the raw JSON: permissions, sandbox, parts and the rest of the settings. */
function agentReviewFields(review: ImportedAgentReview): SummaryField[] {
  const { orchestration, grants, ...settings } = review.settings;
  // The card above says whether it connects. The policy's own copy is always off here, and would read as a contradiction.
  const said = ['orchestrate', 'crossProjectHelpers', ...(orchestration?.connectToDispatcher ? [] : ['connectToDispatcher'])];
  return [
    field('Import ID', review.importId),
    field('Project ID', review.projectId),
    field('Isolate MCPs', settings.isolateMcps === false ? 'Off' : 'On'),
    ...fieldsOf(settings, ['orchestrator', 'model', 'effort', 'access', 'freeAgentMode', 'isolateMcps']),
    ...(grants ? [field('Clubhouse permissions', formatFieldValue(grants))] : []),
    ...(orchestration ? fieldsOf(orchestration, said).map((f) => ({ ...f, label: HELPER_LABELS.get(f.key) ?? f.label })) : []),
    ...(review.setup ? fieldsOf(review.setup, ['templateId']) : []),
  ];
}

// ── The review ──────────────────────────────────────────────────────

type ReviewCards = Pick<GrantRequest, 'requestId' | 'kind' | 'toolName' | 'details' | 'detail' | 'argumentsText' | 'reason' | 'update' | 'importReview'
  | 'agentReview' | 'deleteReview' | 'remoteCreateReview' | 'browserEvaluateReview' | 'fileOfferReview' | 'grantChangeReview' | 'expiresAt'>;
export type ReviewedRequest = ReviewCards & { actions: readonly string[] };

/** Another computer's request in the same shape as this computer's own. */
export function reviewedRemoteRequest(request: MobileGrantRequest): ReviewedRequest {
  const { toolName, detail, reason, arguments: argumentsText, ...rest } = request;
  return { ...rest, toolName: toolName ?? undefined, detail: detail ?? undefined, reason: reason ?? undefined, argumentsText: argumentsText ?? undefined };
}

/** Arguments each review card already shows, as its host built it. Any other argument gets its own field. */
function coveredArguments(r: ReviewedRequest, connection: ConnectionApprovalView | null): readonly string[] | null {
  if (r.agentReview) return ['review', 'template', 'importId', 'project', 'name', 'templateId', 'connectToDispatcher', 'settings', 'blocks', 'skills', 'mcps', 'plugins'];
  if (r.importReview) return ['plan', 'planId', 'destination'];
  if (r.deleteReview) return ['items'];
  if (r.remoteCreateReview) return ['machine', 'requestId'];
  if (r.update) return ['version'];
  // Arguments the table can't represent exactly are listed as sent too, so a wrong type is seen.
  if (connection) return connection.canonical ? ['from', 'to', 'twoWay', 'two_way', 'allow', 'allow_back'] : [];
  return null;
}

/** Lines a card already says word for word, as main wrote them. */
function repeatedLines(r: ReviewedRequest): string[] {
  const lines: string[] = [];
  if (r.browserEvaluateReview) lines.push(BROWSER_EVALUATE_WARNING);
  if (r.update) {
    const agents = r.update.workingAgents ?? [];
    lines.push(agents.length > 0
      ? `Working agents that Restart now would interrupt: ${agents.map((a) => `${a.name} (${a.agentId})`).join(', ')}.`
      : 'No agents are currently working.');
  }
  if (r.remoteCreateReview) {
    const { scopeLabel, membershipLabel, excluded } = r.remoteCreateReview;
    lines.push([`Covers: ${scopeLabel}.`, `Starting members: ${membershipLabel}.`, ...(excluded.length ? [`Kept out: ${excluded.join(', ')}.`] : [])].join('\n'));
  }
  return lines;
}

const TEST_IDS = {
  local: {
    connection: 'grant-request-connection-details', fields: 'grant-request-structured-fields', text: 'grant-request-text',
    argumentsText: 'grant-request-text', toggle: 'grant-request-raw-toggle', raw: 'grant-request-raw-json',
  },
  remote: {
    connection: 'dispatcher-remote-connection-details', fields: 'dispatcher-remote-approval-structured-fields', text: 'dispatcher-remote-approval-text',
    argumentsText: 'dispatcher-remote-approval-arguments', toggle: 'dispatcher-remote-approval-raw-toggle', raw: 'dispatcher-remote-approval-arguments',
  },
} as const;

/** The exact JSON, collapsed until asked for. Key it by request, so the next request starts collapsed. */
function RawJsonDisclosure({ text, ids }: { text: string; ids: { toggle: string; raw: string } }) {
  const [showRaw, setShowRaw] = useState(false);
  const id = useId();
  return (
    <div className="flex flex-col items-start gap-1">
      <button
        type="button"
        className={`${textRole.help} flex items-center gap-1 rounded py-0.5 hover:text-ctp-text`}
        aria-expanded={showRaw}
        aria-controls={showRaw ? id : undefined}
        onClick={() => setShowRaw((shown) => !shown)}
        data-testid={ids.toggle}
      >
        {showRaw ? <ChevronDown /> : <ChevronRight />}
        {showRaw ? 'Hide raw JSON' : 'Inspect raw JSON'}
      </button>
      {showRaw && <pre id={id} className={`max-h-40 w-full overflow-auto rounded bg-ctp-mantle p-2 ${textRole.caption} whitespace-pre-wrap break-words`} data-testid={ids.raw}>{text}</pre>}
    </div>
  );
}

/** Everything between a request's headline and what Allow does. */
export function GrantRequestReviewSummary({ request: r, headline, surface, machineName, shorten = (text) => text }: {
  request: ReviewedRequest;
  /** The line already shown above, not said twice. */
  headline: string;
  surface: keyof typeof TEST_IDS;
  machineName?: string;
  /** How much unparsed or raw text this surface shows. */
  shorten?: (text: string) => string;
}) {
  const ids = TEST_IDS[surface];
  const { detail, texts, json } = extractRawRequestPayload(r);
  const connection = connectionApprovalView({
    kind: r.kind, actions: [...r.actions], toolName: r.toolName ?? null, arguments: r.argumentsText ?? json[0]?.raw ?? r.details ?? null,
  });
  const covered = coveredArguments(r, connection);
  // The first object is the call's arguments. Another one is more to read, whatever the card covers.
  const fields = json.map(({ value }, index) => {
    if (index === 0 && !covered?.includes('settings') && isPlainRecord(value.settings) && typeof value.settings.isolateMcps === 'boolean') {
      const { isolateMcps, ...otherSettings } = value.settings;
      const { settings: _settings, isolationOptOutAgents, ...otherArgs } = value;
      return [
        field('Isolate MCPs', isolateMcps ? 'On' : 'Off'),
        ...(Array.isArray(isolationOptOutAgents) && isolationOptOutAgents.length > 0
          ? [field('Agents turning isolation off', formatFieldValue(isolationOptOutAgents))] : []),
        ...fieldsOf({ ...otherArgs, ...(Object.keys(otherSettings).length && { settings: otherSettings }) }, covered ?? []),
      ];
    }
    if (index > 0 || !covered) return fieldsOf(value);
    const reasonSaid = typeof value.reason === 'string' && value.reason.trim() === r.reason;
    return fieldsOf(value, reasonSaid ? [...covered, 'reason'] : covered);
  }).filter((list) => list.length > 0);
  const repeated = repeatedLines(r);
  const said = (text: string) => text === headline.trim() || repeated.includes(text);
  const extraTexts = texts.filter(({ text }) => !said(text.trim()) && text !== detail);
  const cards: ReactNode = <>
    {r.grantChangeReview && <GrantChangeReviewCard review={r.grantChangeReview} />}
    {r.importReview && <ImportReview plan={r.importReview} />}
    {r.agentReview && <>
      <ImportAgentReview review={r.agentReview} />
      <SummaryFields fields={agentReviewFields(r.agentReview)} testId="agent-review-settings" />
    </>}
    {r.browserEvaluateReview && <BrowserEvaluateReview review={r.browserEvaluateReview} expiresAt={r.expiresAt} />}
    {r.deleteReview && <DeleteAgentsReview review={r.deleteReview} />}
    {connection && <ConnectionDetails view={connection} testId={ids.connection} />}
    {r.remoteCreateReview && <RemoteCreateReviewCard review={r.remoteCreateReview} />}
    {r.fileOfferReview && <FileOfferReviewCard review={r.fileOfferReview} />}
    {r.update && <AppUpdateReviewCard update={r.update} machineName={machineName} />}
  </>;
  return (
    <>
      {detail && !said(detail) && <p className="whitespace-pre-wrap break-words text-ctp-subtext1">{detail}</p>}
      {r.reason && <p className="break-words text-ctp-subtext1">Its reason: {r.reason}</p>}
      {cards}
      {extraTexts.map(({ text, fromArguments }) => (
        <p key={text} className={`max-h-40 overflow-auto ${CARD} whitespace-pre-wrap break-words`} data-testid={fromArguments ? ids.argumentsText : ids.text}>{shorten(text)}</p>
      ))}
      {fields.length > 0 && (
        <div className="flex flex-col gap-1.5" data-testid={ids.fields}>
          {fields.map((list, index) => <SummaryFields key={index} fields={list} />)}
        </div>
      )}
      {json.length > 0 && <RawJsonDisclosure key={r.requestId} text={shorten(json.map(({ raw }) => raw).join('\n\n'))} ids={ids} />}
    </>
  );
}
