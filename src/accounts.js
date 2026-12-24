import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, randomInt } from 'node:crypto';
import { transaction } from './db.js';
import { now } from './repo.js';

// The shared database: who has an account, and which store belongs to it. Everything about a store's
// orders and suppliers lives in that store's own database (db.js), so stores can never mix.
// Append new migrations; never edit old ones.
export const ACCOUNT_MIGRATIONS = [
  `
  CREATE TABLE accounts (
    id INTEGER PRIMARY KEY,
    key TEXT NOT NULL UNIQUE,           -- names the store's database and its supplier links
    store_name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    email_confirmed_at TEXT,
    settings TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Only hashes are stored: someone who reads this database cannot log in with it.
  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL
  );
  CREATE INDEX sessions_account ON sessions (account_id);

  -- Links and round trips that work once: confirming an email, a new password, connecting Shopify.
  CREATE TABLE one_time_tokens (
    token_hash TEXT PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    purpose TEXT NOT NULL,
    data TEXT,
    expires_at TEXT NOT NULL
  );

  -- Kept after disconnecting, because Shopify asks us to delete a store's data days later.
  CREATE TABLE shopify_connections (
    account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    shop TEXT NOT NULL,
    method TEXT NOT NULL,               -- oauth: approved in Shopify for our app; keys: the store's own app; demo: no real store
    credentials TEXT,                   -- encrypted
    connected INTEGER NOT NULL DEFAULT 1,
    problem TEXT,
    updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX shopify_connections_shop ON shopify_connections (shop) WHERE connected = 1;

  -- All stores send from one WhatsApp number, so remember which store each message came from.
  CREATE TABLE whatsapp_routes (
    wamid TEXT PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    wa_id TEXT,
    user_id TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX whatsapp_routes_wa ON whatsapp_routes (wa_id);
  CREATE INDEX whatsapp_routes_user ON whatsapp_routes (user_id);

  CREATE TABLE messages_per_day (
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    day TEXT NOT NULL,
    sent INTEGER NOT NULL,
    PRIMARY KEY (account_id, day)
  );
  `,
];

export const SESSION_DAYS = 30;

const hash = (token) => createHash('sha256').update(String(token)).digest('hex');
const later = (minutes) => new Date(Date.now() + minutes * 60_000).toISOString().replace('T', ' ').slice(0, 19);

function newKey() {
  const letters = 'abcdefghijkmnpqrstuvwxyz23456789';
  return Array.from({ length: 12 }, () => letters[randomInt(letters.length)]).join('');
}

export class ShopTakenError extends Error {}

