import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// A store's own database: one file per account. The shared list of accounts is in accounts.js.
// Each entry runs once, in order. Append new migrations; never edit old ones.
export const MIGRATIONS = [
  `
  CREATE TABLE suppliers (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT,
    dispatch_method TEXT NOT NULL DEFAULT 'email' CHECK (dispatch_method IN ('email', 'webhook', 'manual')),
    webhook_url TEXT,
    api_key TEXT NOT NULL UNIQUE,
    rating REAL NOT NULL DEFAULT 4 CHECK (rating BETWEEN 1 AND 5),
    active INTEGER NOT NULL DEFAULT 1,
    notes TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- What a supplier can supply: one row per (supplier, store SKU).
  CREATE TABLE supplier_products (
    id INTEGER PRIMARY KEY,
    supplier_id INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
    sku TEXT NOT NULL,
    supplier_sku TEXT,
    cost REAL NOT NULL CHECK (cost >= 0),
    shipping_cost REAL NOT NULL DEFAULT 0 CHECK (shipping_cost >= 0),
    shipping_days INTEGER NOT NULL DEFAULT 7 CHECK (shipping_days >= 0),
    stock INTEGER,
    ships_to TEXT NOT NULL DEFAULT '*',
    active INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (supplier_id, sku)
  );
  CREATE INDEX supplier_products_sku ON supplier_products (sku);

  CREATE TABLE orders (
    id INTEGER PRIMARY KEY,
    shopify_order_id TEXT NOT NULL UNIQUE,
    name TEXT,
    email TEXT,
    currency TEXT,
    total_price REAL NOT NULL DEFAULT 0,
    financial_status TEXT,
    country_code TEXT,
    shipping_address TEXT,
    note TEXT,
    status TEXT NOT NULL DEFAULT 'received',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX orders_status ON orders (status);

  CREATE TABLE order_items (
    id INTEGER PRIMARY KEY,
    order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    shopify_line_item_id TEXT NOT NULL,
    sku TEXT,
    title TEXT,
    variant_title TEXT,
    quantity INTEGER NOT NULL,
    price REAL NOT NULL DEFAULT 0,
    UNIQUE (order_id, shopify_line_item_id)
  );

  -- A purchase order sent to one supplier for some (or all) items of a customer order.
  CREATE TABLE supplier_orders (
    id INTEGER PRIMARY KEY,
    order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
    status TEXT NOT NULL DEFAULT 'pending',
    items_cost REAL NOT NULL DEFAULT 0,
    shipping_cost REAL NOT NULL DEFAULT 0,
    dispatch_attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    status_reason TEXT,
    sent_at TEXT,
    accepted_at TEXT,
    shipped_at TEXT,
    tracking_company TEXT,
    tracking_number TEXT,
    tracking_url TEXT,
    shopify_fulfillment_id TEXT,
    fulfillment_synced INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX supplier_orders_order ON supplier_orders (order_id);
  CREATE INDEX supplier_orders_status ON supplier_orders (status);

  CREATE TABLE supplier_order_items (
    supplier_order_id INTEGER NOT NULL REFERENCES supplier_orders(id) ON DELETE CASCADE,
    order_item_id INTEGER NOT NULL REFERENCES order_items(id) ON DELETE CASCADE,
    supplier_sku TEXT,
    quantity INTEGER NOT NULL,
    unit_cost REAL NOT NULL DEFAULT 0,
    PRIMARY KEY (supplier_order_id, order_item_id)
  );

  CREATE TABLE events (
    id INTEGER PRIMARY KEY,
    order_id INTEGER REFERENCES orders(id) ON DELETE CASCADE,
    supplier_order_id INTEGER REFERENCES supplier_orders(id) ON DELETE CASCADE,
    level TEXT NOT NULL DEFAULT 'info',
    message TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX events_order ON events (order_id);

  CREATE TABLE webhook_deliveries (
    webhook_id TEXT PRIMARY KEY,
    topic TEXT,
    received_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Shopify inventory item per store SKU, and the quantity last published for it.
  CREATE TABLE inventory_sync (
    sku TEXT PRIMARY KEY,
    inventory_item_id TEXT,
    last_quantity INTEGER,
    synced_at TEXT
  );
  `,
  `
  -- Suppliers now quote per order, so a price list entry no longer needs a cost.
  CREATE TABLE supplier_products_new (
    id INTEGER PRIMARY KEY,
    supplier_id INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
    sku TEXT NOT NULL,
    supplier_sku TEXT,
    cost REAL CHECK (cost >= 0),
    shipping_cost REAL NOT NULL DEFAULT 0 CHECK (shipping_cost >= 0),
    shipping_days INTEGER NOT NULL DEFAULT 7 CHECK (shipping_days >= 0),
    stock INTEGER,
    ships_to TEXT NOT NULL DEFAULT '*',
    active INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (supplier_id, sku)
  );
  INSERT INTO supplier_products_new
    SELECT id, supplier_id, sku, supplier_sku, cost, shipping_cost, shipping_days, stock, ships_to, active, updated_at
    FROM supplier_products;
  DROP TABLE supplier_products;
  ALTER TABLE supplier_products_new RENAME TO supplier_products;
  CREATE INDEX supplier_products_sku ON supplier_products (sku);

  -- A price request sent to one supplier for the items of an order they can supply, and their answer.
  CREATE TABLE quotes (
    id INTEGER PRIMARY KEY,
    order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
    status TEXT NOT NULL DEFAULT 'pending',
    shipping_cost REAL,
    delivery_days INTEGER,
    note TEXT,
    send_attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    requested_at TEXT,
    answered_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX quotes_order ON quotes (order_id);
  CREATE INDEX quotes_status ON quotes (status);

  -- unit_price stays NULL for items the supplier did not quote.
  CREATE TABLE quote_items (
    quote_id INTEGER NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
    order_item_id INTEGER NOT NULL REFERENCES order_items(id) ON DELETE CASCADE,
    supplier_sku TEXT,
    unit_price REAL,
    PRIMARY KEY (quote_id, order_item_id)
  );
  `,
  `
  -- WhatsApp joins the ways to reach a supplier. The list of methods is checked in the app (web/admin.js),
  -- so the next one needs no new table.
  CREATE TABLE suppliers_new (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT,
    phone TEXT,
    dispatch_method TEXT NOT NULL DEFAULT 'email',
    webhook_url TEXT,
    api_key TEXT NOT NULL UNIQUE,
    rating REAL NOT NULL DEFAULT 4 CHECK (rating BETWEEN 1 AND 5),
    active INTEGER NOT NULL DEFAULT 1,
    notes TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  INSERT INTO suppliers_new (id, name, email, dispatch_method, webhook_url, api_key, rating, active, notes, created_at)
    SELECT id, name, email, dispatch_method, webhook_url, api_key, rating, active, notes, created_at FROM suppliers;
  DROP TABLE suppliers;
  ALTER TABLE suppliers_new RENAME TO suppliers;

  -- Every WhatsApp message sent (out) and received (in). wamid is WhatsApp's own id for it.
  CREATE TABLE whatsapp_messages (
    id INTEGER PRIMARY KEY,
    wamid TEXT UNIQUE,
    direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
    kind TEXT NOT NULL,
    supplier_id INTEGER REFERENCES suppliers(id) ON DELETE CASCADE,
    order_id INTEGER REFERENCES orders(id) ON DELETE CASCADE,
    quote_id INTEGER REFERENCES quotes(id) ON DELETE CASCADE,
    supplier_order_id INTEGER REFERENCES supplier_orders(id) ON DELETE CASCADE,
    status TEXT NOT NULL,
    error TEXT,
    unsure INTEGER NOT NULL DEFAULT 0, -- received, but it could be about another open order
    wa_id TEXT,                        -- the other side's number without "+", if WhatsApp shares it
    user_id TEXT,                      -- the other side's WhatsApp user id
    sender TEXT,                       -- who wrote, when it is none of our suppliers
    body TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX whatsapp_messages_order ON whatsapp_messages (order_id);
  CREATE INDEX whatsapp_messages_supplier ON whatsapp_messages (supplier_id);
  `,
  `
  -- Set when Shopify asked us to forget the customer of this order.
  ALTER TABLE orders ADD COLUMN redacted INTEGER NOT NULL DEFAULT 0;
  `,
];

export function openDatabase(path, migrations = MIGRATIONS) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  migrate(db, migrations);
  return db;
}

export function migrate(db, migrations = MIGRATIONS) {
  const { user_version: current } = db.prepare('PRAGMA user_version').get();
  if (current >= migrations.length) return;
  // With foreign keys on, replacing a table would delete every row that refers to it.
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    for (let version = current; version < migrations.length; version++) {
      transaction(db, () => {
        db.exec(migrations[version]);
        const broken = db.prepare('PRAGMA foreign_key_check').all();
        if (broken.length) throw new Error(`Database upgrade ${version + 1} would leave ${broken.length} broken reference(s).`);
        db.exec(`PRAGMA user_version = ${version + 1}`);
      });
    }
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

const openTransactions = new WeakSet();

// Runs fn in a transaction; nested calls join the outer one.
export function transaction(db, fn) {
  if (openTransactions.has(db)) return fn();
  db.exec('BEGIN IMMEDIATE');
  openTransactions.add(db);
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  } finally {
    openTransactions.delete(db);
  }
}
