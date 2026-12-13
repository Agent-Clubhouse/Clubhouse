import { randomUUID } from 'node:crypto';
import type { McpInstallReviewCard } from '../../../shared/ipc-types';

export const installationActions = {
  list_mcp_installations: 'List installations',
  get_mcp_install_status: 'Read installation status',
  propose_mcp_install: 'Stage installation settings',
  apply_mcp_install: 'Apply installation',
  check_mcp_install_loaded: 'Check loaded status',
  verify_mcp_install: 'Verify installation identity',
  disconnect_mcp_install: 'Disconnect installation',
  reload_mcp_install: 'Reload agent',
} as const;
export type InstallationTool = keyof typeof installationActions;

export function isInstallationTool(name: unknown): name is InstallationTool {
  return typeof name === 'string' && Object.prototype.hasOwnProperty.call(installationActions, name);
}

const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const fields = {
  project: /^proj_[0-9]{13}_[a-z0-9]{6}$/,
  agent: /^durable_[0-9]{13}_(?:[a-z0-9]{6}|[0-9a-f]{16})$/,
  part: new RegExp('^asset-' + uuid + '$'),
  definition: new RegExp('^definition-' + uuid + '$'),
  settings: new RegExp('^settings-' + uuid + '$'),
  secretRef: new RegExp('^slot-' + uuid + '$'),
  mode: /^(local|revoke)$/,
};
type Field = keyof typeof fields;
export type Selection = Readonly<Record<'agent' | 'project', string> & Partial<Record<Field, string>>>;

export function installationSchema(name: InstallationTool) {
  const required: Field[] = ['project', 'agent'];
  if (name !== 'list_mcp_installations') required.push('part');
  if (name === 'propose_mcp_install') required.push('definition', 'settings');
  if (name === 'disconnect_mcp_install') required.push('mode');
  const keys: Field[] = name === 'propose_mcp_install' ? [...required, 'secretRef'] : required;
  // Keep the published schema portable. The parser enforces exact IDs and rejects extra keys.
  const properties = Object.fromEntries(keys.map(key => [key, key === 'mode'
    ? { type: 'string', enum: ['local', 'revoke'] }
    : { type: 'string', minLength: 1, maxLength: 64 }]));
  return { type: 'object' as const, properties, required };
}

/** Shared by the bridge before logging and by direct calls before any call key. */
export function parseInstallationCall(name: unknown, args: unknown): Selection | null {
  try {
    if (!isInstallationTool(name) || !args || typeof args !== 'object'
      || ![Object.prototype, null].includes(Object.getPrototypeOf(args))) return null;
    const { properties, required } = installationSchema(name);
    const values: Partial<Record<Field, string>> = {};
    for (const key of Reflect.ownKeys(args)) {
      if (typeof key !== 'string' || !Object.prototype.hasOwnProperty.call(properties, key)) return null;
      const descriptor = Object.getOwnPropertyDescriptor(args, key);
      const field = key as Field;
      if (!descriptor?.enumerable || typeof descriptor.value !== 'string' || descriptor.value.length > 64
        || !fields[field].test(descriptor.value)) return null;
      values[field] = descriptor.value;
    }
    return required.every(key => Object.prototype.hasOwnProperty.call(values, key))
      ? Object.freeze(values) as Selection : null;
  } catch {
    // telemetry-exempt: malformed inputs must never be logged.
    return null;
  }
}

export type Preview = Pick<McpInstallReviewCard, 'host' | 'agent' | 'part' | 'urlHost' | 'scopes' | 'changes'>;
export type EntrySurface = (current: () => boolean) => Promise<'entered' | 'unavailable'>;

export interface ReviewRequest {
  readonly tool: InstallationTool;
  readonly caller: string;
  readonly selection: Selection;
  /** Caller registration, grant, assignment, lifecycle epoch and immutable plan revision. */
  readonly binding: readonly unknown[];
  readonly preview: Preview;
  readonly current: () => boolean;
  /** Opens a host-owned write-only editor bound to this plan's staged slot. */
  readonly enter?: EntrySurface;
}

type Review = {
  request: ReviewRequest;
  card: McpInstallReviewCard;
  state: 'waiting' | 'entering' | 'accepted' | 'declined';
};

function display(value: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 160
    || /[\p{Cc}\p{Cf}]/u.test(value)) throw new Error('Invalid preview');
  return value;
}

