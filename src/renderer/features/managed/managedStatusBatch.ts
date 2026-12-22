/**
 * One status read for many rows (#5445). Reads asked for in the same turn, and
 * every read a managed change causes, go to main as one call per computer
 * (#5545). Nothing is kept between calls: each answer is read after it was
 * asked for.
 */
import type { ManagedAgentStatus, ManagedResult } from '../../../shared/managed-agents-types';

type Answer = ManagedResult<ManagedAgentStatus>;
interface Ask {
  projectPath: string;
  agentId: string;
  waiters: Array<{ resolve: (answer: Answer) => void; reject: (error: unknown) => void }>;
}

const bridge = () => window.clubhouse.managed;
const one = async (projectPath: string, agentId: string): Promise<Answer> => bridge().status(projectPath, agentId);

let asks = new Map<string, Ask>();

function settle(ask: Ask, answer: Promise<Answer>): void {
  answer.then(
    (value) => ask.waiters.forEach((w) => w.resolve(value)),
    (error) => ask.waiters.forEach((w) => w.reject(error)),
  );
}

/** The computer an agent runs on. A malformed remote id shares a call with nothing. */
function computerOf(agentId: string): string {
  if (!agentId.startsWith('remote||')) return 'local';
  const match = /^remote\|\|([^|]+)\|\|[^|]+$/.exec(agentId);
  return match ? `host:${match[1]}` : `malformed:${agentId}`;
}

/** One call per computer, so a slow or offline one holds up only its own rows. */
function flush(): void {
  const computers = new Map<string, Ask[]>();
  for (const ask of asks.values()) {
    const computer = computerOf(ask.agentId);
    const batch = computers.get(computer);
    if (batch) batch.push(ask);
    else computers.set(computer, [ask]);
  }
  asks = new Map();
  computers.forEach(readTogether);
}

function readTogether(batch: Ask[]): void {
  const each = () => batch.forEach((ask) => settle(ask, one(ask.projectPath, ask.agentId)));
  if (batch.length === 1) { each(); return; }
  const together = async () => bridge().statusBatch(batch.map(({ projectPath, agentId }) => ({ projectPath, agentId })));
  together().then((result) => {
    if (result.ok !== true) { each(); return; }
    batch.forEach((ask, i) => settle(ask, Promise.resolve(result.value[i])));
  }, each); // telemetry-exempt: each agent is then read alone, and reports its own failure
}

export function readManagedStatus(projectPath: string, agentId: string): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const key = JSON.stringify([projectPath, agentId]);
    if (asks.size === 0) queueMicrotask(flush);
    const ask = asks.get(key) ?? { projectPath, agentId, waiters: [] };
    ask.waiters.push({ resolve, reject });
    asks.set(key, ask);
  });
}

const readers = new Set<() => void>();
let unsubscribe: (() => void) | null = null;

/** `onChanged` for status readers: one subscription between them, and their reads leave together. */
export function onManagedStatusChanged(read: () => void): () => void {
  const reader = () => read();
  readers.add(reader);
  unsubscribe ??= bridge().onChanged(() => {
    [...readers].forEach((r) => r());
    flush();
  });
  return () => {
    readers.delete(reader);
    if (readers.size > 0) return;
    unsubscribe?.();
    unsubscribe = null;
  };
}
