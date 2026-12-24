/**
 * Terminals on paired computers, mirrored here in headless terminals. Leaving a
 * remote agent's view and coming back restores it at once, without asking the
 * other computer, and still shows it when that computer can't be reached.
 */
import * as headlessTerminal from './pty-headless-terminal';
import { logFailure } from './log-failure';
import { appLog } from './log-service';
import { unseenPtySuffix } from '../../shared/pty-seq';
import type { WindowsPtyInfo } from '../../shared/windows-pty';

/** A remote agent's buffer as the renderer replays it (#2324). */
export interface RemoteBufferSnapshot {
  data: string;
  /**
   * Controller-side output seq `data` includes. Every forwarded `pty:data`
   * carries the same counter as `seq`, so the renderer can drop live chunks
   * already in the snapshot, as it does for local PTYs.
   */
  seq: number;
}

/** A terminal's buffer as its own computer sends it. */
export interface SatelliteBuffer {
  data: string;
  /** Satellite output seq the buffer includes; absent from older satellites. */
  seq?: number;
  cols?: number;
  rows?: number;
  /** The satellite can't send this terminal's state. */
  unavailable?: boolean;
}

/** What the mirrors need from the connection to a satellite. */
export interface RemoteTerminalSource {
  canReach(satelliteId: string): boolean;
  fetchBuffer(satelliteId: string, agentId: string): Promise<SatelliteBuffer | null>;
  windowsPty(satelliteId: string): WindowsPtyInfo | undefined;
}

type Chunk = { data: string; outputSeq?: number };

interface RemoteStreamState {
  /** Running count of UTF-16 code units received for this agent. */
  seq: number;
  /** Chunks received while a seed fetch is in flight, else null. */
  seeding: Chunk[] | null;
  /**
   * Highest satellite output seq in the cache, once seeded from a satellite
   * that sends seqs. WebSocket and HTTPS are separate connections, so a chunk
   * the /buffer response already holds can still arrive after it; this lets
   * that chunk be dropped (#2324). Cleared on disconnect, since a restarted
   * satellite counts from zero again.
   */
  satelliteSeq?: number;
  /** Live tail received while the host captures a shell reattach screen. */
  reattaching?: { chunks: Chunk[]; timer: ReturnType<typeof setTimeout> };
}

const REATTACH_WAIT_MS = 20_000;

/** Shown in place of a terminal's history when its satellite can't send it. */
const TERMINAL_UNAVAILABLE_NOTICE = '[Clubhouse: this terminal\'s earlier output is too large to load here. New output appears below, and its screen may be out of step until it next redraws.]\r\n';

/** One mirror: an agent or shell on one satellite. */
const keyOf = (satelliteId: string, agentId: string): string => `${satelliteId}:${agentId}`;
const belongsTo = (key: string, satelliteId: string): boolean => key.startsWith(`${satelliteId}:`);
/** Its headless terminal. The prefix keeps it apart from local agents. */
const bufferKeyOf = (key: string): string => `remote:${key}`;

export class RemoteTerminals {
  /** Which mirrors have been seeded from their satellite. */
  private readonly seeded = new Set<string>();
  /**
   * Keyed like `seeded`, one per mirror. Kept across disconnects so the seq
   * never goes backwards for a renderer holding an older snapshot; dropped,
   * with the mirror, once the session ends or the computer is gone.
   */
  private readonly streams = new Map<string, RemoteStreamState>();
  private readonly seedsInFlight = new Map<string, { connection: number; promise: Promise<void> }>();
  /** Bumped on every disconnect, so a seed that straddles one is discarded. */
  private readonly connections = new Map<string, number>();
  /**
   * Highest seq of an ended session's dropped mirror. New streams start here, so
   * an id that comes back (a shell restarted under it, a woken agent) never
   * counts backwards either.
   */
  private endedSeqHighWater = 0;

  constructor(private readonly source: RemoteTerminalSource) {}

  /** Which connection to this satellite this is: it changes each time one ends. */
  connection(satelliteId: string): number { return this.connections.get(satelliteId) ?? 0; }

  /**
   * Mirrors output that arrived for a remote agent. `outputSeq` is the
   * satellite's seq for the chunk, when it sends one. Returns the part of the
   * chunk not already mirrored (empty if all of it was) and the controller-side
   * seq at its end.
   */
  readonly feed = (satelliteId: string, agentId: string, data: string, outputSeq?: number): { data: string; seq: number } => {
    const key = keyOf(satelliteId, agentId);
    const state = this.stream(key);
    if (state.satelliteSeq !== undefined && outputSeq !== undefined) {
      data = unseenPtySuffix(data, outputSeq, state.satelliteSeq);
      state.satelliteSeq = Math.max(state.satelliteSeq, outputSeq);
      if (!data) return { data, seq: state.seq };
    }
    state.seq += data.length;
    state.seeding?.push({ data, outputSeq });
    state.reattaching?.chunks.push({ data, outputSeq });
    // A new mirror (first output, or the old one was disposed) has no history.
    if (headlessTerminal.ensure(bufferKeyOf(key), { windowsPty: this.source.windowsPty(satelliteId) })) this.seeded.delete(key);
    headlessTerminal.feedData(bufferKeyOf(key), data, state.seq);
    return { data, seq: state.seq };
  };

