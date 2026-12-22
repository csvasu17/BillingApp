import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { requireEnv } from '@/lib/env';

// Per-org secrets (Razorpay key secret, webhook secret, WhatsApp token) are
// stored in public.org_credentials as AES-256-GCM ciphertext.
// Format: "v1.<base64url(iv[12] | tag[16] | ciphertext)>".
// The context string (org id + field) is bound as AAD, so a ciphertext copied
// into another org's row, or into another column, fails to decrypt.

const VERSION = 'v1';
const IV_BYTES = 12;
const TAG_BYTES = 16;

export type CredentialField = 'razorpay_key_secret' | 'razorpay_webhook_secret' | 'wa_access_token';

export function credentialContext(orgId: string, field: CredentialField): string {
  return `${orgId}:${field}`;
}

function key(): Buffer {
  const k = Buffer.from(requireEnv('CREDENTIALS_ENCRYPTION_KEY'), 'base64');
  if (k.length !== 32) throw new Error('CREDENTIALS_ENCRYPTION_KEY must be 32 bytes, base64-encoded');
  return k;
}

export function sealSecret(plaintext: string, context: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  cipher.setAAD(Buffer.from(context, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return `${VERSION}.${Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url')}`;
}

export function openSecret(sealed: string, context: string): string {
  const [version, payload] = sealed.split('.', 2);
  if (version !== VERSION || !payload) throw new Error('Unrecognised sealed-secret format');
  const buf = Buffer.from(payload, 'base64url');
  if (buf.length <= IV_BYTES + TAG_BYTES) throw new Error('Sealed secret is truncated');
  const decipher = createDecipheriv('aes-256-gcm', key(), buf.subarray(0, IV_BYTES));
  decipher.setAAD(Buffer.from(context, 'utf8'));
  decipher.setAuthTag(buf.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  return Buffer.concat([decipher.update(buf.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString('utf8');
}
