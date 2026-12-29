/**
 * Which turn carries which message. Input reserves a turn before it is handed to the driver; the
 * reservation is bound when the driver reports that turn's start, or names it in a receipt.
 *
 * Drivers differ in what they prove. One with send receipts names the turn, and may later list what a
 * turn consumed. One without only reports that some turn started, so as soon as two inputs overlap
 * nobody can say which turn carries which: that is recorded as unknown, never guessed.
 */
import type { SavedChatAttempt } from './saved-chat-admission';
import type {
  ChatCapabilities,
  ChatDriverSendOptions,
  ChatDriverSession,
  ChatEventDataMap,
  ContentBlock,
  MessageDelivery,
  TurnInput,
} from '../../../shared/chat';
import {
  confirmFederationTurnInputReceipt,
  federationAncestryKnown,
  federationTurnInputs,
  markFederationInputOwnershipUnknown,
  markFederationTurnOwnershipUnknown,
  rejectFederationTurnInputReceipt,
  settleFederationInputOwnership,
  type prepareFederationInput,
} from '../dispatcher-federation-context';
import { appLog } from '../log-service';
import type { InputConsumption, NativeStart, ReceiptStart, SessionRecord } from './chat-session-record';

/** How many turns' inputs are kept, so an answer can be matched to its message after the turn ends. */
const TURN_INPUT_HISTORY = 16;
/** Native turn starts remembered for receipts still out; bounded when one never settles. */
const OBSERVED_NATIVE_TURNS = 64;

/** What turn inputs need from their runtime, each read at the moment it is used. */
export interface TurnInputsHost {
  readonly agentId: string;
  session(): ChatDriverSession | undefined;
  sessionId(): string;
  /** The running turn. */
  turnId(): string | undefined;
  ended(): boolean;
  /** Whether input sent under `owner` still belongs to this conversation: it has neither ended nor been cleared. */
  ownsInput(owner: symbol): boolean;
  /** Where the current driver holds input for later. */
  queueKind(): ChatCapabilities['queue'] | undefined;
  recordOf(session: ChatDriverSession): SessionRecord;
  /** Uncertain dispatches on this session that may still show up as a turn. */
  unresolvedUncertain(session: ChatDriverSession): number;
}

/** What a reported turn start was matched to, before the turn has its Clubhouse id. */
export interface ObservedStart {
  /** Reservations proven to start with it. */
  started: symbol[];
  /** The reservation it uses up on a driver without receipts, proven or not. */
  progressSlot?: symbol;
  nativeStart?: NativeStart;
}

export class TurnInputs {
  /** Accepted input whose turn has not started. */
  private readonly pendingTurns = new Set<symbol>();
  // A native receipt can retire a competing reservation before the saved driver reaches beforeInput.
  private latestReservation?: symbol;
  /**
   * Receiptless idle prompts awaiting an observed start. A generic start
   * releases this admission hold, but cannot prove every accepted prompt
   * joined it: pendingTurns accounts for progress independently of identity.
   */
  private readonly receiptlessStarts = new Set<symbol>();
  /** Native queued admission holds; these slots are not an ownership map. */
  private readonly receiptlessQueuedStarts = new Set<symbol>();
  /** Generic progress never resolves the identity of overlapping accepted inputs. */
  private receiptlessOwnershipUnknown = false;
  private readonly receiptlessSubmissions = new Set<symbol>();
  private readonly unknownInputTurns = new Set<string>();
  /** The messages each reserved turn carries, until its turn starts. */
  private readonly reservedInputs = new Map<symbol, TurnInput[]>();
  /** The messages the current turn and the last few carried, by turn id. */
  private readonly turnInputs = new Map<string, TurnInput[]>();
  /** A resumed conversation is not known to have started only turns this runtime asked for. */
  private guardUnmatchedResumedTurns = false;
  /** Another agent's request came in with input to this session. */
  private sessionHadOriginInput = false;

  constructor(private readonly host: TurnInputsHost) {}

  /** How many accepted inputs still wait for their turn to start, as far as is known. */
  get pendingCount(): number {
    return this.pendingTurns.size;
  }

  /** Another agent's request came in with input to this session. */
  get hadOriginInput(): boolean {
    return this.sessionHadOriginInput;
  }

