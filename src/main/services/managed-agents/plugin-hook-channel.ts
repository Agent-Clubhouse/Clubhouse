/** Host-only callback custody. Raw nonces never become a digest preimage or public version record. */
export class HookCallbackChannelGeneration {
  private channel = 0;
  private next = 0;
  private readonly rows = new Map<string, { nonce: string | undefined; generation: number }>();
  constructor(private readonly readNonce: (agentId: string) => string | undefined) {}
  advance(): void { this.channel++; }
  current(agentId: string): string {
    const nonce = this.readNonce(agentId), previous = this.rows.get(agentId);
    if (!previous || previous.nonce !== nonce) {
      if (this.rows.size >= 256) { this.rows.clear(); this.channel++; }
      this.rows.set(agentId, { nonce, generation: ++this.next });
    }
    return `${this.channel}:${this.rows.get(agentId)!.generation}`;
  }
}
