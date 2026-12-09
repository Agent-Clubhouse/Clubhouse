/**
 * Who may be heard in a group call (#5189). Pure: no timers, sessions or I/O.
 *
 * - The floor: at most one participant is audible at a time.
 * - Addressed: the participant the person is talking to. Only it is sent the
 *   microphone, so the other cannot hear the person and start a reply, and
 *   cannot hear the first one's voice through the speakers either.
 * - Waiting: participants with a reply held until the floor is free, first
 *   come first served. The person can interrupt or pick who goes next.
 * - Muted: neither heard nor sent the microphone, and never given the floor.
 *
 * Every operation returns what the caller must do to the sessions: whom to
 * stop (cancel speech) and whom to let speak (flush its held replies).
 */

export interface FloorEffects {
  /** Stop this participant's voice now. */
  cancel?: string;
  /** This participant now holds the floor: let its held replies go. */
  grant?: string;
}

export class GroupFloor {
  private audibleId: string | null = null;
  private addressedId: string | null = null;
  private readonly waiting: string[] = [];
  private readonly muted = new Set<string>();
  private readonly members: string[] = [];

  get audible(): string | null { return this.audibleId; }
  get addressed(): string | null { return this.addressedId; }
  isMuted(id: string): boolean { return this.muted.has(id); }
  isWaiting(id: string): boolean { return this.waiting.includes(id); }

  /** A participant joined (or rejoined). The first one joined is addressed. */
  join(id: string): void {
    if (!this.members.includes(id)) this.members.push(id);
    if (this.addressedId === null && !this.muted.has(id)) this.addressedId = id;
  }

  /** A participant left or paused: it loses the floor, its place in line and the microphone. */
  leave(id: string): FloorEffects {
    const idx = this.members.indexOf(id);
    if (idx >= 0) this.members.splice(idx, 1);
    this.dropWaiting(id);
    if (this.addressedId === id) this.addressedId = this.firstUnmuted();
    if (this.audibleId !== id) return {};
    this.audibleId = null;
    return this.next();
  }

  /**
   * A participant has something to say. It speaks now if the floor is free
   * (or already its own); otherwise it waits in line, unless `wait` is false.
   */
  request(id: string, wait = true): 'go' | 'hold' {
    if (!this.members.includes(id) || this.muted.has(id)) return 'hold';
    if (this.audibleId === id) return 'go';
    if (this.audibleId === null && (this.waiting.length === 0 || this.waiting[0] === id)) {
      this.dropWaiting(id);
      this.audibleId = id;
      return 'go';
    }
    if (wait && !this.waiting.includes(id)) this.waiting.push(id);
    return 'hold';
  }

  /** The participant's voice finished (its playback drained). The next in line gets the floor. */
  drained(id: string): FloorEffects {
    if (this.audibleId !== id) return {};
    this.audibleId = null;
    return this.next();
  }

  /**
   * The person started speaking to the addressed participant. Whoever else
   * holds the floor stops; the addressed participant is the one listening.
   */
  personSpoke(): FloorEffects {
    const audible = this.audibleId;
    if (audible === null || audible === this.addressedId) return {};
    this.audibleId = null;
    return { cancel: audible };
  }

  /** The person interrupts: whoever speaks stops. Replies already in line stay there. */
  interrupt(): FloorEffects {
    const audible = this.audibleId;
    this.audibleId = null;
    return audible === null ? {} : { cancel: audible };
  }

  /**
   * The person picks who speaks next. That participant is addressed (it gets
   * the microphone) and whoever else speaks stops. If it has replies in line
   * it gets the floor at once; otherwise the floor is free for its answer.
   */
  pick(id: string): FloorEffects {
    if (!this.members.includes(id) || this.muted.has(id)) return {};
    this.addressedId = id;
    const audible = this.audibleId;
    const cancel = audible !== null && audible !== id ? audible : undefined;
    const waited = this.waiting.includes(id);
    this.dropWaiting(id);
    if (audible !== id) this.audibleId = waited ? id : null;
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
    if (this.addressedId === id) this.addressedId = this.firstUnmuted();
    if (this.audibleId !== id) return {};
    this.audibleId = null;
    return { cancel: id, ...this.next() };
  }

  /** A voice was heard from a participant that does not hold the floor; returns true if it may keep talking. */
  heard(id: string): boolean {
    if (this.audibleId === id) return true;
    if (this.audibleId === null && id === this.addressedId && !this.muted.has(id)) {
      this.audibleId = id;
      return true;
    }
    return false;
  }

  private next(): FloorEffects {
    const id = this.waiting.find((w) => !this.muted.has(w));
    if (id === undefined) return {};
    this.dropWaiting(id);
    this.audibleId = id;
    return { grant: id };
  }

  private dropWaiting(id: string): void {
    const i = this.waiting.indexOf(id);
    if (i >= 0) this.waiting.splice(i, 1);
  }

  private firstUnmuted(): string | null {
    return this.members.find((m) => !this.muted.has(m)) ?? null;
  }
}
