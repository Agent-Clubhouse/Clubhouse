// Clubhouse-owned typings for the vendored Framebriar Node SDK (index.mjs). Not part of
// the vendored file set: scripts/vendor-framebriar.mjs keeps *.d.mts files when it
// re-vendors. Covers the surface Clubhouse uses; see adapters/node/README.md upstream.

export declare const FRAMEBRIAR_ENDPOINT: string;

/** Electron 42+. The store uses it when all three methods exist (the only API in Electron 46+). */
export interface AsyncSafeStorageLike {
  isAsyncEncryptionAvailable(): Promise<boolean>;
  encryptStringAsync(plain: string): Promise<Buffer>;
  decryptStringAsync(encrypted: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>;
  getSelectedStorageBackend?(): string;
}

/** The sync API (deprecated in Electron 45, removed in 46): the store's fallback. */
export interface SyncSafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plain: string): Buffer;
  decryptString(encrypted: Buffer): string;
  getSelectedStorageBackend?(): string;
}

export type SafeStorageLike = AsyncSafeStorageLike | SyncSafeStorageLike;

export type FramebriarAccessState =
  | 'disconnected' | 'checking' | 'connecting' | 'connected' | 'offline' | 'stopped' | 'disconnecting'
  | 'expired' | 'access-required' | 'connection-uncertain' | 'enrollment-response-rejected' | 'storage-unavailable' | 'migration-required';

export type FramebriarNotice = 'expired' | 'access-required' | 'connection-uncertain' | 'enrollment-response-rejected' | 'migration-required';

/** Why a 2xx JSON redeem reply was refused. A closed set, never response text. */
export type FramebriarNoticeReason = 'invalid-deadline' | 'invalid-token' | 'wrong-game' | 'invalid-response';

export interface FramebriarAccessView {
  state: FramebriarAccessState;
  connected: boolean;
  enrolled: boolean;
  canCapture: boolean;
  notice: FramebriarNotice | null;
  /** Null except with `enrollment-response-rejected`. Clubhouse keeps it in the local log only. */
  noticeReason: FramebriarNoticeReason | null;
  /** ISO time: the enrollment deadline (30 days by default, up to 365 per invitation). */
  expiresAt: string | null;
  /** Only the current, unexpired access token can advertise incident support. */
  feedbackCorrelationVersion?: 1 | null;
}

export interface FramebriarOutboxView {
  state: 'checking' | 'available' | 'storage-unavailable' | string;
  items: number;
  bytes: number;
  maxItems: number;
  maxBytes: number;
  blocked: number;
  correlationWaiting?: number;
  /** Reports whose enrollment isn't the current one, or whose state/binding couldn't be read; also counted in items and bytes. */
  heldForEnrollment: number;
  /** Their media bytes. */
  heldBytes: number;
  /** Part of heldForEnrollment: reports held because their state.json or binding.json is present but can't be read or parsed. */
  heldUnreadable: number;
  /** Their media bytes. */
  heldUnreadableBytes: number;
  /** Opaque: pass it back to release. Null when nothing is held or there's no active enrollment. */
  releaseToken: string | null;
  /** Opaque: pass it back to clear, never in place of releaseToken. Null when nothing is held or the enrollment can't be read. Works unenrolled. */
  clearToken: string | null;
  retention: 'until-delivered-or-cleared';
}

export interface FramebriarReceipt {
  id: string;
  status?: string;
  gameId?: string;
}

export interface FramebriarAccess {
  readonly endpoint: string;
  readonly gameId: string;
  status(): FramebriarAccessView;
  subscribe(fn: (view: FramebriarAccessView) => void): () => void;
  start(): Promise<FramebriarAccessView>;
  stop(): void;
  connect(invitation: string): Promise<boolean>;
  disconnect(): Promise<{ forgotten: boolean; revoked: boolean | null }>;
  getToken(): Promise<string | undefined>;
  /** Local identity for binding reports, never on the wire. Rejects when storage is unavailable. */
  enrollmentState(): Promise<{ enrollmentRef: string | null; active: boolean }>;
  /** Awaited after a change is durable and before its token can be used. Null on disconnect. */
  onEnrollmentChange(fn: (change: { enrollmentRef: string | null }) => void | Promise<void>): () => void;
  dispose(): void;
}

