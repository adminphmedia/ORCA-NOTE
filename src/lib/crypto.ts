import { createCipheriv, createDecipheriv, createHash, createHmac, generateKeyPairSync, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { hash as argonHash, verify as argonVerify } from '@node-rs/argon2';
import { config } from '../config.ts';

export const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
export const newToken = (prefix = '') => prefix + randomBytes(32).toString('base64url');
export const hashToken = (token: string) => sha256(token);

export const hashPassword = (password: string) => argonHash(password, { memoryCost: 19456, timeCost: 2, parallelism: 1 });
export const verifyPassword = (hash: string, password: string) => argonVerify(hash, password).catch(() => false);
let dummy: Promise<string> | undefined;
/** Spends the same time as a real check, so a response time does not reveal whether an account exists. */
export async function fakeVerify(password: string): Promise<false> {
  dummy ??= hashPassword(newToken());
  await verifyPassword(await dummy, password);
  return false;
}

export function encrypt(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', config.keys.encrypt, iv);
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return `v1.${Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url')}`;
}

export function decrypt(value: string): string {
  const buf = Buffer.from(value.replace(/^v1\./, ''), 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', config.keys.encrypt, buf.subarray(0, 12));
  decipher.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8');
}

export const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** Signed opaque value: payload.signature */
export function sign(payload: unknown): string {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${createHmac('sha256', config.keys.sign).update(body).digest('base64url')}`;
}

export function unsign<T>(value: string): T | undefined {
  const [body, mac] = value.split('.');
  if (!body || !mac) return undefined;
  if (!safeEqual(mac, createHmac('sha256', config.keys.sign).update(body).digest('base64url'))) return undefined;
  try {
    return JSON.parse(Buffer.from(body, 'base64url').toString()) as T;
  } catch {
    return undefined;
  }
}

// --- TOTP (RFC 6238, SHA-1, 30 s, 6 digits) ---
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function newTotpSecret(): string {
  return Array.from(randomBytes(32), (b) => B32[b & 31]).join('');
}

function base32Decode(s: string): Buffer {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const c of s) {
    value = (value << 5) | B32.indexOf(c);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
    value &= 0xffff;
  }
  return Buffer.from(out);
}

export function totpAt(secret: string, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const offset = h[19]! & 15;
  return String((h.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

export const currentStep = () => Math.floor(Date.now() / 30_000);

/** Returns the matched time step, or undefined. Steps at or before `lastStep` are refused (replay). */
export function verifyTotp(secret: string, code: string, lastStep: number): number | undefined {
  const now = currentStep();
  for (const step of [now, now - 1, now + 1]) {
    if (step > lastStep && safeEqual(totpAt(secret, step), code)) return step;
  }
  return undefined;
}

export function newRecoveryCode(): string {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  const part = () => Array.from({ length: 5 }, () => chars[randomInt(chars.length)]).join('');
  return `${part()}-${part()}`;
}
export const normalizeRecoveryCode = (code: string) => code.toLowerCase().replace(/[^a-z0-9]/g, '');

export const newPairingCode = () =>
  Array.from({ length: 10 }, () => 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'[randomInt(31)]).join('');

/** JSON with sorted keys and no whitespace; the documented input of `content_hash` for structured objects. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v ?? null)).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/** New SSH key for one NAS. The private half stays encrypted in the database. */
export function sshKey(): { private_key: string; public_key: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const rawKey = Buffer.from((publicKey.export({ format: 'jwk' }) as { x: string }).x, 'base64url');
  const part = (b: Buffer) => { const len = Buffer.alloc(4); len.writeUInt32BE(b.length); return Buffer.concat([len, b]); };
  return { private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string, public_key: `ssh-ed25519 ${Buffer.concat([part(Buffer.from('ssh-ed25519')), part(rawKey)]).toString('base64')} orca-note` };
}