  /** Overlapping input made it impossible to say which turn carries which message. */
  get isOwnershipUnknown(): boolean {
    return this.receiptlessOwnershipUnknown;
  }

  /** On a driver without receipts: accepted input holds back more until a start is seen. */
  awaitsReceiptlessStart(): boolean {
    return this.receiptlessStarts.size > 0 || this.receiptlessQueuedStarts.size > 0;
  }

  /** On a driver without receipts: input it took whose turn has not been seen. */
  hasReceiptlessSubmissions(): boolean {
    return this.receiptlessSubmissions.size > 0;
  }

  /** The messages still waiting for a turn. */
  waitingMessageIds(): string[] {
    return [...this.reservedInputs].flatMap(([token, inputs]) => this.pendingTurns.has(token) ? inputs.map(input => input.messageId) : []);
  }

  /**
   * Whether an accepted submission still awaits its turn start. Native receipts
   * retain exact pending-turn ownership. Receiptless queue fences are separate
   * from residual UNKNOWN reservations, which stay recorded without blocking
   * the queue (#5187).
   */
  awaitingTurnStart(session: ChatDriverSession): boolean {
    return session.sendWithReceipt ? this.pendingTurns.size > 0 : this.awaitsReceiptlessStart();
  }

  /**
   * The messages a turn carried: what started it and steers that joined it.
   * The current turn when no id is given. Empty when identity is unknown;
   * retiring a generic progress slot never establishes message membership.
   * Read-only; the last few turns are kept.
   */
  getInputs(turnId?: string): readonly TurnInput[] {
    const id = turnId ?? this.host.turnId();
    return id && !this.unknownInputTurns.has(id) ? (this.turnInputs.get(id) ?? []).map((input) => ({ ...input })) : [];
  }

  // ── The driver session ─────────────────────────────────────────────────

  /** A driver session took over: listen to what it says its turns consumed. */
  sessionOpened(session: ChatDriverSession, hadOriginInput: boolean, guardUnmatchedTurns: boolean): void {
    this.sessionHadOriginInput = hadOriginInput;
    this.guardUnmatchedResumedTurns = guardUnmatchedTurns;
    if (!session.onTurnInputReceipt) return;
    const consumption: InputConsumption = { inputs: new Map(), receipts: new Map(), lostUnresolved: false, contradictions: new Set() };
    this.host.recordOf(session).consumption = consumption;
    session.onTurnInputReceipt(receipt => {
      if (this.host.session() !== session || this.host.ended()) return;
      if (!receipt.inputIds && !receipt.invalid) return;
      consumption.receipts.set(receipt.turnId, receipt);
      while (consumption.receipts.size > TURN_INPUT_HISTORY) {
        const oldest = consumption.receipts.keys().next().value!;
        consumption.receipts.delete(oldest);
        if (oldest !== this.host.turnId()) consumption.contradictions.delete(oldest);
      }
      if (this.host.turnId() === receipt.turnId) this.applyInputReceipt(session, receipt.turnId);
    });
  }