function snapshot(preview: Preview): Preview {
  const { host, agent, part, urlHost, scopes, changes } = preview;
  if (typeof urlHost !== 'string' || new URL('https://' + urlHost).host !== urlHost
    || !Array.isArray(scopes) || scopes.length > 64 || !Array.isArray(changes)
    || !changes.length || changes.length > 32) throw new Error('Invalid preview');
  return Object.freeze({
    host: display(host), agent: display(agent), part: display(part), urlHost: display(urlHost),
    scopes: Object.freeze(Array.from(scopes, display)), changes: Object.freeze(Array.from(changes, display)),
  });
}

function equal(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function same(a: ReviewRequest, b: ReviewRequest): boolean {
  const x = a.preview, y = b.preview;
  return equal(a.binding, b.binding) && !!a.enter === !!b.enter
    && Object.keys(fields).every(k => a.selection[k as Field] === b.selection[k as Field])
    && x.host === y.host && x.agent === y.agent && x.part === y.part && x.urlHost === y.urlHost
    && equal(x.scopes, y.scopes) && equal(x.changes, y.changes);
}

/** Answers release exactly one matching retry. An IPC answer never runs an agent operation. */
export class InstallationReviews {
  private readonly rows = new Map<string, Review>();
  private readonly listeners = new Set<() => void>();
  constructor(private readonly now: () => number = Date.now) {}

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }

  private live(row: Review): boolean {
    try {
      return this.rows.get(row.card.id) === row && this.now() < row.card.expiresAt && row.request.current();
    } catch {
      // telemetry-exempt: a stale host or grant retires the review.
      return false;
    }
  }

  list(): readonly McpInstallReviewCard[] {
    const cards: McpInstallReviewCard[] = [];
    for (const [id, row] of this.rows) {
      if (!this.live(row)) this.rows.delete(id);
      else if (row.state === 'waiting' || row.state === 'entering') cards.push(row.card);
    }
    return cards;
  }

  request(input: ReviewRequest): 'pending' | 'approved' | 'declined' {
    const preview = snapshot(input.preview);
    const request = { ...input, preview, binding: [...input.binding] };
    if (!request.current()) return 'declined';
    this.list();
    for (const [id, row] of this.rows) {
      const prior = row.request;
      if (prior.caller !== request.caller || prior.tool !== request.tool
        || prior.selection.agent !== request.selection.agent || prior.selection.project !== request.selection.project
        || prior.selection.part !== request.selection.part) continue;
      if (same(prior, request)) {
        if (row.state === 'waiting' || row.state === 'entering') return 'pending';
        this.rows.delete(id);
        return row.state === 'accepted' ? 'approved' : 'declined';
      }
      this.rows.delete(id);
    }
    if (this.rows.size >= 64) return 'declined';
    const id = randomUUID();
    const card = Object.freeze({
      ...preview, id, action: installationActions[request.tool], expiresAt: this.now() + 120_000,
      entryRequired: !!request.enter,
    });
    this.rows.set(id, { request, card, state: 'waiting' });
    this.changed();
    return 'pending';
  }

  private waiting(id: string, action: string, expiresAt: number): Review | undefined {
    const row = this.rows.get(id);
    if (row?.state === 'waiting' && row.card.action === action && row.card.expiresAt === expiresAt
      && this.live(row)) return row;
    return undefined;
  }

  answer(id: string, action: string, expiresAt: number, approve: boolean): 'accepted' | 'declined' | 'stale' {
    const row = this.waiting(id, action, expiresAt);
    if (!row || typeof approve !== 'boolean' || (approve && row.card.entryRequired)) return 'stale';
    row.state = approve ? 'accepted' : 'declined';
    this.changed();
    return row.state;
  }

  async enter(id: string, action: string, expiresAt: number, present: () => boolean): Promise<'entered' | 'unavailable'> {
    const row = this.waiting(id, action, expiresAt);
    if (!row?.card.entryRequired || !row.request.enter) return 'unavailable';
    row.state = 'entering';
    const current = () => row.state === 'entering' && this.live(row) && present();
    try {
      if (!current() || await row.request.enter(current) !== 'entered' || !current()) return 'unavailable';
      row.card = Object.freeze({ ...row.card, entryRequired: false });
      return 'entered';
    } catch {
      // telemetry-exempt: no editor diagnostics cross this boundary.
      return 'unavailable';
    } finally {
      row.state = 'waiting';
      this.changed();
    }
  }
}

export const installationReviews = new InstallationReviews();
