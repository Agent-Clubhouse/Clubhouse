/** A valid metadata-only ledger record fits comfortably inside this limit. */
const MAX_RECORD_BYTES = 4096;

/** Frame UTF-8 JSONL without retaining an oversized line or cutting a UTF-8 sequence. */
export class UsageLedgerLines {
  private fragment = Buffer.alloc(0);
  private oversized = false;

  *push(chunk: Buffer): Iterable<string | null> {
    let at = 0;
    for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, at)) {
      this.add(chunk.subarray(at, end));
      yield this.oversized ? null : this.fragment.toString('utf8').replace(/\r$/, '');
      this.fragment = Buffer.alloc(0);
      this.oversized = false;
      at = end + 1;
    }
    this.add(chunk.subarray(at));
  }

  finish(): string | null {
    return this.oversized ? null : this.fragment.toString('utf8').replace(/\r$/, '');
  }

  private add(part: Buffer): void {
    if (this.oversized || !part.length) return;
    if (this.fragment.length + part.length > MAX_RECORD_BYTES) {
      this.fragment = Buffer.alloc(0);
      this.oversized = true;
    } else {
      this.fragment = this.fragment.length ? Buffer.concat([this.fragment, part]) : Buffer.from(part);
    }
  }
}
