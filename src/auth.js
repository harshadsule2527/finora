import { randomBytes, scrypt as _scrypt, timingSafeEqual, createHmac } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(_scrypt);

const EPHEMERAL_DEV_SECRET = randomBytes(32).toString('hex');

function getJwtSecret() {
  return process.env.JWT_SECRET || EPHEMERAL_DEV_SECRET;
}

export async function hashPassword(password, saltHex = randomBytes(16).toString('hex')) {
  const derived = await scrypt(String(password), saltHex, 32);
  return {
    salt: saltHex,
    passHash: Buffer.from(derived).toString('hex')
  };
}

export async function verifyPassword(password, saltHex, expectedHashHex) {
  const { passHash } = await hashPassword(password, saltHex);
  const a = Buffer.from(passHash, 'hex');
  const b = Buffer.from(expectedHashHex, 'hex');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function b64url(input) {
  return Buffer.from(input).toString('base64url');
}

export function signToken(payload, ttlSeconds = 60 * 60 * 24 * 30) {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const now = Math.floor(Date.now() / 1000);
  const body = b64url(JSON.stringify({ ...payload, iat: now, exp: now + ttlSeconds }));
  const sig = createHmac('sha256', getJwtSecret()).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

export function verifyToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  const expected = createHmac('sha256', getJwtSecret()).update(`${header}.${body}`).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!parsed.exp || parsed.exp < Math.floor(Date.now() / 1000)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function normalizeUsername(u) {
  return String(u || '').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '');
}
