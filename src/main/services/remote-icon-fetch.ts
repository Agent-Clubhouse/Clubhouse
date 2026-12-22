/**
 * Icons a satellite's snapshot left out to stay in its size budget (#3649). The snapshot still
 * names each agent or project's `icon`, so the ones with no image in it are fetched through the
 * satellite's icon routes: lazily, a few at a time, each once. A failure is not retried until a
 * later snapshot comes after the retry delay, and only a few times, so it can't turn into a storm.
 *
 * A satellite that takes `iconRefs=1` sends no images at all, only each one's version in
 * `iconRefs`. An image is then fetched once per version, and the one it replaces stays up until
 * the new one is here. The icon can change while it's fetched, so an image is kept only if it's
 * the version the newest snapshot names, by the answer's own `ETag`. An older satellite ignores
 * the parameter and sends images as before.
 */

/** The parts of a satellite's snapshot this reads and fills. */
export interface IconSnapshot {
  projects: unknown[];
  agents: Record<string, unknown[]>;
  agentIcons?: Record<string, string>;
  projectIcons?: Record<string, string>;
  /** Every image there is, by version. Complete when present, so no entry means no image. Absent means unknown. */
  iconRefs?: RemoteIconRefs;
  dispatcher?: unknown;
}

export interface RemoteIconRefs {
  agents?: Record<string, { version?: unknown } | undefined>;
  projects?: Record<string, { version?: unknown } | undefined>;
}

interface Named { id: string; icon?: string; emoji?: string }

export type IconKind = 'agent' | 'project';

export type IconFetchResult =
  /** `version` is the one the satellite says this image is, which may not be the one asked for. */
  | { status: 'ok'; dataUrl: string; version?: string }
  | { status: 'missing' }
  | { status: 'failed' };

export interface RemoteIconState {
  /** What was fetched, by kind and id, with the icon name and version it was for. A new name is a new icon. */
  have: Map<string, { icon: string; version?: string; dataUrl: string }>;
  /** Fetches that came back without an image, by key, with the icon name and version they were for. */
  tried: Map<string, { icon: string; version?: string; failures: number; lastAtMs: number; missing: boolean }>;
  running: boolean;
  /** A snapshot came while fetching, so look again once done. */
  again: boolean;
}

export const ICON_FETCH_CONCURRENCY = 4;
export const ICON_FETCH_MAX_FAILURES = 3;
export const ICON_FETCH_RETRY_MS = 30_000;

export function newRemoteIconState(): RemoteIconState {
  return { have: new Map(), tried: new Map(), running: false, again: false };
}

/**
 * What a satellite's next connection starts with: the images known by version, so a reconnect
 * shows them at once and fetches only what changed. One known by name alone may have changed
 * since. A new object, so a fetch still running for the old connection can't write into it.
 */
export function carryRemoteIcons(state: RemoteIconState | undefined): RemoteIconState | undefined {
  const kept = [...(state?.have ?? [])].filter(([, icon]) => icon.version !== undefined);
  return kept.length > 0 ? { ...newRemoteIconState(), have: new Map(kept) } : undefined;
}

const keyOf = (kind: IconKind, id: string) => `${kind}:${id}`;

/** The version an icon answer's `ETag` names. */
export function iconVersionOf(etag: unknown): string | undefined {
  return typeof etag === 'string' ? /^(?:W\/)?"([^"]+)"$/.exec(etag.trim())?.[1] : undefined;
}

/** `version` is set when the satellite told it, and then its snapshot carries no images itself. */
interface Want { kind: IconKind; id: string; icon: string; version?: string }

/** Everything the snapshot says has an image file, whether or not the snapshot carries it. */
function namedIcons(snapshot: IconSnapshot): Want[] {
  const wants: Want[] = [];
  for (const project of (snapshot.projects ?? []) as Named[]) {
    if (project.icon) wants.push({ kind: 'project', id: project.id, icon: project.icon });
  }
  for (const agents of Object.values(snapshot.agents ?? {})) {
    for (const agent of agents as Named[]) {
      // An emoji avatar draws instead of the image, so there's nothing to fetch for it.
      if (agent.icon && !agent.emoji) wants.push({ kind: 'agent', id: agent.id, icon: agent.icon });
    }
  }
  const dispatcher = (snapshot.dispatcher as { agent?: Partial<Named> } | undefined)?.agent;
  if (dispatcher?.id && dispatcher.icon && !dispatcher.emoji) wants.push({ kind: 'agent', id: dispatcher.id, icon: dispatcher.icon });
  const refs = snapshot.iconRefs;
  if (!refs || typeof refs !== 'object') return wants;
  return wants.flatMap((want) => {
    const ref = (want.kind === 'agent' ? refs.agents : refs.projects)?.[want.id];
    // Named, but the file is gone or isn't an image: asking for it would only get a 404.
    if (!ref) return [];
    return [typeof ref.version === 'string' ? { ...want, version: ref.version } : want];
  });
}