  /** Follows the renderer when it resizes a remote agent's terminal. */
  readonly resize = (satelliteId: string, agentId: string, cols: number, rows: number): void => {
    headlessTerminal.resize(bufferKeyOf(keyOf(satelliteId, agentId)), cols, rows);
  };

  /** The host was asked for a shell's screen: keep what arrives until it answers. */
  startReattach(satelliteId: string, sessionId: string): void {
    const state = this.stream(keyOf(satelliteId, sessionId));
    this.endReattach(state);
    const timer = setTimeout(() => { if (state.reattaching?.timer === timer) delete state.reattaching; }, REATTACH_WAIT_MS);
    timer.unref();
    state.reattaching = { chunks: [], timer };
  }

  cancelReattach(satelliteId: string, sessionId: string): void {
    const state = this.streams.get(keyOf(satelliteId, sessionId));
    if (state) this.endReattach(state);
  }

  /** The host's answer: its screen replaces the mirror, plus what arrived meanwhile. */
  finishReattach(satelliteId: string, sessionId: string, screen: Pick<SatelliteBuffer, 'data' | 'seq' | 'cols' | 'rows'>): void {
    const key = keyOf(satelliteId, sessionId);
    const state = this.stream(key);
    const during = state.reattaching?.chunks ?? [];
    this.endReattach(state);
    let replay = screen.data;
    if (screen.seq !== undefined) replay += unseenOutput(state, during, screen.seq);
    else state.satelliteSeq = undefined;
    state.seq += screen.data.length;
    state.seeding = null;
    this.replace(satelliteId, key, replay, state.seq, screen);
    this.seeded.add(key);
  }

  /**
   * A connection to this satellite ended: its mirrors stay, so views restore
   * while it's away, and each is seeded again once it's back.
   */
  disconnected(satelliteId: string): void {
    for (const key of this.seeded) if (belongsTo(key, satelliteId)) this.seeded.delete(key);
    for (const [key, state] of this.streams) {
      if (!belongsTo(key, satelliteId)) continue;
      state.satelliteSeq = undefined;
      this.endReattach(state);
    }
    this.connections.set(satelliteId, this.connection(satelliteId) + 1);
  }

  /** Drops the satellite's screens but keeps counting their output, so a later one never counts backwards. */
  dropScreens(satelliteId: string): void {
    for (const key of this.streams.keys()) if (belongsTo(key, satelliteId)) headlessTerminal.dispose(bufferKeyOf(key));
  }

  /** A session is over: its mirror is of no more use (#4349). */
  end(satelliteId: string, agentId: string): void {
    const key = keyOf(satelliteId, agentId);
    const state = this.streams.get(key);
    if (!state) return;
    this.endedSeqHighWater = Math.max(this.endedSeqHighWater, state.seq);
    this.dispose(key);
  }

  /** The satellite is forgotten. */
  forget(satelliteId: string): void {
    for (const key of [...this.streams.keys()]) if (belongsTo(key, satelliteId)) this.dispose(key);
    this.connections.delete(satelliteId);
  }

  forgetAll(): void {
    for (const key of [...this.streams.keys()]) this.dispose(key);
    this.seeded.clear();
    this.connections.clear();
  }

  /** The mirror of a remote agent, seeded from its satellite first if needed. Concurrent callers share one seed fetch. */
  async snapshot(satelliteId: string, agentId: string, retryStaleSeed = true): Promise<RemoteBufferSnapshot> {
    const key = keyOf(satelliteId, agentId);
    // A seeded key whose cache has gone is seeded again.
    if (!this.seeded.has(key) || !headlessTerminal.getSize(bufferKeyOf(key))) {
      let seed = this.seedsInFlight.get(key);
      if (!seed) {
        const started = { connection: this.connection(satelliteId), promise: Promise.resolve() };
        this.seedsInFlight.set(key, started);
        // Only its own entry: disposing the mirror may have let a newer seed start.
        started.promise = this.seed(satelliteId, agentId).finally(() => {
          if (this.seedsInFlight.get(key) === started) this.seedsInFlight.delete(key);
        });
        seed = started;
      }
      await seed.promise;
      // A reconnecting view can join a seed from the old connection. That seed
      // is discarded, so fetch once more, but don't loop if the peer keeps flapping.
      if (seed.connection !== this.connection(satelliteId) && this.source.canReach(satelliteId)) {
        appLog('core:annex-client', retryStaleSeed ? 'info' : 'warn', 'Agent buffer seed crossed a reconnect', {
          meta: { satelliteId, agentId, retrying: retryStaleSeed },
        });
        if (retryStaleSeed) return this.snapshot(satelliteId, agentId, false);
      }
    }
    const snap = await headlessTerminal.snapshot(bufferKeyOf(key));
    return { data: snap?.data ?? '', seq: snap?.seq ?? this.streams.get(key)?.seq ?? this.endedSeqHighWater };
  }

