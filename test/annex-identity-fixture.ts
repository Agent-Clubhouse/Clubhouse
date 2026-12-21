import { createHash, generateKeyPairSync } from 'crypto';

/** Real stored key material for tests that exercise Annex identity validation. */
export function createAnnexIdentityFixture() {
  const keys = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'der' },
  });
  const fingerprint = createHash('sha256').update(keys.publicKey).digest('hex')
    .slice(0, 32).match(/.{2}/g)!.join(':');
  return { publicKey: keys.publicKey.toString('base64'), privateKey: keys.privateKey.toString('base64'), fingerprint, createdAt: '2026-11-20' };
}