export function createAccounts(db, { secret }) {
  const q = (sql) => db.prepare(sql);
  const cipherKey = Buffer.from(hkdfSync('sha256', secret, '', 'shopify-credentials', 32));

  function encrypt(value) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', cipherKey, iv);
    const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
  }

  function decrypt(text) {
    const bytes = Buffer.from(text, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', cipherKey, bytes.subarray(0, 12));
    decipher.setAuthTag(bytes.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8'));
  }

  const parse = (row) => row && { ...row, settings: JSON.parse(row.settings) };

  const accounts = {
    db,

    // ---- accounts --------------------------------------------------------------

    // Returns null when the email address already has an account.
    create({ storeName, email, passwordHash, confirmed = false }) {
      const { changes, lastInsertRowid } = q(
        'INSERT INTO accounts (key, store_name, email, password_hash, email_confirmed_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (email) DO NOTHING',
      ).run(newKey(), storeName, email, passwordHash, confirmed ? now() : null);
      return changes ? accounts.get(Number(lastInsertRowid)) : null;
    },

    get: (id) => parse(q('SELECT * FROM accounts WHERE id = ?').get(id)),
    byKey: (key) => parse(q('SELECT * FROM accounts WHERE key = ?').get(String(key))),
    byEmail: (email) => parse(q('SELECT * FROM accounts WHERE email = ?').get(String(email))),
    list: () => q('SELECT * FROM accounts ORDER BY id').all().map(parse),
    // Accounts that have (or had) a store, so there can be orders to look after.
    idsWithStore: () =>
      q('SELECT account_id FROM shopify_connections ORDER BY account_id')
        .all()
        .map((row) => row.account_id),

    rename(id, storeName) {
      q('UPDATE accounts SET store_name = ? WHERE id = ?').run(storeName, id);
    },
    setPassword(id, passwordHash) {
      q('UPDATE accounts SET password_hash = ? WHERE id = ?').run(passwordHash, id);
    },
    // Returns false when another account already uses the address.
    setEmail(id, email, { confirmed }) {
      const other = accounts.byEmail(email);
      if (other && other.id !== id) return false;
      q('UPDATE accounts SET email = ?, email_confirmed_at = ? WHERE id = ?').run(email, confirmed ? now() : null, id);
      return true;
    },
    saveSettings(id, settings) {
      q('UPDATE accounts SET settings = ? WHERE id = ?').run(JSON.stringify({ ...accounts.get(id).settings, ...settings }), id);
    },
    remove(id) {
      q('DELETE FROM accounts WHERE id = ?').run(id);
    },

    // ---- being logged in -------------------------------------------------------

    startSession(accountId) {
      const token = randomBytes(32).toString('base64url');
      q('INSERT INTO sessions (token_hash, account_id, expires_at) VALUES (?, ?, ?)').run(
        hash(token),
        accountId,
        later(SESSION_DAYS * 1440),
      );
      return token;
    },
    bySession(token) {
      if (!token) return undefined;
      return parse(
        q('SELECT a.* FROM accounts a JOIN sessions s ON s.account_id = a.id WHERE s.token_hash = ? AND s.expires_at > ?').get(
          hash(token),
          now(),
        ),
      );
    },
    endSession(token) {
      q('DELETE FROM sessions WHERE token_hash = ?').run(hash(token));
    },
    endAllSessions(accountId) {
      q('DELETE FROM sessions WHERE account_id = ?').run(accountId);
    },

    // ---- one-time tokens -------------------------------------------------------

    issueToken(accountId, purpose, minutes, data = null) {
      const token = randomBytes(32).toString('base64url');
      q('INSERT INTO one_time_tokens (token_hash, account_id, purpose, data, expires_at) VALUES (?, ?, ?, ?, ?)').run(
        hash(token),
        accountId,
        purpose,
        data,
        later(minutes),
      );
      return token;
    },
    peekToken: (token, purpose) =>
      q('SELECT * FROM one_time_tokens WHERE token_hash = ? AND purpose = ? AND expires_at > ?').get(hash(token), purpose, now()),
    // Returns the token's record the first time and nothing after that.
    takeToken(token, purpose) {
      const found = accounts.peekToken(token, purpose);
      if (found) q('DELETE FROM one_time_tokens WHERE token_hash = ?').run(found.token_hash);
      return found;
    },
    dropTokens(accountId, purpose) {
      q('DELETE FROM one_time_tokens WHERE account_id = ? AND purpose = ?').run(accountId, purpose);
    },

    // ---- Shopify ---------------------------------------------------------------

    shopify(accountId) {
      const row = q('SELECT * FROM shopify_connections WHERE account_id = ?').get(accountId);
      return row && { ...row, connected: Boolean(row.connected), credentials: row.credentials ? decrypt(row.credentials) : null };
    },
    saveShopify(accountId, { shop, method, credentials }) {
      transaction(db, () => {
        const other = q('SELECT 1 FROM shopify_connections WHERE shop = ? AND connected = 1 AND account_id != ?').get(shop, accountId);
        if (other) throw new ShopTakenError(`${shop} is already connected to another account.`);
        q(`
          INSERT INTO shopify_connections (account_id, shop, method, credentials, connected, problem, updated_at) VALUES (?, ?, ?, ?, 1, NULL, ?)
          ON CONFLICT (account_id) DO UPDATE SET shop = excluded.shop, method = excluded.method, credentials = excluded.credentials,
            connected = 1, problem = NULL, updated_at = excluded.updated_at`).run(accountId, shop, method, encrypt(credentials), now());
      });
    },
    updateShopifyCredentials(accountId, credentials) {
      q('UPDATE shopify_connections SET credentials = ?, updated_at = ? WHERE account_id = ? AND connected = 1').run(
        encrypt(credentials),
        now(),
        accountId,
      );
    },
    // Returns whether this problem is new.
    setShopifyProblem(accountId, problem) {
      return (
        q('UPDATE shopify_connections SET problem = ? WHERE account_id = ? AND problem IS NOT ?').run(problem, accountId, problem).changes >
        0
      );
    },
    disconnectShopify(accountId, problem = null) {
      q('UPDATE shopify_connections SET connected = 0, credentials = NULL, problem = ?, updated_at = ? WHERE account_id = ?').run(
        problem,
        now(),
        accountId,
      );
    },
    forgetShopify(accountId) {
      q('DELETE FROM shopify_connections WHERE account_id = ?').run(accountId);
    },
    accountsForShop: (shop) =>
      q('SELECT a.*, c.connected FROM accounts a JOIN shopify_connections c ON c.account_id = a.id WHERE c.shop = ?')
        .all(String(shop))
        .map(parse),

    // ---- WhatsApp --------------------------------------------------------------

    rememberWhatsApp(accountId, { wamid, waId, userId }) {
      q(`
        INSERT INTO whatsapp_routes (wamid, account_id, wa_id, user_id, created_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (wamid) DO UPDATE SET wa_id = COALESCE(excluded.wa_id, wa_id), user_id = COALESCE(excluded.user_id, user_id)`).run(
        wamid,
        accountId,
        waId ?? null,
        userId ?? null,
        now(),
      );
    },
    accountIdForWhatsApp: (wamid) => q('SELECT account_id FROM whatsapp_routes WHERE wamid = ?').get(wamid)?.account_id,
    // The stores that wrote to this person lately.
    accountIdsWritingTo: ({ waId, userId }) =>
      q("SELECT DISTINCT account_id FROM whatsapp_routes WHERE (wa_id = ? OR user_id = ?) AND created_at > datetime('now', '-30 days')")
        .all(waId ?? null, userId ?? null)
        .map((row) => row.account_id),

    // ---- limits and tidying up ---------------------------------------------------

    // Counts one message and returns how many this account has sent today.
    countMessage: (accountId) =>
      q(`
        INSERT INTO messages_per_day (account_id, day, sent) VALUES (?, date('now'), 1)
        ON CONFLICT (account_id, day) DO UPDATE SET sent = sent + 1 RETURNING sent`).get(accountId).sent,

    tidy() {
      q('DELETE FROM sessions WHERE expires_at <= ?').run(now());
      q('DELETE FROM one_time_tokens WHERE expires_at <= ?').run(now());
      q("DELETE FROM messages_per_day WHERE day < date('now', '-7 days')").run();
      q("DELETE FROM whatsapp_routes WHERE created_at < datetime('now', '-180 days')").run();
    },
  };
  return accounts;
}