  /**
   * Replace the mirror with the satellite's buffer plus the live chunks that
   * arrived during the fetch and are not in it.
   *
   * Replacing rather than appending matters: chunks cached before or during
   * the fetch are already in the satellite's buffer, so feeding the buffer on
   * top would hold them twice (#2324).
   */
  private async seed(satelliteId: string, agentId: string): Promise<void> {
    // Can't reach satellite: serve whatever local cache we have, and seed on
    // a later request once connected.
    if (!this.source.canReach(satelliteId)) return;
    const key = keyOf(satelliteId, agentId);
    const state = this.stream(key);
    const connection = this.connection(satelliteId);
    state.seeding = [];
    let fetched: SatelliteBuffer | null = null;
    try {
      fetched = await this.source.fetchBuffer(satelliteId, agentId);
    } catch (err) {
      // telemetry-exempt: logged; the cache keeps serving the live stream
      logFailure('core:annex-client', 'Agent buffer seed failed', err, { satelliteId, agentId });
    }
    const during = state.seeding ?? [];
    state.seeding = null;
    // Disconnected during the fetch: output may be missing from both the
    // buffer and the cache, so seed again on a later request. A mirror
    // disposed meanwhile must not come back.
    if (this.streams.get(key) !== state || this.connection(satelliteId) !== connection || this.seeded.has(key)) return;
    this.seeded.add(key);
    if (fetched?.unavailable) {
      // Live output still arrives, so the terminal works, but it can't look like the whole story.
      this.replace(satelliteId, key, `${TERMINAL_UNAVAILABLE_NOTICE}${during.map((chunk) => chunk.data).join('')}`, state.seq);
      return;
    }
    if (!fetched?.data) {
      // Nothing to seed. An empty cache marks the agent seeded, so the next
      // request does not fetch again.
      headlessTerminal.ensure(bufferKeyOf(key), { windowsPty: this.source.windowsPty(satelliteId) });
      return;
    }
    // An older satellite's buffer has no seq. Chunks that arrived during the
    // fetch are then most likely in it already; they are dropped, since a
    // duplicated TUI frame stays on screen while a gap is redrawn over.
    const replay = fetched.seq === undefined ? fetched.data : fetched.data + unseenOutput(state, during, fetched.seq);
    this.replace(satelliteId, key, replay, state.seq, fetched);
  }

  private stream(key: string): RemoteStreamState {
    let state = this.streams.get(key);
    if (!state) {
      state = { seq: this.endedSeqHighWater, seeding: null };
      this.streams.set(key, state);
    }
    return state;
  }

  private replace(satelliteId: string, key: string, data: string, seq: number, size?: { cols?: number; rows?: number }): void {
    headlessTerminal.reset(bufferKeyOf(key), {
      ...(size?.cols && size.rows && { cols: size.cols, rows: size.rows }),
      windowsPty: this.source.windowsPty(satelliteId),
    });
    headlessTerminal.feedData(bufferKeyOf(key), data, seq);
  }

  private endReattach(state: RemoteStreamState): void {
    if (state.reattaching) clearTimeout(state.reattaching.timer);
    delete state.reattaching;
  }

  /** Drop one mirror and everything tracked for it. A seed still fetching finds its stream gone. */
  private dispose(key: string): void {
    const state = this.streams.get(key);
    if (state) this.endReattach(state);
    this.streams.delete(key);
    this.seeded.delete(key);
    this.seedsInFlight.delete(key);
    headlessTerminal.dispose(bufferKeyOf(key));
  }
}

/** What the chunks that arrived during a fetch add to a buffer that ends at `seq`. Notes how far the stream has come. */
function unseenOutput(state: RemoteStreamState, during: Chunk[], seq: number): string {
  let unseen = '';
  state.satelliteSeq = seq;
  for (const chunk of during) {
    unseen += unseenPtySuffix(chunk.data, chunk.outputSeq, seq);
    if (chunk.outputSeq !== undefined) state.satelliteSeq = Math.max(state.satelliteSeq, chunk.outputSeq);
  }
  return unseen;
}
