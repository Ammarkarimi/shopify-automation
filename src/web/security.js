import { SESSION_DAYS } from '../accounts.js';

// Shopify's approval page is reached by a form of ours, and browsers check where a form ends up.
const POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "form-action 'self' https://*.myshopify.com https://*.shopify.com",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

export function securityHeaders(config) {
  const https = config.publicUrl.startsWith('https:');
  return (req, res, next) => {
    res.set({
      'Content-Security-Policy': POLICY,
      'X-Content-Type-Options': 'nosniff',
      // Supplier links contain a secret, so never tell other sites which page someone came from.
      'Referrer-Policy': 'same-origin',
      ...(https && { 'Strict-Transport-Security': 'max-age=31536000' }),
    });
    next();
  };
}

// Pages with someone's data must not stay behind in shared caches or the browser's history.
export function neverCache(req, res, next) {
  res.set('Cache-Control', 'no-store');
  next();
}

// A form on another site must not be able to act for someone who is logged in here.
export function sameOriginPosts(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const source = req.get('Origin') || req.get('Referer');
  let host = null;
  try {
    host = source ? new URL(source).host : null;
  } catch {
    /* unparseable origin: treat as foreign */
  }
  if (source && host !== req.get('Host')) return res.status(403).send('Cross-site request blocked.');
  next();
}

/** Who is logged in: `req.account`, from a cookie that scripts cannot read. */
export function createSessions({ accounts, config }) {
  const secure = config.publicUrl.startsWith('https:');
  const name = secure ? '__Host-session' : 'session';
  const options = { httpOnly: true, sameSite: 'lax', secure, path: '/' };

  const tokenOf = (req) =>
    (req.get('Cookie') || '')
      .split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith(`${name}=`))
      ?.slice(name.length + 1);

  return {
    load(req, res, next) {
      req.account = accounts.bySession(tokenOf(req));
      next();
    },
    start(res, accountId) {
      res.cookie(name, accounts.startSession(accountId), { ...options, maxAge: SESSION_DAYS * 86_400_000 });
    },
    end(req, res) {
      const token = tokenOf(req);
      if (token) accounts.endSession(token);
      res.clearCookie(name, options);
    },
  };
}

/** Allows `max` attempts per key within `minutes`. Kept in memory, which is enough for a single server. */
export function createLimiter({ max, minutes }) {
  const seen = new Map();
  const span = minutes * 60_000;
  const recent = (key) => (seen.get(key) ?? []).filter((time) => time > Date.now() - span);
  return {
    blocked: (key) => recent(key).length >= max,
    count(key) {
      if (seen.size > 10_000) for (const other of seen.keys()) if (!recent(other).length) seen.delete(other);
      seen.set(key, [...recent(key), Date.now()]);
    },
    clear: (key) => seen.delete(key),
  };
}

// Where to go after logging in. Only pages of the dashboard, so a link can never lead to another site.
export function safeNext(next) {
  return typeof next === 'string' && /^\/admin(?:[/?][\w\-./?=&%]*)?$/.test(next) ? next : '/admin';
}
