/**
 * Who may be heard in a group call (#5189). Pure: no timers, sessions or I/O.
 *
 * - Every live participant hears the person (the microphone goes to all of
 *   them, muted ones included); only the floor holder is heard.
 * - The floor: at most one participant is audible at a time.
 * - Next (`addressed`): who the floor goes to when the person has spoken. The
 *   caller sets it from what was said (a name, then the topic, then the last
 *   speaker, then call order), or the person picks it. An indicator for the
 *   renderer; it no longer routes the microphone.
 * - An exchange starts each time the person speaks; it takes the floor and
 *   stops whoever is heard. Within one exchange the floor passes between
 *   participants at most GROUP_FLOOR_EXCHANGE_TURNS times in all, and no new
 *   participant takes it after GROUP_FLOOR_EXCHANGE_MS: a further exchange
 *   needs the person to speak again. Replies that can't go wait in line.
 * - Waiting: participants with a reply held until the floor is free, first
 *   come first served. The person can interrupt or pick who goes next.
 * - Muted: never given the floor (it still hears the person).
 *
 * Every operation returns what the caller must do to the sessions: whom to
 * stop (cancel speech) and whom to let speak (flush its held replies).
 */

/** Most participant turns in one exchange (the first answer, plus one more). */
export const GROUP_FLOOR_EXCHANGE_TURNS = 2;
/** No new participant takes the floor this long after an exchange's first turn. */
export const GROUP_FLOOR_EXCHANGE_MS = 20_000;

export interface FloorEffects {
  /** Stop this participant's voice now. */
  cancel?: string;
  /** This participant now holds the floor: let its held replies go. */
  grant?: string;
}

export class GroupFloor {
  private audibleId: string | null = null;
  private addressedId: string | null = null;
  /** The person picked who goes next: what they said doesn't override it until that participant has had its turn. */
  private picked = false;
  private readonly waiting: string[] = [];
  private readonly muted = new Set<string>();
  private readonly members: string[] = [];
  /** This exchange: how many times the floor has passed, to whom last, and when it first did. */
  private turns = 0;
  private lastSpeaker: string | null = null;
  private firstTurnAt: number | null = null;

  constructor(private readonly now: () => number = Date.now) {}

  get audible(): string | null { return this.audibleId; }
  get addressed(): string | null { return this.addressedId; }
  get lastSpoke(): string | null { return this.lastSpeaker; }
  get isPicked(): boolean { return this.picked; }
  isMuted(id: string): boolean { return this.muted.has(id); }
  isWaiting(id: string): boolean { return this.waiting.includes(id); }
  /** Live participants in call order. */
  get order(): readonly string[] { return this.members; }

  /** A participant joined (or rejoined). The first one joined is next. */
  join(id: string): void {
    if (!this.members.includes(id)) this.members.push(id);
    if (this.addressedId === null && !this.muted.has(id)) this.addressedId = id;
  }

  /** A participant left or paused: it loses the floor and its place in line. */
  leave(id: string): FloorEffects {
    const idx = this.members.indexOf(id);
    if (idx >= 0) this.members.splice(idx, 1);
    this.dropWaiting(id);
    if (this.lastSpeaker === id) this.lastSpeaker = null;
    if (this.addressedId === id) { this.addressedId = this.firstUnmuted(); this.picked = false; }
    if (this.audibleId !== id) return {};
    this.audibleId = null;
    return this.next();
  }

  /**
   * A participant has a reply. It speaks now if the floor is free (or already
   * its own) and the exchange has room; otherwise it waits in line, unless
   * `wait` is false.
   */
  request(id: string, wait = true): 'go' | 'hold' {
    if (!this.members.includes(id) || this.muted.has(id)) return 'hold';
    if (this.audibleId === id) return 'go';
    if (this.audibleId === null && (this.waiting.length === 0 || this.waiting[0] === id) && this.room(id)) {
      this.dropWaiting(id);
      this.take(id);
      return 'go';
    }
    if (wait && !this.waiting.includes(id)) this.waiting.push(id);
    return 'hold';
  }

  /** The participant's voice finished (its playback drained). The next in line gets the floor, if the exchange has room. */
  drained(id: string): FloorEffects {
    if (this.audibleId !== id) return {};
    this.audibleId = null;
    return this.next();
  }

  /**
   * The person started speaking: they take the floor. Whoever is heard stops,
   * and a new exchange starts. Replies already in line stay there.
   */
  personSpoke(): FloorEffects {
    const audible = this.audibleId;
    this.audibleId = null;
    this.turns = 0;
    this.firstTurnAt = null;
    return audible === null ? {} : { cancel: audible };
  }