  /** Match a reported start to what is reserved. Called before the turn has its id: turnStarted follows. */
  matchStart(data: ChatEventDataMap['turn_started']): ObservedStart {
    const started: symbol[] = [];
    let progressSlot: symbol | undefined;
    let nativeStart: NativeStart | undefined;
    const session = this.host.session();
    if (session?.sendWithReceipt) {
      const { submissions } = this.host.recordOf(session);
      const nativeId = data.nativeTurnId;
      submissions.active = nativeId;
      // Its turn id is filled in below, once this start names it.
      nativeStart = nativeId ? { nativeId, turnId: '', system: data.trigger === 'system', ended: false } : undefined;
      submissions.current = nativeStart;
      if (nativeId) {
        if (submissions.inFlight) {
          // A receipt that never settles keeps inFlight up: remember only the latest few starts,
          // and that some were forgotten, so a receipt naming one is not taken for a future turn.
          submissions.observed.delete(nativeId);
          submissions.observed.set(nativeId, nativeStart!);
          while (submissions.observed.size > OBSERVED_NATIVE_TURNS) {
            submissions.observed.delete(submissions.observed.keys().next().value!);
            submissions.overflowed = true;
          }
        }
        for (const [token, id] of submissions.pending) {
          if (id !== nativeId) continue;
          this.pendingTurns.delete(token);
          submissions.pending.delete(token);
          started.push(token);
        }
      }
    } else if (data.trigger !== 'system') {
      // One generic input turn may carry several prompts. Do not keep holding
      // later idle input merely because their exact ownership is unknown.
      // Retain unresolved reservations for genuinely separate turns. A
      // provider's own system turn carries none of the accepted input.
      const submitted = [...this.receiptlessSubmissions].filter((token) => this.pendingTurns.has(token));
      if (this.guardUnmatchedResumedTurns && submitted.length === 0) {
        markFederationTurnOwnershipUnknown(this.host.agentId);
      }
      const queued = data.trigger === 'queued' && this.host.queueKind() === 'native'
        ? submitted.find((token) => this.receiptlessQueuedStarts.has(token)) : undefined;
      // These slots account for observed progress and release admission
      // holds. Queue order/freshness do not identify a message's owner.
      const fresh = submitted.find((token) => this.receiptlessStarts.has(token));
      const pending = queued ?? fresh ?? submitted[0];
      this.receiptlessStarts.clear();
      if (pending) {
        progressSlot = pending;
        this.pendingTurns.delete(pending);
        this.receiptlessSubmissions.delete(pending);
        this.receiptlessQueuedStarts.delete(pending);
        if (!this.receiptlessOwnershipUnknown && submitted.length === 1) started.push(pending);
        else this.reservedInputs.delete(pending);
      }
    }
    if (this.guardUnmatchedResumedTurns && session?.sendWithReceipt && data.trigger !== 'system' && started.length === 0 && this.host.recordOf(session).submissions.inFlight === 0) markFederationTurnOwnershipUnknown(this.host.agentId);
    return { started, progressSlot, nativeStart };
  }

  /** The matched start now has its turn id. */
  turnStarted({ started, progressSlot, nativeStart }: ObservedStart, trigger: ChatEventDataMap['turn_started']['trigger'], turnId: string): void {
    const session = this.host.session();
    if (progressSlot && session) {
      const { accepted } = this.host.recordOf(session);
      accepted.progress.set(progressSlot, turnId);
      while (accepted.progress.size > 4096) accepted.progress.delete(accepted.progress.keys().next().value!);
      for (const input of accepted.inputs.values()) if (input.pending === progressSlot) input.waitTurnId = turnId;
    }
    if (trigger !== 'system' && session) for (const input of this.host.recordOf(session).consumption?.inputs.values() ?? []) {
      if (!input.turnId && !input.futureQueued && !input.possibleTurnId) input.possibleTurnId = turnId;
    }
    if (nativeStart) nativeStart.turnId = turnId;
    if (!session?.sendWithReceipt && trigger !== 'system' && this.receiptlessOwnershipUnknown) this.markTurnUnknown(turnId);
    else this.unknownInputTurns.delete(turnId);
    for (const token of started) this.bindReserved(token, turnId);
  }

  /** A native start ends only with its own turn: an end naming another turn ends none. */
  turnEnding(turnId: string | undefined): void {
    const session = this.host.session();
    if (!session?.sendWithReceipt || turnId === undefined) return;
    const { submissions } = this.host.recordOf(session);
    if (submissions.current?.turnId === turnId) submissions.current.ended = true;
    for (const start of submissions.observed.values()) if (start.turnId === turnId) start.ended = true;
  }

  /** After the end of a turn was published. */
  turnEnded(session: ChatDriverSession, turnId: string | undefined): void {
    if (session.sendWithReceipt) {
      const { submissions } = this.host.recordOf(session);
      submissions.active = undefined;
      submissions.current = undefined;
      if (!submissions.inFlight) { submissions.observed.clear(); submissions.overflowed = false; }
    }
    if (turnId !== undefined) this.finishAcceptedTurn(session, turnId);
  }

  // ── Input on its way to the driver ─────────────────────────────────────

