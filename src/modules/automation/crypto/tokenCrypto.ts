import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;

function deriveKey(rawSecret?: string): Buffer {
  const secret = (rawSecret ?? process.env.TOKEN_ENCRYPTION_KEY ?? '').trim();
  if (!secret) {
    throw new Error('TOKEN_ENCRYPTION_KEY environment variable is required to encrypt or decrypt OAuth tokens');
  }
  if (/^[0-9a-fA-F]{64}$/.test(secret)) {
    return Buffer.from(secret, 'hex');
  }
  return createHash('sha256').update(secret, 'utf8').digest();
}

/**
 * Encrypts a plaintext OAuth token at rest using AES-256-GCM.
 * Format: v1:<iv_b64url>:<tag_b64url>:<ciphertext_b64url>
 */
export function encryptToken(plaintext: string, rawKey?: string): string {
  if (!plaintext) {
    throw new Error('Cannot encrypt an empty token');
  }
  const key = deriveKey(rawKey);
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_LENGTH });
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  return `v1:${iv.toString('base64url')}:${tag.toString('base64url')}:${encrypted.toString('base64url')}`;
}

/**
 * Decrypts an AES-256-GCM encrypted token stored in SocialAccount.
 */
export function decryptToken(encryptedPayload: string, rawKey?: string): string {
  if (!encryptedPayload) {
    throw new Error('Cannot decrypt an empty token payload');
  }
  const parts = encryptedPayload.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Invalid encrypted token format');
  }

  const [, ivB64, tagB64, dataB64] = parts;
  const key = deriveKey(rawKey);
  const iv = Buffer.from(ivB64, 'base64url');
  const tag = Buffer.from(tagB64, 'base64url');
  const ciphertext = Buffer.from(dataB64, 'base64url');

  const decipher = createDecipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_LENGTH });
  decipher.setAuthTag(tag);

  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString('utf8');
}

/**
 * Validates that TOKEN_ENCRYPTION_KEY is configured in production.
 */
export function assertTokenEncryptionKeyConfigured(): void {
  const key = (process.env.TOKEN_ENCRYPTION_KEY || '').trim();
  if (!key && process.env.NODE_ENV === 'production') {
    throw new Error('[tokenCrypto] FATAL: TOKEN_ENCRYPTION_KEY environment variable is required in production');
  }
}

/**
 * Encrypts a token if not already encrypted.
 * TOKEN_ENCRYPTION_KEY is required: without it the token is not saved, never stored as plain text.
 * Only unit tests (NODE_ENV=test) may run without a key.
 */
export function safeEncryptToken(token: string | null | undefined, rawKey?: string): string | null | undefined {
  if (!token || typeof token !== 'string') return token;
  if (token.startsWith('v1:')) return token; // Already encrypted
  const key = (rawKey ?? process.env.TOKEN_ENCRYPTION_KEY ?? '').trim();
  if (!key) {
    if (process.env.NODE_ENV === 'test') return token;
    if (process.env.NODE_ENV === 'production') {
      throw new Error('TOKEN_ENCRYPTION_KEY environment variable is required in production');
    }
    throw new Error('TOKEN_ENCRYPTION_KEY is not set: refusing to save the OAuth token as plain text');
  }
  return encryptToken(token, rawKey);
}

/** Thrown when a stored token can't be decrypted, so it is never sent to a platform as its encrypted text. */
export class TokenDecryptError extends Error {
  constructor(reason?: string) {
    super(
      `OAuth token decrypt failed${reason ? ` (${reason})` : ''}: TOKEN_ENCRYPTION_KEY is missing or differs from the key the token was saved with. Use that key, or reconnect the account.`
    );
    this.name = 'TokenDecryptError';
  }
}

/**
 * Decrypts an encrypted token (v1:...) or returns plaintext for backward compatibility.
 * Throws TokenDecryptError when a v1: token can't be decrypted.
 */
export function safeDecryptToken(token: string | null | undefined, rawKey?: string): string | null | undefined {
  if (!token || typeof token !== 'string') return token;
  if (!token.startsWith('v1:')) return token; // Plaintext token
  try {
    return decryptToken(token, rawKey);
  } catch (err: any) {
    throw new TokenDecryptError(err?.message);
  }
}