  /**
   * Who should answer what the person is saying, from their words (the
   * caller's choice). A pick by the person stands until that participant has
   * had its turn.
   */
  address(id: string | null, named = false): FloorEffects {
    if (this.picked) return {};
    const target = id !== null && this.members.includes(id) && !this.muted.has(id) ? id : this.fallback();
    this.addressedId = target;
    // The person's words often arrive after a reply has begun. A name heard then
    // hands the floor over: the one who took it first in this exchange stops.
    const audible = this.audibleId;
    if (!named || target === null || audible === null || audible === target || this.turns !== 1) return {};
    this.audibleId = null;
    this.turns = 0;
    this.firstTurnAt = null;
    return { cancel: audible };
  }

  /** The person interrupts: whoever speaks stops. Replies already in line stay there. */
  interrupt(): FloorEffects {
    const audible = this.audibleId;
    this.audibleId = null;
    return audible === null ? {} : { cancel: audible };
  }

  /**
   * The person picks who speaks next. That participant is next and whoever
   * else speaks stops. If it has replies in line it gets the floor at once;
   * otherwise the floor is free for its answer. A pick starts a new exchange.
   */
  pick(id: string): FloorEffects {
    if (!this.members.includes(id) || this.muted.has(id)) return {};
    this.addressedId = id;
    this.picked = true;
    this.turns = 0;
    this.firstTurnAt = null;
    const audible = this.audibleId;
    const cancel = audible !== null && audible !== id ? audible : undefined;
    const waited = this.waiting.includes(id);
    this.dropWaiting(id);
    if (audible !== id) {
      this.audibleId = null;
      if (waited) this.take(id);
    }
    return { ...(cancel !== undefined && { cancel }), ...(waited && { grant: id }) };
  }

  setMuted(id: string, muted: boolean): FloorEffects {
    if (!this.members.includes(id)) return {};
    if (!muted) {
      this.muted.delete(id);
      if (this.addressedId === null) this.addressedId = id;
      return {};
    }
    this.muted.add(id);
    this.dropWaiting(id);
    if (this.addressedId === id) { this.addressedId = this.firstUnmuted(); this.picked = false; }
    if (this.audibleId !== id) return {};
    this.audibleId = null;
    return { cancel: id, ...this.next() };
  }

  /**
   * A voice was heard from a participant; returns true if it may keep talking.
   * A free floor goes first to who is next, then (after that turn) to another
   * participant while the exchange has room.
   */
  heard(id: string): boolean {
    if (this.audibleId === id) return true;
    if (this.audibleId !== null || !this.members.includes(id) || this.muted.has(id)) return false;
    if (this.turns === 0 && id !== this.addressedId) return false;
    if (!this.room(id)) return false;
    this.take(id);
    return true;
  }

  /** May the floor go to this participant within the current exchange? */
  private room(id: string): boolean {
    // The same participant going on is not a new turn.
    if (this.turns > 0 && id === this.lastSpeaker) return true;
    if (this.turns >= GROUP_FLOOR_EXCHANGE_TURNS) return false;
    return this.firstTurnAt === null || this.now() - this.firstTurnAt < GROUP_FLOOR_EXCHANGE_MS;
  }

  private take(id: string): void {
    this.audibleId = id;
    if (this.turns === 0 || id !== this.lastSpeaker) {
      this.turns += 1;
      if (this.firstTurnAt === null) this.firstTurnAt = this.now();
    }
    this.lastSpeaker = id;
    if (this.picked && id === this.addressedId) this.picked = false;
  }

  private next(): FloorEffects {
    const id = this.waiting.find((w) => !this.muted.has(w) && this.room(w));
    if (id === undefined) return {};
    this.dropWaiting(id);
    this.take(id);
    return { grant: id };
  }

  private dropWaiting(id: string): void {
    const i = this.waiting.indexOf(id);
    if (i >= 0) this.waiting.splice(i, 1);
  }

  /** Who is next when nothing said names anyone: the last speaker, then call order. */
  private fallback(): string | null {
    const last = this.lastSpeaker;
    if (last !== null && this.members.includes(last) && !this.muted.has(last)) return last;
    return this.firstUnmuted();
  }

  private firstUnmuted(): string | null {
    return this.members.find((m) => !this.muted.has(m)) ?? null;
  }
}
