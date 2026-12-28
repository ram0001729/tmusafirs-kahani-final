// AES-256-GCM authenticated encryption for server-side OAuth tokens.
// Binds ciphertext to an explicit AAD (e.g. "<userId>:google_drive") so encrypted
// blobs cannot be transplanted between users' database rows.

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { ApiError } from './http.mjs';

const ALGO = 'aes-256-gcm';
const IV_BYTES = 12;
const KEY_BYTES = 32;

export function parseEncryptionKey(rawKey) {
  if (!rawKey || typeof rawKey !== 'string') return null;
  const trimmed = rawKey.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  try {
    const buf = Buffer.from(trimmed, 'base64');
    if (buf.length === KEY_BYTES) return buf;
  } catch {
    return null;
  }
  return null;
}

export function encryptSecret(plaintext, keyBuf, aad = '') {
  if (!Buffer.isBuffer(keyBuf) || keyBuf.length !== KEY_BYTES) {
    throw new ApiError(503, 'ENCRYPTION_NOT_CONFIGURED', 'Server token encryption key is invalid or missing.');
  }
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGO, keyBuf, iv);
  if (aad) cipher.setAAD(Buffer.from(aad, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

export function decryptSecret(envelope, keyBuf, aad = '') {
  if (!Buffer.isBuffer(keyBuf) || keyBuf.length !== KEY_BYTES) {
    throw new ApiError(503, 'ENCRYPTION_NOT_CONFIGURED', 'Server token encryption key is invalid or missing.');
  }
  if (typeof envelope !== 'string' || !envelope.startsWith('v1:')) {
    throw new ApiError(500, 'DECRYPT_FAILED', 'Invalid encrypted token format.');
  }
  const parts = envelope.split(':');
  if (parts.length !== 4) {
    throw new ApiError(500, 'DECRYPT_FAILED', 'Malformed encrypted token envelope.');
  }
  try {
    const iv = Buffer.from(parts[1], 'base64');
    const tag = Buffer.from(parts[2], 'base64');
    const ciphertext = Buffer.from(parts[3], 'base64');
    const decipher = createDecipheriv(ALGO, keyBuf, iv);
    if (aad) decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString('utf8');
  } catch {
    throw new ApiError(500, 'DECRYPT_FAILED', 'Could not decrypt stored Drive credentials.');
  }
}
