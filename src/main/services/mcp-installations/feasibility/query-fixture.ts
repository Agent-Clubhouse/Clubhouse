/**
 * SIMULATED per-agent MCP installations. No SDK or CLI. Cannot pass Gate F.
 * The fake provider supplies the originating object by construction. Whether
 * a real provider preserves that association is the open question.
 */
interface Binding {
  readonly launch: string;
  readonly installationId: string;
  readonly generation: number;
  readonly authority: string;
}

export function createQueryFixture(mode: 'checked' | 'omit-routing-check' = 'checked') {
  const launches = new Set<string>();
  const receipts: Binding[] = [];

  class Session {
    #closed = false;
    #receive?: (origin: Session, handle: symbol, tool: string, request: number) => boolean;

    admit(binding: Binding): symbol {
      if (this.#closed || this.#receive || launches.has(binding.launch)) {
        throw new Error('Admission refused');
      }
      const bound = Object.freeze({ ...binding });
      launches.add(bound.launch);
      const handle = Symbol();
      const seen = new Set<number>();
      this.#receive = (origin, presented, tool, request) => {
        if (mode === 'checked' && origin !== this) return false;
        if (presented !== handle || tool !== 'lookup' || seen.has(request)) return false;
        seen.add(request);
        receipts.push(bound);
        return true;
      };
      return handle;
    }

    // The test can misroute an event, but cannot supply its origin as tool input.
    async dispatch(target: Session, handle: symbol, tool: string, request: number): Promise<boolean> {
      await Promise.resolve();
      return target.#receive?.(this, handle, tool, request) ?? false;
    }

    close(): void {
      this.#closed = true;
      this.#receive = undefined;
    }
  }

  return { openSession: () => new Session(), receipts };
}
