/**
 * Controller side of a remote headless run's transcript (#4668): the same four
 * reads the run views make locally, answered by the host's run records over
 * the pinned connection. A host without the route (404) or a run it has no
 * record of answers null, as the local readers do. Other refusals throw
 * without echoing the host's body.
 */
import {
  RUN_TRANSCRIPT_LIMITS, RUN_TRANSCRIPT_PATH, isRunTranscriptAgentId, isRunTranscriptChunk, isRunTranscriptInfo, isRunTranscriptPage,
  type RunTranscriptChunk, type RunTranscriptInfo, type RunTranscriptOp, type RunTranscriptPage,
} from '../../shared/remote-run-transcript';

export interface RunTranscriptRequest { method: 'GET'; path: string; timeoutMs: number; maxResponseBytes: number }
export type RunTranscriptTransport = (machine: string, input: RunTranscriptRequest) => Promise<{ status: number; body: Buffer }>;

/** Some slack over the host's cap for the envelope. */
const MAX_RESPONSE = RUN_TRANSCRIPT_LIMITS.maxResponseBytes + 1024;

function target(machine: string, agentId: string): void {
  if (!machine || machine.length > 256 || /[\0\r\n]/.test(machine) || !isRunTranscriptAgentId(agentId)) throw new Error('Invalid remote run');
}

async function read(request: RunTranscriptTransport, machine: string, agentId: string, op: RunTranscriptOp, params: Record<string, number> = {}): Promise<unknown> {
  target(machine, agentId);
  const query = new URLSearchParams({ op, ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])) });
  const response = await request(machine, { method: 'GET', path: `${RUN_TRANSCRIPT_PATH(agentId)}?${query}`, timeoutMs: 30_000, maxResponseBytes: MAX_RESPONSE });
  if (response.status === 404) return null;
  if (response.status === 413) throw new Error('This run’s transcript is too large to read from another computer');
  if (response.status !== 200 || response.body.byteLength > MAX_RESPONSE) throw new Error(`The other computer refused the transcript read (HTTP ${response.status})`);
  let parsed: { version?: unknown; op?: unknown; result?: unknown };
  try { parsed = JSON.parse(response.body.toString('utf8')); }
  catch { throw new Error('Invalid transcript from the other computer'); } // telemetry-exempt: never echo response bytes
  if (!parsed || parsed.version !== 1 || parsed.op !== op) throw new Error('Invalid transcript from the other computer');
  return parsed.result;
}

function checked<T>(value: unknown, valid: (v: unknown) => v is T): T | null {
  if (value === null) return null;
  if (!valid(value)) throw new Error('Invalid transcript from the other computer');
  return value;
}

export async function readRemoteRunTranscript(request: RunTranscriptTransport, machine: string, agentId: string): Promise<string | null> {
  return checked(await read(request, machine, agentId, 'full'), (v): v is string => typeof v === 'string');
}
export async function readRemoteRunTranscriptInfo(request: RunTranscriptTransport, machine: string, agentId: string): Promise<RunTranscriptInfo | null> {
  return checked(await read(request, machine, agentId, 'info'), isRunTranscriptInfo);
}
export async function readRemoteRunTranscriptPage(request: RunTranscriptTransport, machine: string, agentId: string, offset: number, limit: number): Promise<RunTranscriptPage | null> {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid transcript page');
  return checked(await read(request, machine, agentId, 'page', { offset, limit: Math.min(limit, RUN_TRANSCRIPT_LIMITS.maxPageEvents) }), isRunTranscriptPage);
}
export async function readRemoteRunTranscriptFrom(request: RunTranscriptTransport, machine: string, agentId: string, cursor: number): Promise<RunTranscriptChunk | null> {
  if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error('Invalid transcript cursor');
  return checked(await read(request, machine, agentId, 'from', { cursor }), isRunTranscriptChunk);
}
