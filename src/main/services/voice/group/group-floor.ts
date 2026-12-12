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
/**
 * A pick while another participant speaks lets that turn finish (#5647); one
 * still going this long after the pick is cut, so a long turn can't hold the
 * floor (design #5640 D1, Q1: 8 s ceiling).
 */
export const GROUP_FLOOR_HANDOFF_GRACE_MS = 8_000;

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
   * "Keep asking" (#5640 Q7): the person keeps this participant as who answers,
   * every exchange, over names and topics, until they pick again, return to
   * auto, or it is muted or leaves.
   */
  private pinnedId: string | null = null;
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
  /** When the person picked someone else while the floor holder was speaking: its turn ends, then the floor passes (#5647). */
  private handOffAt: number | null = null;
  /** A hand-off that just completed (the speaker's turn ended and the floor passed on), until the caller takes it. */
  private handedOff: { from: string; to: string } | null = null;

  constructor(private readonly now: () => number = Date.now) {}

  get audible(): string | null { return this.audibleId; }
  get addressed(): string | null { return this.addressedId; }
  get lastSpoke(): string | null { return this.lastSpeaker; }
  get isPicked(): boolean { return this.picked; }
  get pinned(): string | null { return this.pinnedId; }
  get isNamed(): boolean { return this.named; }
  /** A pick is waiting for the speaker's turn to end (#5647). */
  get handOffPending(): boolean { return this.handOffAt !== null; }
  /** When a pending hand-off's grace runs out (epoch ms), or null with none. The caller arms its timer for this. */
  get handOffDeadline(): number | null { return this.handOffAt === null ? null : this.handOffAt + GROUP_FLOOR_HANDOFF_GRACE_MS; }
  /**
   * The planned next speaker (#5640): who the floor passes to once the current
   * turn ends, while a hand-off is pending. Null with none.
   */
  get plannedNext(): string | null {
    return this.handOffAt !== null && this.addressedId !== null && this.addressedId !== this.audibleId ? this.addressedId : null;
  }
  /** The hand-off completed since the last call, once: the speaker's turn ended (drained or cut at the grace) and the floor passed. */
  takeHandOff(): { from: string; to: string } | null {
    const done = this.handedOff;
    this.handedOff = null;
    return done;
  }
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
    if (this.pinnedId === id) this.pinnedId = null;
    if (this.addressedId === id) { this.addressedId = this.firstUnmuted(); this.picked = false; this.named = false; }
    if (this.audibleId !== id) { this.settleHandOff(); return {}; }
    this.free();
    return this.next();
  }

  /**
   * A participant has a reply. It speaks now if the floor is free (or already
   * its own) and the exchange has room. While the person waits for who is
   * next, another participant's reply waits in line (`wait`) or is dropped.
   */
  request(id: string, wait = true): FloorAnswer {
    if (!this.members.includes(id) || this.muted.has(id)) return wait ? 'hold' : 'drop';
    // The floor holder finishing its turn after a pick (#5647) starts no new reply: it waits.
    if (this.audibleId === id && (this.handOffAt === null || id === this.addressedId)) return 'go';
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
    this.noteHandOff();
    this.free();
    return this.next();
  }

  /**
   * The person started speaking: they take the floor. Whoever is heard stops,
   * and a new exchange starts. Replies already in line stay there.
   */
  personSpoke(): FloorEffects {
    const audible = this.audibleId;
    this.free();
    this.turns = 0;
    this.firstTurnAt = null;
    this.awaiting = true;
    // Kept (Q7): each new exchange goes to the kept participant.
    if (this.pinnedId !== null) { this.addressedId = this.pinnedId; this.named = false; }
    return audible === null ? {} : { cancel: audible };
  }

  /**
   * Who should answer what the person is saying, from their words (the
   * caller's choice). A pick by the person, or a name, stands until that
   * participant has had its turn; words naming no one don't override it.
   */
  address(id: string | null, named = false): FloorEffects {
    if (this.picked || this.pinnedId !== null) return {};
    if (!named && this.named) return {};
    const valid = id !== null && this.members.includes(id) && !this.muted.has(id);
    const target = valid ? id : this.fallback();
    this.addressedId = target;
    this.named = named && valid;
    this.settleHandOff();
    // The person's words often arrive after a reply has begun. A name heard then
    // hands the floor over: the one who took it first in this exchange stops.
    const audible = this.audibleId;
    if (!named || target === null || audible === null || audible === target || this.turns !== 1) return {};
    this.free();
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
    this.free();
    return audible === null ? {} : { cancel: audible };
  }

  /**
   * The person picks who speaks next. That participant is next. Whoever else
   * is speaking finishes its turn and is not cut (#5647): the floor passes when
   * it drains, or GROUP_FLOOR_HANDOFF_GRACE_MS after the pick if it is still
   * going. With the floor free, a picked participant with replies in line gets
   * it at once. A pick starts a new exchange. Only the person speaking,
   * Interrupt, mute or leaving cut a voice.
   */
  pick(id: string, keep = false): FloorEffects {
    if (!this.members.includes(id) || this.muted.has(id)) return {};
    // Q7: a click is for one turn and ends any "Keep asking"; "Keep asking" keeps this one.
    this.pinnedId = keep ? id : null;
    this.addressedId = id;
    this.picked = true;
    this.named = false;
    this.turns = 0;
    this.firstTurnAt = null;
    this.awaiting = true;
    const audible = this.audibleId;
    if (audible !== null && audible !== id) {
      // Its replies stay in line; it goes first when the current turn ends.
      // The grace counts from the first pick: picking again (either other leg) never extends the speaker's time.
      if (this.handOffAt === null) this.handOffAt = this.now();
      return {};
    }
    // Picking the one speaking takes back any hand-off: its turn goes on.
    this.handOffAt = null;
    const waited = this.waiting.includes(id);
    this.dropWaiting(id);
    if (audible !== id && waited) this.take(id);
    return waited ? { grant: id } : {};
  }

  /**
   * Phase 3 (#5640): another participant's finished reply was relayed to
   * this one, so it may answer that, as a new exchange. The relay budget
   * (GROUP_CALL_RELAY_BUDGET) bounds how many of these follow one another;
   * the floor's own exchange limit doesn't. Only once the floor is free, and
   * never over the person: a pick or a name not yet answered, or "Keep
   * asking" for another participant, stands.
   */
  relayTo(id: string): FloorEffects {
    if (!this.members.includes(id) || this.muted.has(id) || this.audibleId !== null) return {};
    if (this.pinnedId !== null && this.pinnedId !== id) return {};
    if ((this.picked || this.named) && this.addressedId !== id) return {};
    this.addressedId = id;
    this.picked = false;
    this.named = false;
    this.turns = 0;
    this.firstTurnAt = null;
    this.awaiting = true;
    if (!this.waiting.includes(id)) return {};
    this.dropWaiting(id);
    this.take(id);
    return { grant: id };
  }

  /**
   * #5640 D2 hand-off (voice-group-v1 §21): the other participant's
   * Dispatcher offered this one the floor, and the offer applied: it is next,
   * as a new exchange. The caller has checked that no pick, unanswered name
   * or "Keep asking" holds the floor elsewhere. With the floor free and a
   * reply of its own in line, that reply goes now (then no cue is needed).
   */
  offerTo(id: string): FloorEffects {
    if (!this.members.includes(id) || this.muted.has(id)) return {};
    this.addressedId = id;
    this.picked = false;
    this.named = false;
    this.turns = 0;
    this.firstTurnAt = null;
    this.awaiting = true;
    this.settleHandOff();
    if (this.audibleId !== null || !this.waiting.includes(id)) return {};
    this.dropWaiting(id);
    this.take(id);
    return { grant: id };
  }

  /**
   * #5640 D2 hand-off: an applied offer's exchange is withdrawn (Interrupt, or
   * its cue failed) while `id` is still next because of it: who is next goes
   * back to the fallback, and the wait for its answer is over (as when the
   * answer wait runs out: replies in line may go once the floor is free).
   * Nothing is cut. A pick, a name or "Keep asking" since leaves it as it is.
   */
  withdraw(id: string): FloorEffects {
    if (this.addressedId !== id || this.picked || this.named || this.pinnedId !== null) return {};
    this.addressedId = this.fallback();
    this.awaiting = false;
    this.settleHandOff();
    return this.audibleId === null ? this.next() : {};
  }

  /**
   * Back to auto (Q7): who answers follows names and topics again. Whoever is
   * next now stays next for this exchange; nothing is cut, and a hand-off an
   * earlier pick left waiting is dropped, so the speaker finishes its turn.
   */
  auto(): FloorEffects {
    this.pinnedId = null;
    this.picked = false;
    this.handOffAt = null;
    return {};
  }

  /**
   * A kept participant back from a pause (Q7): "Keep asking" picks up again,
   * unless the person kept or picked someone else meanwhile (the caller
   * checks they didn't pick or go back to auto). Nothing is cut.
   */
  restorePin(id: string): FloorEffects {
    if (this.pinnedId !== null || !this.members.includes(id) || this.muted.has(id)) return {};
    this.pinnedId = id;
    if (this.audibleId === null) { this.addressedId = id; this.named = false; }
    return {};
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
    if (this.pinnedId === id) this.pinnedId = null;
    if (this.addressedId === id) { this.addressedId = this.firstUnmuted(); this.picked = false; this.named = false; }
    if (this.audibleId !== id) { this.settleHandOff(); return {}; }
    this.free();
    return { cancel: id, ...this.next() };
  }

  /**
   * A voice was heard from a participant; returns true if it may keep talking.
   * Only who is next is heard on its own; a turn after the answer that runs
   * past the exchange's time is cut (the floor frees).
   */
  heard(id: string): boolean {
    if (this.audibleId === id) {
      // Picked over (#5647): the turn finishes, up to the ceiling.
      if (this.handOffExpiredNow()) {
        this.noteHandOff();
        this.free();
        return false;
      }
      if (this.turnOfAudible >= 2 && this.firstTurnAt !== null && this.now() - this.firstTurnAt >= GROUP_FLOOR_EXCHANGE_MS) {
        this.free();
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
   * The hand-off's grace ran out (the caller's timer, #5647): the speaker
   * still holding the floor is cut. Returns its id for the caller to stop
   * (then passOn), or null when there is nothing to cut: no hand-off, or not yet.
   */
  handOffExpired(): string | null {
    if (!this.handOffExpiredNow()) return null;
    const id = this.audibleId;
    this.noteHandOff();
    this.free();
    return id;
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

  private handOffExpiredNow(): boolean {
    return this.handOffAt !== null && this.audibleId !== null && this.addressedId !== this.audibleId
      && this.now() - this.handOffAt >= GROUP_FLOOR_HANDOFF_GRACE_MS;
  }

  /** A hand-off ends once who is next is the one speaking (picked back, or the picked one muted or gone). */
  private settleHandOff(): void {
    if (this.handOffAt !== null && (this.audibleId === null || this.addressedId === this.audibleId)) this.handOffAt = null;
  }

  /** The speaker's turn ends with a hand-off pending: it completes, from the speaker to who is next. */
  private noteHandOff(): void {
    const to = this.plannedNext;
    if (to !== null && this.audibleId !== null) this.handedOff = { from: this.audibleId, to };
  }

  /** Nobody holds the floor; a pending hand-off is over. */
  private free(): void {
    this.audibleId = null;
    this.handOffAt = null;
  }

  private take(id: string): void {
    this.audibleId = id;
    this.handOffAt = null;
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
