import { createHmac, timingSafeEqual } from 'node:crypto';

export class ShopifyError extends Error {}

// The store no longer accepts us: the app was removed or its keys were changed. Trying again does not help.
export class ShopifyAuthError extends ShopifyError {}

// Accepts what people paste: "my-store", "my-store.myshopify.com" or the address of their Shopify admin.
// Returns '' for anything else, so a shop name can never point our requests at another server.
export function normalizeShopDomain(shop) {
  const text = String(shop || '')
    .trim()
    .toLowerCase();
  const admin = /^(?:https?:\/\/)?admin\.shopify\.com\/store\/([a-z0-9-]+)/.exec(text);
  const host = admin ? admin[1] : text.replace(/^https?:\/\//, '').replace(/[/?#].*$/, '');
  const domain = host.includes('.') ? host : `${host}.myshopify.com`;
  return /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(domain) ? domain : '';
}

async function requestToken(shop, fields, fetchImpl) {
  let res;
  try {
    res = await fetchImpl(`https://${shop}/admin/oauth/access_token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams(fields),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    throw new ShopifyError(`Could not reach Shopify: ${err.message}`);
  }
  const body = await res.json().catch(() => ({}));
  if (res.ok && body.access_token) return body;
  const reason = body.error_description || body.error || 'no token';
  const Problem = res.status >= 400 && res.status < 500 && res.status !== 429 ? ShopifyAuthError : ShopifyError;
  throw new Problem(`Could not get a Shopify access token (HTTP ${res.status}: ${reason}).`);
}

// ---- the store's own app: client ID + secret, exchanged for a token that lasts 24 hours --------

export function clientCredentials({ shop, clientId, clientSecret, fetchImpl }) {
  let cached = null;
  return {
    async token() {
      if (cached && cached.expiresAt - 60_000 > Date.now()) return cached.value;
      const body = await requestToken(
        shop,
        { grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret },
        fetchImpl,
      );
      cached = { value: body.access_token, expiresAt: Date.now() + (Number(body.expires_in) || 3600) * 1000 };
      return cached.value;
    },
    // Called when Shopify refuses a token. Returns whether asking for another one makes sense.
    refused() {
      const had = Boolean(cached);
      cached = null;
      return had;
    },
  };
}

// ---- our app, approved by the store owner: a token that lasts an hour, and one to renew it with ----

const asCredentials = (body) => ({
  accessToken: body.access_token,
  refreshToken: body.refresh_token,
  expiresAt: Date.now() + (Number(body.expires_in) || 3600) * 1000,
});

export function authorizeUrl({ shop, clientId, scopes, redirectUri, state }) {
  const query = new URLSearchParams({ client_id: clientId, scope: scopes.join(','), redirect_uri: redirectUri, state });
  return `https://${shop}/admin/oauth/authorize?${query}`;
}

// Shopify signs the address it sends people back to: every parameter except hmac, sorted, with the app's secret.
export function verifyShopifyQuery(query, secret) {
  const { hmac, ...rest } = query;
  if (!secret || typeof hmac !== 'string' || Object.values(rest).some((value) => typeof value !== 'string')) return false;
  const text = Object.keys(rest)
    .sort()
    .map((key) => `${key}=${rest[key]}`)
    .join('&');
  const expected = Buffer.from(createHmac('sha256', secret).update(text).digest('hex'));
  const given = Buffer.from(hmac);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export async function exchangeCode({ shop, clientId, clientSecret, code, fetchImpl }) {
  return asCredentials(await requestToken(shop, { client_id: clientId, client_secret: clientSecret, code, expiring: '1' }, fetchImpl));
}

/**
 * `load` returns the stored tokens. `save(next, usedRefreshToken)` stores new ones; it must do nothing when
 * the stored tokens are no longer the ones we renewed, because the owner has connected again meanwhile.
 */
export function renewedTokens({ shop, clientId, clientSecret, load, save, fetchImpl }) {
  let renewing = null;
  let renewedAt = 0;
  let stale = false;

  async function renew() {
    const { refreshToken } = load();
    const fields = { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId, client_secret: clientSecret };
    const next = asCredentials(await requestToken(shop, fields, fetchImpl));
    save(next, refreshToken);
    renewedAt = Date.now();
    stale = false;
    return next.accessToken;
  }

  return {
    async token() {
      const { accessToken, expiresAt } = load();
      if (!stale && expiresAt - 60_000 > Date.now()) return accessToken;
      // One renewal at a time: using a new renewal token retires the one before it.
      renewing ||= renew().finally(() => (renewing = null));
      return renewing;
    },
    refused() {
      if (Date.now() - renewedAt < 60_000) return false;
      stale = true;
      return true;
    },
  };
}