  reserveTurn(session: ChatDriverSession, owner: symbol, token = Symbol(), nativeQueued = false): symbol {
    // Generic drivers retain their existing registration behavior. Native
    // ownership cannot be granted after an await crossed real replacement.
    if (!session.sendWithReceipt || this.host.ownsInput(owner)) {
      this.pendingTurns.add(token);
      this.latestReservation = token;
    }
    if (!session.sendWithReceipt && !this.host.turnId() && this.host.ownsInput(owner)) this.receiptlessStarts.add(token);
    if (!session.sendWithReceipt && nativeQueued && this.host.ownsInput(owner)) this.receiptlessQueuedStarts.add(token);
    return token;
  }

  /** Hand input to the driver. Throws when the conversation it was meant for is gone. */
  async submit(
    session: ChatDriverSession, content: ContentBlock[], delivery: MessageDelivery, owner: symbol, pending: symbol | undefined,
    beforeInput: (() => void) | undefined, onDispatch: () => void, onReceipt: ((receipt: ReceiptStart) => void) | undefined, sendOptions: ChatDriverSendOptions, saved?: SavedChatAttempt,
  ): Promise<MessageDelivery> {
    if (saved) {
      const checkReservation = () => {
        if (this.host.session() !== session || !this.host.ownsInput(owner)
          || !pending || this.latestReservation !== pending || !this.pendingTurns.has(pending) || this.pendingTurns.size !== 1) {
          throw new Error('Saved chat lost exclusive prompt ownership.');
        }
      };
      checkReservation();
      const checkInput = beforeInput;
      beforeInput = () => { checkInput?.(); checkReservation(); };
    }
    if (this.host.session() !== session || !this.host.ownsInput(owner)) throw new Error('The original chat session changed before input dispatch.');
    if (!session.sendWithReceipt) {
      if (pending) {
        if (this.receiptlessSubmissions.size > 0) this.receiptlessOwnershipUnknown = true;
        this.receiptlessSubmissions.add(pending);
      }
      if (this.receiptlessOwnershipUnknown) markFederationInputOwnershipUnknown(this.host.agentId);
      onDispatch();
      if (saved) return saved.invoke(options => session.send(content, delivery, beforeInput, { ...sendOptions, ...options }));
      return session.send(content, delivery, beforeInput, sendOptions);
    }
    // Supplied tokens were registered by the caller before activation. Never
    // re-grant a removed token; fallback steer creates one under the same owner.
    const token = pending ?? this.reserveTurn(session, owner);
    const { submissions } = this.host.recordOf(session);
    submissions.inFlight++;
    try {
      onDispatch();
      const receipt = saved
        ? await saved.invoke(options => session.sendWithReceipt!(content, delivery, beforeInput, { ...sendOptions, ...options }))
        : await session.sendWithReceipt(content, delivery, beforeInput, sendOptions);
      const turn = receipt.nativeTurn;
      // Read before the finally below forgets the starts: what the receipt names, as seen so far.
      const start = turn && (submissions.observed.get(turn.id) ?? (submissions.current?.nativeId === turn.id ? submissions.current : undefined));
      // Unseen while older starts were forgotten: it may have started already, or may be yet to start.
      const forgotten = !!turn && !turn.completed && !start && submissions.overflowed;
      onReceipt?.({ turn, start: start || undefined, forgotten });
      // Strict close temporarily detaches this pointer and may restore the
      // same live session. Clear revokes ownership even if registration or
      // receipt handling resumes while the captured old close is still held.
      if (!this.host.ownsInput(owner) || !this.pendingTurns.has(token) || !turn || turn.completed
        || submissions.active === turn.id || submissions.observed.has(turn.id) || forgotten) {
        const ambiguous = forgotten && this.host.ownsInput(owner) && this.pendingTurns.has(token);
        this.pendingTurns.delete(token);
        // Its turn already started (the provider reported it before the receipt): it carries this message.
        if (turn && !turn.completed && submissions.active === turn.id && this.host.turnId() && this.host.ownsInput(owner)) this.bindReserved(token, this.host.turnId());
        else this.forgetReserved(token);
        if (ambiguous) {
          // Neither bound to a turn nor awaited as a future one: no correlation is invented, and none is waited on.
          markFederationInputOwnershipUnknown(this.host.agentId);
          appLog('core:chat', 'warn', 'Chat input receipt names a turn that may have been forgotten; ownership unknown', { meta: { agentId: this.host.agentId } });
        }
      } else {
        submissions.pending.set(token, turn.id);
      }
      return receipt.delivery;
    } catch (err) {
      // Only this submission failed. Another accepted operation may still
      // await its own start, even when the renderer currently reads idle.
      this.release(token);
      throw err;
    } finally {
      submissions.inFlight--;
      // Remember early notifications only while a receipt can still name
      // them; long-lived controllers must not retain every historical turn.
      if (!submissions.inFlight) { submissions.observed.clear(); submissions.overflowed = false; }
    }
  }

