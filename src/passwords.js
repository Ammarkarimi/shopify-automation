import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const derive = promisify(scrypt);
// OWASP's recommended settings: slow enough to make guessing stolen hashes expensive, within 32 MB per login.
const COST = { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };

export const MIN_PASSWORD = 10;

// Returns what is wrong with a new password, or nothing.
export function passwordProblem(password, { email = '', storeName = '' } = {}) {
  const text = String(password ?? '');
  if (text.length < MIN_PASSWORD) return `Use at least ${MIN_PASSWORD} characters.`;
  if (text.length > 200) return 'Use at most 200 characters.';
  const simple = text.toLowerCase();
  const own = [email.toLowerCase(), email.split('@')[0].toLowerCase(), storeName.toLowerCase().trim()];
  if (own.includes(simple)) return 'Do not use your email address or store name as your password.';
  if (new Set(simple).size < 4 || /^(password|qwerty|1234567890|0123456789|letmein|iloveyou|welcome)[\d!.]*(uiop)?$/.test(simple)) {
    return 'This password is too easy to guess.';
  }
  return null;
}

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await derive(password.normalize('NFKC'), salt, 32, COST);
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function checkPassword(password, stored) {
  const [, salt, key] = stored.split('$');
  const given = await derive(String(password ?? '').normalize('NFKC'), Buffer.from(salt, 'base64'), 32, COST);
  return timingSafeEqual(given, Buffer.from(key, 'base64'));
}
