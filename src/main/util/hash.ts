import { createHash } from 'crypto';

/** Lowercase hex SHA-256 digest of a UTF-8 string or raw bytes. */
export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}