  confirmQueuedStart(session: ChatDriverSession, owner: symbol, token: symbol | undefined, delivery: MessageDelivery): void {
    // A start can precede this result. Never recreate the fence after that
    // progress slot has already retired. That is not proof of message completion.
    if (!session.sendWithReceipt && delivery === 'queued' && token && this.host.ownsInput(owner)
      && this.host.session() === session && this.pendingTurns.has(token)) this.receiptlessQueuedStarts.add(token);
  }

  /** The message a reservation carries, until its turn starts. */
  reserveInput(token: symbol, input: TurnInput): void {
    this.reservedInputs.set(token, [input]);
  }

  /** Drop a reservation no turn start will be matched to, with what it would have carried. */
  release(token: symbol): void {
    this.pendingTurns.delete(token);
    this.forgetReserved(token);
  }

  /** On a driver without receipts, nothing from here on says which turn carries which message. */
  receiptlessOwnershipLost(): void {
    this.receiptlessOwnershipUnknown = true;
  }

  /** As receiptlessOwnershipLost, for input about to be sent: work that depends on whose request it is waits. */
  loseOwnership(): void {
    this.receiptlessOwnershipUnknown = true;
    markFederationInputOwnershipUnknown(this.host.agentId);
  }

  /**
   * A steer whose turn had just ended started one of its own (#5940). Reserve that turn even while the
   * ending one still holds the turn id, so the drain at its end cannot overtake it.
   */
  promoteSteer(session: ChatDriverSession, owner: symbol, inputId: string, input: TurnInput): symbol {
    const promoted = this.reserveTurn(session, owner);
    this.receiptlessStarts.add(promoted);
    if (this.receiptlessSubmissions.size > 0) this.loseOwnership();
    this.receiptlessSubmissions.add(promoted);
    this.reservedInputs.set(promoted, [input]);
    const consumptionInput = this.host.recordOf(session).consumption?.inputs.get(inputId);
    if (consumptionInput) consumptionInput.pending = promoted;
    return promoted;
  }

  /** As promoteSteer, but a turn already started meanwhile: whether it carries the steer cannot be told. */
  loseSteer(): void {
    this.loseOwnership();
    const turnId = this.host.turnId();
    if (!turnId) return;
    this.markTurnUnknown(turnId);
    rejectFederationTurnInputReceipt(this.host.agentId, this.host.sessionId(), turnId);
  }

  /** A steer, or a prompt the driver folded into it, joined the running turn. `matched`: no other turn can have taken it. */
  joinTurn(session: ChatDriverSession, turnId: string, inputId: string, joined: TurnInput, matched: boolean): void {
    if (!session.sendWithReceipt && (!matched || this.unknownInputTurns.has(turnId))) return;
    if (!this.turnInputs.get(turnId)?.some(input => input.messageId === joined.messageId)) this.recordTurnInputs(turnId, [joined]);
    const input = this.host.recordOf(session).consumption?.inputs.get(inputId);
    if (input) input.provisionalTurnId = turnId;
  }

  /** The driver never took it: it can no longer be part of a turn. */
  forgetInput(session: ChatDriverSession, inputId: string): void {
    this.host.recordOf(session).consumption?.inputs.delete(inputId);
  }

  /** A new conversation: nothing earlier turns carried is kept. */
  forgetHistory(): void {
    this.turnInputs.clear();
  }

  /** Register before the native handoff so a synchronous consumption receipt can be checked. */
  registerInputReceipt(session: ChatDriverSession, inputId: string, pending: symbol | undefined, input: TurnInput, federation: ReturnType<typeof prepareFederationInput>[]): void {
    if (federation.some(Boolean)) this.sessionHadOriginInput = true;
    const { consumption } = this.host.recordOf(session);
    if (!consumption) return;
    consumption.inputs.set(inputId, { pending, input, federation: federation.flatMap(handle => handle ? [handle.receipt] : []) });
    while (consumption.inputs.size > 4096) {
      const oldest = consumption.inputs.keys().next().value!;
      if (!consumption.inputs.get(oldest)?.turnId) consumption.lostUnresolved = true;
      consumption.inputs.delete(oldest);
    }
  }

