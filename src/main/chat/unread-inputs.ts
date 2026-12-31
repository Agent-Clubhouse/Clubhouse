/**
 * Input a provider took but has not read yet. Taking it is only admission; the provider repeats the
 * input's id on the user message it shows the agent, and only that is receipt. The two can be seen in either order.
 */
const MAX_WAITING = 256;
const MAX_EARLY = 64;

export class UnreadInputs {
  private readonly waiting = new Map<string, () => void>();
  /** Read before `expect` named them. */
  private readonly early = new Set<string>();

  /** `onRead` runs once, when the provider shows the agent the input with this id. */
  expect(id: string, onRead: () => void): void {
    if (this.early.delete(id)) { onRead(); return; }
    this.waiting.set(id, onRead);
    if (this.waiting.size > MAX_WAITING) this.waiting.delete(this.waiting.keys().next().value!);
  }

  read(id: string | null | undefined): void {
    if (!id) return;
    const onRead = this.waiting.get(id);
    if (onRead) { this.waiting.delete(id); onRead(); return; }
    this.early.add(id);
    if (this.early.size > MAX_EARLY) this.early.delete(this.early.values().next().value!);
  }
}