export type FramebriarHeldCode = 'stale-release' | 'not-enrolled' | 'storage-unavailable';

export interface FramebriarOutbox {
  status(): FramebriarOutboxView;
  subscribe(fn: (view: FramebriarOutboxView) => void): () => void;
  onReceipt(fn: (receipt: FramebriarReceipt) => void): () => void;
  clear(): Promise<void>;
  /** `released` doesn't mean delivered: delivery follows asynchronously. */
  releaseHeldReports(input: { releaseToken: string }): Promise<{ released: number; remaining: number; failed: number; code?: FramebriarHeldCode }>;
  /** Discards held reports only, and works unenrolled. A stale token removes nothing and says stale-release. */
  clearHeldReports(input: { clearToken: string }): Promise<{ cleared: number; remaining: number; failed: number; code?: FramebriarHeldCode }>;
  dispose(): void;
}

export interface FramebriarSnapshot {
  readonly png: Buffer | null;
  readonly capturedAt: string;
  readonly traceId?: string;
  readonly spanId?: string;
  readonly incident?: FramebriarIncident | null;
  /** From open(). Stays in draft memory, and prepare() needs it with anything supplied. */
  readonly enrollmentRef: string | null;
}

/** Upstream docs/feedback-diagnostics-v1.md. A report's own diagnostics; normalizeDiagnostics is what enforces it. */
export type FramebriarDiagnosticsState = 'attached' | 'none' | 'left_out' | 'unavailable';

export interface FramebriarDiagnosticsEntry {
  at: string;
  level: 'debug' | 'info' | 'warn' | 'error';
  ns: string;
  event: string;
  attrs?: Record<string, string | number>;
}

export interface FramebriarDiagnosticsDelivery {
  queued: number;
  lastResult: string;
}

export interface FramebriarReportDiagnostics {
  v: 1;
  state: FramebriarDiagnosticsState;
  reason?: string;
  windowStart?: string;
  windowEnd?: string;
  lines: number;
  bytes: number;
  dropped: number;
  droppedAttrs: number;
  entries: FramebriarDiagnosticsEntry[];
  delivery?: FramebriarDiagnosticsDelivery;
}

export declare const DIAGNOSTICS_LIMITS: { readonly totalBytes: number; readonly entries: number; readonly stringBytes: number; readonly attrsPerEntry: number };
export declare const DIAGNOSTICS_CONTRACT: {
  readonly tokenPattern: string;
  readonly deliveryResults: readonly string[];
  readonly attrs: {
    readonly numbers: readonly string[];
    readonly enums: { readonly failure: readonly string[]; readonly link: readonly string[] };
    readonly shortTokenPattern: string;
  };
};
export declare function normalizeDiagnostics(raw: unknown, limits?: { maxBytes?: number; maxEntries?: number }): FramebriarReportDiagnostics;

/** Upstream incident v1. Desktop-origin support is pending; never invent a phone identity. */
export interface FramebriarIncident {
  readonly version: 1;
  readonly id: string;
  readonly capturedAt: string;
  readonly windowStart: string;
  readonly windowEnd: string;
  readonly availability: 'recorded' | 'unavailable' | 'collection_off';
  readonly phoneInstanceId: string;
  readonly hostInstanceIds: readonly string[];
  readonly connectionIds: readonly string[];
  readonly traces: readonly { readonly traceId: string; readonly spanId: string }[];
  readonly backendRef?: string;
}

export interface FramebriarPrepared {
  readonly report: Readonly<Record<string, unknown> & { id: string; traceId?: string; spanId?: string }>;
  readonly png: Buffer | null;
  /** Beside the report, never in it. */
  readonly enrollmentRef: string | null;
}

export interface FramebriarSubmitAck {
  id: string;
  gameId: string;
  status: 'saved-local';
  sent: false;
  /** The telemetry excerpt only. */
  diagnostics: 'included' | 'skipped' | 'unavailable';
  /** The state the report itself carries, or null without the field. */
  reportDiagnostics: FramebriarDiagnosticsState | null;
}