  confirmReceiptDelivery(session: ChatDriverSession, inputId: string, delivery: MessageDelivery): void {
    const input = this.host.recordOf(session).consumption?.inputs.get(inputId);
    // The driver's confirmed native queue operation proves this input cannot
    // fold into the running turn. It still needs its own consumption receipt.
    if (input && delivery === 'queued') {
      input.futureQueued = true;
      if (this.host.turnId()) this.applyInputReceipt(session, this.host.turnId());
    }
  }

  recordAcceptedInput(session: ChatDriverSession, messageId: string, taskIds: string[], delivery: MessageDelivery, pending?: symbol): void {
    const { accepted, consumption } = this.host.recordOf(session);
    const receipt = [...(consumption?.inputs.values() ?? [])].find(input => input.input.messageId === messageId);
    const ordinaryTurn = delivery === 'steer' && session.onTurnInputReceipt ? undefined
      : [...this.turnInputs].find(([, inputs]) => inputs.some(input => input.messageId === messageId))?.[0];
    const turnId = receipt?.turnId ?? ordinaryTurn;
    const waitTurnId = turnId ?? (delivery === 'steer' ? this.host.turnId() : pending && accepted.progress.get(pending));
    if (!waitTurnId || !accepted.ended.has(waitTurnId)) accepted.inputs.set(messageId, { taskIds: [...taskIds], turnId, pending, waitTurnId });
    // This bounded display/recovery ledger never grants causal authority.
    while (accepted.inputs.size > 4096) accepted.inputs.delete(accepted.inputs.keys().next().value!);
  }

  /** Every reservation, and what is not known about them. */
  forgetReservations(): void {
    this.pendingTurns.clear();
    this.receiptlessStarts.clear();
    this.receiptlessQueuedStarts.clear();
    this.receiptlessSubmissions.clear();
    this.receiptlessOwnershipUnknown = false;
    this.unknownInputTurns.clear();
    this.reservedInputs.clear();
  }

  // ── Internals ──────────────────────────────────────────────────────────

  /** The turn a reservation started carries these messages. */
  private bindReserved(token: symbol, turnId: string): void {
    this.receiptlessQueuedStarts.delete(token);
    const inputs = this.reservedInputs.get(token);
    const session = this.host.session();
    if (session) for (const input of this.host.recordOf(session).consumption?.inputs.values() ?? []) {
      if (input.pending === token) input.turnId = turnId;
    }
    if (session && inputs) for (const input of inputs) {
      const accepted = this.host.recordOf(session).accepted.inputs.get(input.messageId);
      if (accepted) { accepted.turnId = turnId; accepted.waitTurnId = turnId; }
    }
    this.reservedInputs.delete(token);
    if (inputs) this.recordTurnInputs(turnId, inputs);
  }

  private markTurnUnknown(turnId: string): void {
    this.turnInputs.delete(turnId);
    this.unknownInputTurns.add(turnId);
    while (this.unknownInputTurns.size > TURN_INPUT_HISTORY) this.unknownInputTurns.delete(this.unknownInputTurns.values().next().value!);
  }

  private recordTurnInputs(turnId: string, inputs: readonly TurnInput[]): void {
    const list = this.turnInputs.get(turnId) ?? [];
    list.push(...inputs);
    this.turnInputs.delete(turnId);
    this.turnInputs.set(turnId, list);
    while (this.turnInputs.size > TURN_INPUT_HISTORY) this.turnInputs.delete(this.turnInputs.keys().next().value as string);
  }

  /** Drop what a reservation would have carried when it starts no turn. */
  private forgetReserved(token: symbol): void {
    this.reservedInputs.delete(token);
    this.receiptlessStarts.delete(token);
    this.receiptlessQueuedStarts.delete(token);
    this.receiptlessSubmissions.delete(token);
  }

