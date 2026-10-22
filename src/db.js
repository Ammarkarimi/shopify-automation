import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Each entry runs once, in order. Append new migrations; never edit old ones.
const MIGRATIONS = [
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
];

export function openDatabase(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  migrate(db);
  return db;
}

function migrate(db) {
  const { user_version: current } = db.prepare('PRAGMA user_version').get();
  for (let version = current; version < MIGRATIONS.length; version++) {
    transaction(db, () => {
      db.exec(MIGRATIONS[version]);
      db.exec(`PRAGMA user_version = ${version + 1}`);
    });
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