export interface FramebriarFeedback {
  readonly sessionId: string;
  eligible(): boolean;
  open(): Promise<FramebriarSnapshot>;
  prepare(input: {
    notes?: string;
    context?: { scene?: string; breadcrumbs?: Array<{ kind: 'error' | 'performance' | 'event'; atMs: number; code: string; value?: number }> };
    png?: Buffer | null;
    capturedAt?: string;
    traceId?: string;
    spanId?: string;
    incident?: FramebriarIncident | null;
    diagnostics?: FramebriarReportDiagnostics;
    /** Required with any of the fields above, or prepare fails with `invalid-input`. */
    enrollmentRef?: string | null;
  }): Promise<FramebriarPrepared>;
  /**
   * `includeDiagnostics: false` replaces a carried diagnostics field with `left_out`. Rejects with
   * `enrollment-changed`, saving nothing, if the enrollment isn't the one it was prepared under.
   */
  submit(prepared: FramebriarPrepared, opts?: { includeDiagnostics?: boolean }): Promise<FramebriarSubmitAck>;
}

export interface FramebriarTelemetry {
  readonly sessionId: string;
  readonly enabled: boolean;
  log(severity: string, body: string, attrs?: Record<string, string | number | boolean>, options?: { time?: number; parent?: null }): void;
  feedbackSubmitted(input: { reportId: string; traceId?: string; spanId?: string; includeDiagnostics?: boolean }): Promise<{ marked: boolean; excerpt: number; sent?: boolean }>;
  stats(): { sent: number; dropped: number; buffered: number; forbidden: boolean };
  flush(): Promise<boolean>;
  shutdown(): Promise<void>;
  dispose(): void;
}

export declare function createTelemetry(options: {
  access: FramebriarAccess;
  buildSha?: string | null;
  sessionId?: string;
  mode?: 'continuous' | 'excerpt-only';
  fetchImpl?: typeof fetch;
  now?: () => number;
}): FramebriarTelemetry;

export interface FramebriarStorageAvailability {
  available: boolean;
  reason?: string;
  backend?: string | null;
}

export interface FramebriarStore {
  /** @deprecated Sync safeStorage API only: reports `safe-storage-missing` on Electron 46+. Use probeAsync. */
  probe(): FramebriarStorageAvailability;
  /** `api` is the safeStorage API the store reads and writes with. */
  probeAsync(): Promise<FramebriarStorageAvailability & { api?: 'async' | 'sync' }>;
}

export interface Framebriar {
  readonly store: FramebriarStore;
  readonly access: FramebriarAccess;
  readonly outbox: FramebriarOutbox;
  readonly telemetry: FramebriarTelemetry | undefined;
  readonly feedback: FramebriarFeedback;
  start(): Promise<void>;
  shutdown(): Promise<void>;
}

export interface CreateFramebriarOptions {
  safeStorage: SafeStorageLike;
  dataDir: string;
  appId: string;
  appVersion?: string;
  buildSha?: string | null;
  endpoint?: string;
  telemetry?: 'continuous' | 'excerpt-only' | 'off';
  capture?: () => Promise<Buffer | Uint8Array | null>;
  /** Synchronous, copied/frozen at explicit feedback open; never an upload-time provider. */
  incidentProvider?: () => FramebriarIncident | null | undefined;
  fetchImpl?: typeof fetch;
  isOnline?: () => boolean;
  captureErrors?: boolean;
  now?: () => number;
  onAccessChange?: (view: FramebriarAccessView) => void;
  onOutboxChange?: (view: FramebriarOutboxView) => void;
  onReceipt?: (receipt: FramebriarReceipt) => void;
}

export declare function createFramebriar(options: CreateFramebriarOptions): Framebriar;

export declare function otlpEndpoint(access: Pick<FramebriarAccess, 'endpoint'>, signal: 'traces' | 'logs' | 'metrics'): string;
export declare function otlpExporterOptions(
  access: Pick<FramebriarAccess, 'endpoint' | 'getToken'>,
  signal: 'traces' | 'logs' | 'metrics',
): { url: string; headers: () => Promise<Record<string, string>> };
