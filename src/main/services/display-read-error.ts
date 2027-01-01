/**
 * A bounded display read that stopped for a reason its caller reports (#4524): `limit`
 * when the selected metadata exceeds a read bound, `changed` when it moved while being
 * read. Callers branch on `reason`, never on the message. Dependency-free so any
 * display reader can throw it.
 */
export class DisplayReadError extends Error {
  constructor(readonly reason: 'limit' | 'changed', message: string) {
    super(message);
    this.name = 'DisplayReadError';
  }
}