/** Put fetched icons into a snapshot that doesn't carry them. Returns whether anything was added. */
export function applyFetchedIcons(state: RemoteIconState, snapshot: IconSnapshot): boolean {
  let added = false;
  for (const want of namedIcons(snapshot)) {
    const hit = state.have.get(keyOf(want.kind, want.id));
    if (!hit || hit.icon !== want.icon) continue;
    const field = want.kind === 'agent' ? 'agentIcons' : 'projectIcons';
    const map = (snapshot[field] ??= {});
    // With versions, what's in the map is an earlier fetch put there by this, so a newer one replaces it.
    if (want.version === undefined ? !map[want.id] : map[want.id] !== hit.dataUrl) { map[want.id] = hit.dataUrl; added = true; }
  }
  return added;
}

function dueNow(state: RemoteIconState, want: Want, nowMs: number): boolean {
  const key = keyOf(want.kind, want.id);
  const have = state.have.get(key);
  if (have && have.icon === want.icon && (want.version === undefined || have.version === want.version)) return false;
  const tried = state.tried.get(key);
  if (!tried || tried.icon !== want.icon || tried.version !== want.version) return true;
  if (tried.missing || tried.failures >= ICON_FETCH_MAX_FAILURES) return false;
  return nowMs - tried.lastAtMs >= ICON_FETCH_RETRY_MS;
}

/**
 * Fetch the icons `snapshot` names but doesn't carry. `current` says whether the connection
 * and snapshot are still the ones this began for; `onFetched` runs after a batch added images.
 */
export async function fetchLeftOutIcons(
  state: RemoteIconState,
  getSnapshot: () => IconSnapshot | null,
  fetchIcon: (kind: IconKind, id: string, version?: string) => Promise<IconFetchResult>,
  onFetched: () => void,
  now: () => number = Date.now,
): Promise<void> {
  if (state.running) { state.again = true; return; }
  state.running = true;
  try {
    do {
      state.again = false;
      const snapshot = getSnapshot();
      if (!snapshot) return;
      // Forget what's no longer named, so the cache stays as small as the snapshot.
      const named = namedIcons(snapshot);
      const live = new Set(named.map((w) => keyOf(w.kind, w.id)));
      for (const map of [state.have, state.tried]) {
        for (const key of [...map.keys()]) if (!live.has(key)) map.delete(key);
      }
      const missing = named.filter((want) => {
        const carried = (want.kind === 'agent' ? snapshot.agentIcons : snapshot.projectIcons)?.[want.id];
        return (want.version !== undefined || !carried) && dueNow(state, want, now());
      });
      let added = false;
      let next = 0;
      const worker = async () => {
        while (next < missing.length) {
          if (!getSnapshot()) return;
          const want = missing[next++];
          const key = keyOf(want.kind, want.id);
          let result: IconFetchResult;
          try {
            result = await fetchIcon(want.kind, want.id, want.version);
          } catch {
            // telemetry-exempt: a failed icon is counted and retried within the limits above, and shows initials meanwhile
            result = { status: 'failed' };
          }
          const latest = getSnapshot();
          if (!latest) return;
          // A newer snapshot may have come while this was fetched. One that left versions out says nothing about them.
          const current = namedIcons(latest).find((named) => named.kind === want.kind && named.id === want.id);
          const version = current?.version ?? want.version;
          const superseded = current?.icon !== want.icon || version !== want.version;
          if (result.status === 'ok' && current?.icon === want.icon && (version === undefined || result.version === version)) {
            state.have.set(key, { icon: want.icon, version, dataUrl: result.dataUrl });
            state.tried.delete(key);
            added = true;
          } else if (superseded) {
            // Not this icon's any more: what the newer snapshot names is looked at next.
            state.again = true;
          } else {
            // An image of another version counts as a failure: its snapshot is on the way, or a later one asks again.
            const prev = state.tried.get(key);
            const failures = prev && prev.icon === want.icon && prev.version === want.version ? prev.failures + 1 : 1;
            state.tried.set(key, { icon: want.icon, version: want.version, failures, lastAtMs: now(), missing: result.status === 'missing' });
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(ICON_FETCH_CONCURRENCY, missing.length) }, worker));
      if (added) onFetched();
      // Only a look at newer snapshots for new work; failures wait for a snapshot after their delay.
    } while (state.again);
  } finally {
    state.running = false;
  }
}
