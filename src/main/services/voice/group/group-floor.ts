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
 * - Only who is next is heard answering the person. Until it has taken the
 *   floor (or the caller says the wait is over), another participant's
 *   progress lines are dropped and its results wait; its own voice is never
 *   heard on its own.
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

/** A participant's reply: heard now, held in line, or dropped. */
export type FloorAnswer = 'go' | 'hold' | 'drop';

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
  /**
   * Who is next was named by the person: it stands across pauses and new
   * sentences until it has answered, the person names someone else or picks.
   */
  private named = false;
  private readonly waiting: string[] = [];
  private readonly muted = new Set<string>();
  private readonly members: string[] = [];
  /** This exchange: how many times the floor has passed, to whom last, and when it first did. */
  private turns = 0;
  private lastSpeaker: string | null = null;
  private firstTurnAt: number | null = null;
  /** The participant whose turn is running counts as this exchange turn (1 = the answer to the person). */
  private turnOfAudible = 0;
  /** The person spoke and who is next has not answered yet: nobody else is heard meanwhile. */
  private awaiting = false;

  constructor(private readonly now: () => number = Date.now) {}

  get audible(): string | null { return this.audibleId; }
  get addressed(): string | null { return this.addressedId; }
  get lastSpoke(): string | null { return this.lastSpeaker; }
  get isPicked(): boolean { return this.picked; }
  get isNamed(): boolean { return this.named; }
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
    if (this.addressedId === id) { this.addressedId = this.firstUnmuted(); this.picked = false; this.named = false; }
    if (this.audibleId !== id) return {};
    this.audibleId = null;
    return this.next();
  }

  /**
   * A participant has a reply. It speaks now if the floor is free (or already
   * its own) and the exchange has room. While the person waits for who is
   * next, another participant's reply waits in line (`wait`) or is dropped.
   */
  request(id: string, wait = true): FloorAnswer {
    if (!this.members.includes(id) || this.muted.has(id)) return wait ? 'hold' : 'drop';
    if (this.audibleId === id) return 'go';
    const blocked = this.awaiting && id !== this.addressedId;
    // While the person waits for who is next, it goes ahead of anyone in line.
    const first = this.waiting.length === 0 || this.waiting[0] === id || (this.awaiting && id === this.addressedId);
    if (!blocked && this.audibleId === null && first && this.room(id)) {
      this.dropWaiting(id);
      this.take(id);
      return 'go';
    }
    if (!wait) return 'drop';
    if (!this.waiting.includes(id)) this.waiting.push(id);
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
    this.awaiting = true;
    return audible === null ? {} : { cancel: audible };
  }

  /**
   * Who should answer what the person is saying, from their words (the
   * caller's choice). A pick by the person, or a name, stands until that
   * participant has had its turn; words naming no one don't override it.
   */
  address(id: string | null, named = false): FloorEffects {
    if (this.picked) return {};
    if (!named && this.named) return {};
    const valid = id !== null && this.members.includes(id) && !this.muted.has(id);
    const target = valid ? id : this.fallback();
    this.addressedId = target;
    this.named = named && valid;
    // The person's words often arrive after a reply has begun. A name heard then
    // hands the floor over: the one who took it first in this exchange stops.
    const audible = this.audibleId;
    if (!named || target === null || audible === null || audible === target || this.turns !== 1) return {};
    this.audibleId = null;
    this.turns = 0;
    this.firstTurnAt = null;
    this.awaiting = true;
    return { cancel: audible };
  }

  /**
   * Who is next said nothing in time: the others' waiting replies may go
   * (first in line, if the floor is free and the exchange has room).
   */
  answerWaitOver(): FloorEffects {
    if (!this.awaiting) return {};
    this.awaiting = false;
    return this.audibleId === null ? this.next() : {};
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
    this.named = false;
    this.turns = 0;
    this.firstTurnAt = null;
    this.awaiting = true;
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
    if (this.addressedId === id) { this.addressedId = this.firstUnmuted(); this.picked = false; this.named = false; }
    if (this.audibleId !== id) return {};
    this.audibleId = null;
    return { cancel: id, ...this.next() };
  }

  /**
   * A voice was heard from a participant; returns true if it may keep talking.
   * Only who is next is heard on its own; a turn after the answer that runs
   * past the exchange's time is cut (the floor frees).
   */
  heard(id: string): boolean {
    if (this.audibleId === id) {
      if (this.turnOfAudible >= 2 && this.firstTurnAt !== null && this.now() - this.firstTurnAt >= GROUP_FLOOR_EXCHANGE_MS) {
        this.audibleId = null;
        return false;
      }
      return true;
    }
    if (this.audibleId !== null || !this.members.includes(id) || this.muted.has(id)) return false;
    if (id !== this.addressedId) return false;
    if (!this.room(id)) return false;
    this.take(id);
    return true;
  }

  /**
   * A turn was cut (heard() returned false for the one holding the floor):
   * the floor is free, so the next in line may go.
   */
  passOn(): FloorEffects {
    return this.audibleId === null ? this.next() : {};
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
    this.turnOfAudible = this.turns;
    if (id === this.addressedId) { this.awaiting = false; this.named = false; }
    this.lastSpeaker = id;
    if (this.picked && id === this.addressedId) this.picked = false;
  }

  private next(): FloorEffects {
    const id = this.waiting.find((w) => !this.muted.has(w) && this.room(w) && (!this.awaiting || w === this.addressedId));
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
