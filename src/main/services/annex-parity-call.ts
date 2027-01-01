/**
 * One request to another computer for something its own window can read or change, and the checks
 * its answer goes through. A refusal is reported by its status. Nothing that computer said reaches
 * the message unless the caller's `explain` chooses it.
 */
export interface ParityRequest {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  path: string;
  body?: string;
  headers?: Record<string, string>;
  timeoutMs: number;
  maxResponseBytes: number;
}
export type ParityTransport = (machine: string, input: ParityRequest) => Promise<{ status: number; body: Buffer }>;
/** Any bounded request to another computer, which its caller may cancel. */
export type AnnexSend = (machine: string, input: ParityRequest & { signal?: AbortSignal }) => ReturnType<ParityTransport>;
/** The parts of a refusal that may be looked at. */
interface ParityRefusal { status: number; error?: unknown; committed?: unknown; message?: unknown }

export interface ParityCall<T> {
  method: ParityRequest['method'];
  path: string;
  /** JSON to send. */
  body?: string;
  /** Default: 15 seconds. */
  timeoutMs?: number;
  maxResponseBytes: number;
  /** What was refused: "The other computer refused <this>". */
  refused: string;
  /** What the answer is: "Invalid <this> from the other computer". */
  result: string;
  accepts(value: unknown): value is T;
  /** What to say instead, for a refusal the caller knows. */
  explain?(refusal: ParityRefusal): string | undefined;
}

function needMachine(machine: string): void {
  if (!machine || machine.length > 256 || /[\0\r\n]/.test(machine)) throw new Error('Invalid remote host');
}

export async function parityCall<T>(request: ParityTransport, machine: string, call: ParityCall<T>): Promise<T> {
  const { method, path, body, timeoutMs = 15_000, maxResponseBytes, refused, result, accepts, explain } = call;
  needMachine(machine);
  const response = await request(machine, {
    method, path, ...(body !== undefined && { body, headers: { 'content-type': 'application/json' } }), timeoutMs, maxResponseBytes,
  });
  const tooLarge = response.body.byteLength > maxResponseBytes;
  if (response.status !== 200 || tooLarge) {
    const known = tooLarge || !explain ? undefined : explain(readParityRefusal(response));
    throw new Error(known ?? `The other computer refused ${refused} (HTTP ${response.status})`);
  }
  const value = parseParityJson(response.body);
  if (!accepts(value)) throw new Error(`Invalid ${result} from the other computer`);
  return value;
}

export function readParityRefusal({ status, body }: { status: number; body: Buffer }): ParityRefusal {
  const { error, committed, message } = (parseParityJson(body) ?? {}) as Record<string, unknown>;
  return { status, error, committed, message };
}

/** Undefined for what isn't JSON. */
export function parseParityJson(body: Buffer): unknown {
  try { return JSON.parse(body.toString('utf8')); } catch { /* telemetry-exempt: the caller refuses what isn't JSON, without repeating it. */ return undefined; }
}

/** Fills in the transport, for functions that take it first. */
export function withTransport<Transport>(transport: Transport) {
  return <Args extends unknown[], Result>(run: (transport: Transport, ...args: Args) => Result) => (...args: Args): Result => run(transport, ...args);
}