  private finishAcceptedTurn(session: ChatDriverSession, turnId: string): void {
    // This records a candidate boundary, never ownership or completion of an
    // unmatched input. Its reservation and uncertainty remain until proof.
    const { accepted, consumption } = this.host.recordOf(session);
    for (const input of consumption?.inputs.values() ?? []) if (input.possibleTurnId === turnId) input.possibleTurnEnded = true;
    accepted.ended.add(turnId);
    while (accepted.ended.size > TURN_INPUT_HISTORY) accepted.ended.delete(accepted.ended.values().next().value!);
    for (const [messageId, input] of accepted.inputs) if (input.waitTurnId === turnId || input.turnId === turnId) accepted.inputs.delete(messageId);
  }

  /** Bind what the driver says the running turn consumed, once there is a usable report of it. */
  applyInputReceipt(session: ChatDriverSession, turnId: string): void {
    if (this.host.session() !== session || this.host.turnId() !== turnId || this.host.ended()) return;
    const { consumption } = this.host.recordOf(session);
    if (!consumption) return;
    const reject = () => {
      consumption.contradictions.add(turnId);
      this.unknownInputTurns.add(turnId);
      if (this.sessionHadOriginInput) rejectFederationTurnInputReceipt(this.host.agentId, this.host.sessionId(), turnId);
    };
    const receipt = consumption.receipts.get(turnId);
    if (!receipt || receipt.invalid && !receipt.contradiction) return; // Unusable evidence cannot change ordinary attribution.
    if (receipt.contradiction || consumption.contradictions.has(turnId)) {
      return reject();
    }
    const ids = receipt.inputIds;
    const inputs = Array.isArray(ids) ? ids.map(id => consumption.inputs.get(id)) : undefined;
    if (!Array.isArray(ids) || ids.length === 0 || ids.length >= 64 || new Set(ids).size !== ids.length
      || !inputs || inputs.some(input => !input || input.turnId !== undefined && input.turnId !== turnId)) {
      return reject();
    }
    const proven = inputs.map(input => input!);
    if ([...consumption.inputs.values()].some(input => input.turnId === turnId && !proven.includes(input))) {
      return reject();
    }
    const unresolved = [...consumption.inputs.values()].filter(input => input.turnId === undefined && input.provisionalTurnId === undefined && !input.futureQueued && !proven.includes(input));
    // A receipt can prove a later turn's own inputs without resolving older
    // unmatched input. An incomplete list within the original ambiguous turn
    // still fences that turn, as before. No candidate boundary retires input.
    const outstanding = consumption.lostUnresolved || unresolved.some(input => input.federation.length > 0 || !input.possibleTurnEnded || input.possibleTurnId === turnId);
    const knownLocalRoot = !this.sessionHadOriginInput && federationAncestryKnown(this.host.agentId) && federationTurnInputs(this.host.agentId).length === 0;
    if (!confirmFederationTurnInputReceipt(this.host.agentId, this.host.sessionId(), turnId, proven.flatMap(input => input.federation), !outstanding || knownLocalRoot)) return;
    for (const input of proven) {
      input.turnId = turnId;
      input.provisionalTurnId = undefined;
      const accepted = this.host.recordOf(session).accepted.inputs.get(input.input.messageId);
      if (accepted) { accepted.turnId = turnId; accepted.waitTurnId = turnId; }
      if (input.pending) this.release(input.pending);
    }
    if (outstanding) {
      // A complete list describes consumption so far, not the fate of other
      // accepted sends that may still join at a later tool boundary.
      this.unknownInputTurns.add(turnId);
      return;
    }
    if (!this.sessionHadOriginInput && !consumption.lostUnresolved && unresolved.length === 0 && this.host.unresolvedUncertain(session) === 0
      && settleFederationInputOwnership(this.host.agentId, this.host.sessionId(), turnId)) this.receiptlessOwnershipUnknown = false;
    this.unknownInputTurns.delete(turnId);
    const provisional = [...consumption.inputs.values()].filter(input => !input.turnId && input.provisionalTurnId === turnId && !proven.includes(input));
    this.turnInputs.set(turnId, [...proven, ...provisional].map(input => ({ ...input.input })));
    while (this.turnInputs.size > TURN_INPUT_HISTORY) this.turnInputs.delete(this.turnInputs.keys().next().value!);
  }
}
