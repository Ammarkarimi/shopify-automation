import { randomBytes } from 'node:crypto';
import { transaction } from './db.js';

// Supplier-order statuses that still hold the items they contain.
export const ACTIVE_SO_STATUSES = ['pending', 'sent', 'accepted', 'shipped'];
// Statuses after which that supplier must not be offered the same items again.
export const EXCLUDING_SO_STATUSES = ['rejected', 'failed', 'expired', 'rerouted'];
// Statuses that count as "we bought from them".
const BOUGHT_SO_STATUSES = ['sent', 'accepted', 'shipped'];
// Statuses that count against a supplier's reliability.
export const BAD_SO_STATUSES = ['rejected', 'failed', 'expired'];
// Weight of the manual rating while a supplier has little history, in "virtual orders".
const RATING_PRIOR_WEIGHT = 5;

const placeholders = (list) => list.map(() => '?').join(', ');
export const now = () => new Date().toISOString().replace('T', ' ').slice(0, 19);

function newApiKey() {
  return `sup_${randomBytes(24).toString('hex')}`;
}

export function createRepo(db) {
  const q = (sql) => db.prepare(sql);

  function update(table, allowed, id, fields) {
    const cols = Object.keys(fields).filter((key) => allowed.includes(key));
    if (cols.length === 0) return;
    const sets = cols.map((col) => `${col} = ?`);
    if (['orders', 'supplier_orders'].includes(table)) sets.push('updated_at = ?');
    const values = cols.map((col) => fields[col]);
    if (['orders', 'supplier_orders'].includes(table)) values.push(now());
    q(`UPDATE ${table} SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
  }

  const repo = {
    db,
    transaction: (fn) => transaction(db, fn),

    // ---- suppliers -------------------------------------------------------

    createSupplier({
      name,
      email = null,
      phone = null,
      dispatch_method = 'email',
      webhook_url = null,
      rating = 4,
      notes = null,
      active = 1,
    }) {
      const { lastInsertRowid } = q(
        `INSERT INTO suppliers (name, email, phone, dispatch_method, webhook_url, api_key, rating, notes, active)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(name, email, phone, dispatch_method, webhook_url, newApiKey(), rating, notes, active ? 1 : 0);
      return repo.getSupplier(Number(lastInsertRowid));
    },

    updateSupplier(id, fields) {
      update('suppliers', ['name', 'email', 'phone', 'dispatch_method', 'webhook_url', 'rating', 'notes', 'active'], id, fields);
      return repo.getSupplier(id);
    },

    rotateSupplierKey(id) {
      q('UPDATE suppliers SET api_key = ? WHERE id = ?').run(newApiKey(), id);
      return repo.getSupplier(id);
    },

    getSupplier(id) {
      return q('SELECT * FROM suppliers WHERE id = ?').get(id);
    },

    findSupplierByPhone(phone) {
      return q('SELECT * FROM suppliers WHERE phone = ? ORDER BY active DESC, id LIMIT 1').get(phone);
    },

    getSupplierByApiKey(apiKey) {
      return q('SELECT * FROM suppliers WHERE api_key = ?').get(apiKey);
    },

    // Suppliers with order history and a reliability score between 0 and 1.
    listSuppliers() {
      const rows = q(`
        SELECT s.*,
          (SELECT COUNT(*) FROM supplier_products p WHERE p.supplier_id = s.id) AS offer_count,
          (SELECT COUNT(*) FROM supplier_orders o WHERE o.supplier_id = s.id AND o.status = 'shipped') AS shipped_count,
          (SELECT COUNT(*) FROM supplier_orders o WHERE o.supplier_id = s.id AND o.status IN (${placeholders(BAD_SO_STATUSES)})) AS failed_count,
          (SELECT COUNT(*) FROM supplier_orders o WHERE o.supplier_id = s.id AND o.status IN ('pending', 'sent', 'accepted')) AS open_count
        FROM suppliers s ORDER BY s.active DESC, s.name`).all(...BAD_SO_STATUSES);
      return rows.map((row) => ({ ...row, reliability: reliability(row) }));
    },

    // ---- supplier products (offers) ----------------------------------------

    upsertOffer(supplierId, offer) {
      q(`
        INSERT INTO supplier_products (supplier_id, sku, supplier_sku, cost, shipping_cost, shipping_days, stock, ships_to, active, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (supplier_id, sku) DO UPDATE SET
          supplier_sku = excluded.supplier_sku, cost = excluded.cost, shipping_cost = excluded.shipping_cost,
          shipping_days = excluded.shipping_days, stock = excluded.stock, ships_to = excluded.ships_to,
          active = excluded.active, updated_at = excluded.updated_at`).run(
        supplierId,
        offer.sku,
        offer.supplier_sku ?? null,
        offer.cost ?? null,
        offer.shipping_cost ?? 0,
        offer.shipping_days ?? 7,
        offer.stock ?? null,
        offer.ships_to || '*',
        offer.active === undefined ? 1 : offer.active ? 1 : 0,
        now(),
      );
    },

    // Partial update from a supplier's inventory feed: only the fields they sent change.
    patchOffer(offerId, fields) {
      const allowed = ['cost', 'shipping_cost', 'shipping_days', 'stock', 'ships_to', 'active'];
      const cols = Object.keys(fields).filter((key) => allowed.includes(key) && fields[key] !== undefined);
      if (cols.length === 0) return;
      q(`UPDATE supplier_products SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(
        ...cols.map((c) => fields[c]),
        now(),
        offerId,
      );
    },

    deleteOffer(supplierId, offerId) {
      q('DELETE FROM supplier_products WHERE id = ? AND supplier_id = ?').run(offerId, supplierId);
    },

    findOffer(supplierId, code) {
      return q('SELECT * FROM supplier_products WHERE supplier_id = ? AND (sku = ? OR supplier_sku = ?) ORDER BY sku = ? DESC LIMIT 1').get(
        supplierId,
        code,
        code,
        code,
      );
    },

    listOffersForSupplier(supplierId) {
      return q('SELECT * FROM supplier_products WHERE supplier_id = ? ORDER BY sku').all(supplierId);
    },

    listOffersForSkus(skus) {
      if (skus.length === 0) return [];
      return q(`SELECT * FROM supplier_products WHERE sku IN (${placeholders(skus)})`).all(...skus);
    },

    listAllOffers() {
      return q(`
        SELECT p.*, s.name AS supplier_name, s.active AS supplier_active
        FROM supplier_products p JOIN suppliers s ON s.id = p.supplier_id
        ORDER BY p.sku, p.cost`).all();
    },

    // Reserve stock locally so back-to-back orders do not oversell before the next supplier feed.
    reserveStock(supplierId, sku, quantity) {
      q('UPDATE supplier_products SET stock = MAX(stock - ?, 0) WHERE supplier_id = ? AND sku = ? AND stock IS NOT NULL').run(
        quantity,
        supplierId,
        sku,
      );
    },

    // ---- orders ------------------------------------------------------------

    // Insert the order, or refresh its payment status if Shopify sends it again.
    upsertOrder(order, items) {
      return repo.transaction(() => {
        const existing = repo.getOrderByShopifyId(order.shopify_order_id);
        if (existing) {
          // Shopify can deliver "created, not paid yet" after "paid".
          const paid = existing.financial_status === 'paid' && order.financial_status === 'pending';
          const fields = [...(paid ? [] : ['financial_status']), 'email', 'shipping_address', 'country_code', 'note'];
          if (!existing.redacted) update('orders', fields, existing.id, order);
          return { order: repo.getOrder(existing.id), created: false };
        }
        const { lastInsertRowid } = q(`
          INSERT INTO orders (shopify_order_id, name, email, currency, total_price, financial_status, country_code, shipping_address, note)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          order.shopify_order_id,
          order.name,
          order.email,
          order.currency,
          order.total_price,
          order.financial_status,
          order.country_code,
          order.shipping_address,
          order.note,
        );
        const orderId = Number(lastInsertRowid);
        const insertItem = q(`
          INSERT INTO order_items (order_id, shopify_line_item_id, sku, title, variant_title, quantity, price)
          VALUES (?, ?, ?, ?, ?, ?, ?)`);
        for (const item of items) {
          insertItem.run(orderId, item.shopify_line_item_id, item.sku, item.title, item.variant_title, item.quantity, item.price);
        }
        return { order: repo.getOrder(orderId), created: true };
      });
    },

    // Forgets who the customer was, but keeps what was sold and what it cost. Without ids: every order.
    redactOrders(shopifyOrderIds) {
      return repo.transaction(() => {
        const ids = shopifyOrderIds
          ? shopifyOrderIds.map((id) => repo.getOrderByShopifyId(id)?.id).filter(Boolean)
          : q('SELECT id FROM orders')
              .all()
              .map((row) => row.id);
        for (const id of ids) {
          q('UPDATE orders SET email = NULL, shipping_address = NULL, note = NULL, redacted = 1 WHERE id = ?').run(id);
          q("UPDATE whatsapp_messages SET body = '[removed]', sender = NULL WHERE order_id = ?").run(id);
          q("UPDATE events SET message = '[message removed]' WHERE order_id = ? AND message LIKE '% wrote on WhatsApp: %'").run(id);
        }
        return ids.length;
      });
    },

    getOrder(id) {
      return q('SELECT * FROM orders WHERE id = ?').get(id);
    },

    getOrderByShopifyId(shopifyOrderId) {
      return q('SELECT * FROM orders WHERE shopify_order_id = ?').get(String(shopifyOrderId));
    },

    listOrders({ status, limit = 100 } = {}) {
      const where = status ? 'WHERE status = ?' : '';
      const args = status ? [status, limit] : [limit];
      return q(`SELECT * FROM orders ${where} ORDER BY id DESC LIMIT ?`).all(...args);
    },

    setOrderStatus(id, status) {
      update('orders', ['status'], id, { status });
    },

    listOrderItems(orderId) {
      return q('SELECT * FROM order_items WHERE order_id = ? ORDER BY id').all(orderId);
    },

    // Items not currently held by any live purchase order.
    unassignedItems(orderId) {
      return q(`
        SELECT i.* FROM order_items i
        WHERE i.order_id = ? AND NOT EXISTS (
          SELECT 1 FROM supplier_order_items si JOIN supplier_orders so ON so.id = si.supplier_order_id
          WHERE si.order_item_id = i.id AND so.status IN (${placeholders(ACTIVE_SO_STATUSES)}))
        ORDER BY i.id`).all(orderId, ...ACTIVE_SO_STATUSES);
    },

    // order item id -> Set of supplier ids that already turned these items down or lost them.
    excludedSuppliersByItem(orderId) {
      const rows = q(`
        SELECT si.order_item_id, so.supplier_id FROM supplier_order_items si
        JOIN supplier_orders so ON so.id = si.supplier_order_id
        WHERE so.order_id = ? AND so.status IN (${placeholders(EXCLUDING_SO_STATUSES)})`).all(orderId, ...EXCLUDING_SO_STATUSES);
      const map = new Map();
      for (const row of rows) {
        if (!map.has(row.order_item_id)) map.set(row.order_item_id, new Set());
        map.get(row.order_item_id).add(row.supplier_id);
      }
      return map;
    },

    ordersAwaitingRouting(olderThanSeconds) {
      return q(`SELECT * FROM orders WHERE status = 'received' AND created_at <= datetime('now', ?) ORDER BY id`).all(
        `-${olderThanSeconds} seconds`,
      );
    },

    // ---- supplier orders ---------------------------------------------------

    createSupplierOrder({ order_id, supplier_id, items_cost, shipping_cost, items }) {
      return repo.transaction(() => {
        const { lastInsertRowid } = q(
          'INSERT INTO supplier_orders (order_id, supplier_id, items_cost, shipping_cost) VALUES (?, ?, ?, ?)',
        ).run(order_id, supplier_id, items_cost, shipping_cost);
        const id = Number(lastInsertRowid);
        const insertItem = q(
          'INSERT INTO supplier_order_items (supplier_order_id, order_item_id, supplier_sku, quantity, unit_cost) VALUES (?, ?, ?, ?, ?)',
        );
        for (const item of items) insertItem.run(id, item.order_item_id, item.supplier_sku, item.quantity, item.unit_cost);
        return repo.getSupplierOrder(id);
      });
    },

    getSupplierOrder(id) {
      return q('SELECT * FROM supplier_orders WHERE id = ?').get(id);
    },

    updateSupplierOrder(id, fields) {
      update(
        'supplier_orders',
        [
          'status',
          'status_reason',
          'dispatch_attempts',
          'last_error',
          'sent_at',
          'accepted_at',
          'shipped_at',
          'tracking_company',
          'tracking_number',
          'tracking_url',
          'shopify_fulfillment_id',
          'fulfillment_synced',
        ],
        id,
        fields,
      );
      return repo.getSupplierOrder(id);
    },

    // ---- quotes ------------------------------------------------------------

    createQuote({ order_id, supplier_id, items }) {
      return repo.transaction(() => {
        const { lastInsertRowid } = q('INSERT INTO quotes (order_id, supplier_id) VALUES (?, ?)').run(order_id, supplier_id);
        const id = Number(lastInsertRowid);
        const insertItem = q('INSERT INTO quote_items (quote_id, order_item_id, supplier_sku) VALUES (?, ?, ?)');
        for (const item of items) insertItem.run(id, item.order_item_id, item.supplier_sku);
        return repo.getQuote(id);
      });
    },

    getQuote(id) {
      return q('SELECT * FROM quotes WHERE id = ?').get(id);
    },

    updateQuote(id, fields) {
      update(
        'quotes',
        ['status', 'shipping_cost', 'delivery_days', 'note', 'send_attempts', 'last_error', 'requested_at', 'answered_at'],
        id,
        fields,
      );
      return repo.getQuote(id);
    },

    setQuotePrice(quoteId, orderItemId, unitPrice) {
      q('UPDATE quote_items SET unit_price = ? WHERE quote_id = ? AND order_item_id = ?').run(unitPrice, quoteId, orderItemId);
    },

    listQuoteItems(quoteId) {
      return q(`
        SELECT qi.*, i.sku, i.title, i.variant_title, i.quantity FROM quote_items qi
        JOIN order_items i ON i.id = qi.order_item_id WHERE qi.quote_id = ? ORDER BY i.id`).all(quoteId);
    },

    // Quotes of an order, each with its items.
    listQuotesForOrder(orderId) {
      return q(`
        SELECT qu.*, s.name AS supplier_name, s.dispatch_method, s.phone AS supplier_phone FROM quotes qu
        JOIN suppliers s ON s.id = qu.supplier_id WHERE qu.order_id = ? ORDER BY qu.id`)
        .all(orderId)
        .map((quote) => ({ ...quote, items: repo.listQuoteItems(quote.id) }));
    },

    listQuotesForSupplier(supplierId, statuses) {
      return q(`SELECT * FROM quotes WHERE supplier_id = ? AND status IN (${placeholders(statuses)}) ORDER BY id`).all(
        supplierId,
        ...statuses,
      );
    },

    listQuotesByStatus(status) {
      return q('SELECT * FROM quotes WHERE status = ? ORDER BY id').all(status);
    },

    // supplier id -> how many other orders we bought any of these SKUs from them, and when last.
    purchaseHistory(skus, excludeOrderId = 0) {
      if (skus.length === 0) return new Map();
      const rows = q(`
        SELECT so.supplier_id, COUNT(DISTINCT so.order_id) AS times, MAX(so.created_at) AS last_at
        FROM supplier_order_items si
        JOIN supplier_orders so ON so.id = si.supplier_order_id
        JOIN order_items i ON i.id = si.order_item_id
        WHERE i.sku IN (${placeholders(skus)}) AND so.status IN (${placeholders(BOUGHT_SO_STATUSES)}) AND so.order_id != ?
        GROUP BY so.supplier_id`).all(...skus, ...BOUGHT_SO_STATUSES, excludeOrderId);
      return new Map(rows.map((row) => [row.supplier_id, { times: row.times, lastAt: row.last_at }]));
    },

    // What we paid this supplier per unit the last time we bought the SKU, or null.
    lastPricePaid(supplierId, sku, excludeOrderId = 0) {
      const row = q(`
        SELECT si.unit_cost FROM supplier_order_items si
        JOIN supplier_orders so ON so.id = si.supplier_order_id
        JOIN order_items i ON i.id = si.order_item_id
        WHERE so.supplier_id = ? AND i.sku = ? AND so.status IN (${placeholders(BOUGHT_SO_STATUSES)}) AND so.order_id != ?
        ORDER BY so.id DESC LIMIT 1`).get(supplierId, sku, ...BOUGHT_SO_STATUSES, excludeOrderId);
      return row ? row.unit_cost : null;
    },

    listSupplierOrdersForOrder(orderId) {
      return q(`
        SELECT so.*, s.name AS supplier_name, s.dispatch_method, s.phone AS supplier_phone FROM supplier_orders so
        JOIN suppliers s ON s.id = so.supplier_id WHERE so.order_id = ? ORDER BY so.id`).all(orderId);
    },

    listSupplierOrderItems(supplierOrderId) {
      return q(`
        SELECT si.*, i.sku, i.title, i.variant_title, i.shopify_line_item_id, i.price FROM supplier_order_items si
        JOIN order_items i ON i.id = si.order_item_id WHERE si.supplier_order_id = ? ORDER BY i.id`).all(supplierOrderId);
    },

    listSupplierOrdersForSupplier(supplierId, statuses) {
      return q(`
        SELECT * FROM supplier_orders WHERE supplier_id = ? AND status IN (${placeholders(statuses)}) ORDER BY id`).all(
        supplierId,
        ...statuses,
      );
    },

    listSupplierOrdersByStatus(status) {
      return q('SELECT * FROM supplier_orders WHERE status = ? ORDER BY id').all(status);
    },

    unsyncedFulfillments() {
      return q("SELECT * FROM supplier_orders WHERE status = 'shipped' AND fulfillment_synced = 0 ORDER BY id").all();
    },

    staleSentSupplierOrders(hours) {
      return q("SELECT * FROM supplier_orders WHERE status = 'sent' AND sent_at <= datetime('now', ?) ORDER BY id").all(`-${hours} hours`);
    },

    // supplier id -> reliability between 0 and 1.
    reliabilityBySupplier() {
      return new Map(repo.listSuppliers().map((s) => [s.id, s.reliability]));
    },

    // ---- WhatsApp messages ---------------------------------------------------

    // Returns null when WhatsApp delivers a message we already have.
    addWhatsAppMessage(message) {
      const cols = [
        'wamid',
        'direction',
        'kind',
        'supplier_id',
        'order_id',
        'quote_id',
        'supplier_order_id',
        'status',
        'unsure',
        'wa_id',
        'user_id',
        'sender',
        'body',
      ].filter((col) => message[col] !== undefined && message[col] !== null);
      if (message.wamid && repo.getWhatsAppMessageByWamid(message.wamid)) return null;
      const { lastInsertRowid } = q(`INSERT INTO whatsapp_messages (${cols.join(', ')}) VALUES (${placeholders(cols)})`).run(
        ...cols.map((col) => message[col]),
      );
      return repo.getWhatsAppMessage(Number(lastInsertRowid));
    },

    getWhatsAppMessage(id) {
      return q('SELECT * FROM whatsapp_messages WHERE id = ?').get(id);
    },

    getWhatsAppMessageByWamid(wamid) {
      return q('SELECT * FROM whatsapp_messages WHERE wamid = ?').get(wamid);
    },

    updateWhatsAppMessage(id, fields) {
      update('whatsapp_messages', ['wamid', 'status', 'error', 'wa_id', 'user_id'], id, fields);
    },

    // The last message we sent to this person, by their number or WhatsApp user id.
    lastWhatsAppMessageTo({ waId, userId }) {
      return q(`
        SELECT * FROM whatsapp_messages WHERE direction = 'out' AND status != 'failed' AND (wa_id = ? OR user_id = ?)
        ORDER BY id DESC LIMIT 1`).get(waId ?? null, userId ?? null);
    },

    // Whether a newer message of the same kind was sent about the same quote or purchase order.
    isLatestWhatsAppMessage({ id, kind, quote_id, supplier_order_id }) {
      return !q(`
        SELECT 1 FROM whatsapp_messages
        WHERE direction = 'out' AND id > ? AND kind = ? AND quote_id IS ? AND supplier_order_id IS ?`).get(
        id,
        kind,
        quote_id,
        supplier_order_id,
      );
    },

    listWhatsAppMessages({ orderId, supplierId, direction, limit = 500 }) {
      const where = [
        orderId && ['m.order_id = ?', orderId],
        supplierId && ['m.supplier_id = ?', supplierId],
        direction && ['m.direction = ?', direction],
      ].filter(Boolean);
      return q(`
        SELECT m.*, s.name AS supplier_name, o.name AS order_name FROM whatsapp_messages m
        LEFT JOIN suppliers s ON s.id = m.supplier_id LEFT JOIN orders o ON o.id = m.order_id
        WHERE ${where.map(([sql]) => sql).join(' AND ')} ORDER BY m.id DESC LIMIT ?`).all(...where.map(([, value]) => value), limit);
    },

    // Orders this supplier still has an open price request or purchase order for.
    openOrderIdsForSupplier(supplierId) {
      return q(`
        SELECT qu.order_id FROM quotes qu JOIN orders o ON o.id = qu.order_id
          WHERE qu.supplier_id = ? AND qu.status IN ('requested', 'quoted') AND o.status IN ('awaiting_quotes', 'choose_supplier')
        UNION SELECT order_id FROM supplier_orders WHERE supplier_id = ? AND status IN ('sent', 'accepted')`)
        .all(supplierId, supplierId)
        .map((row) => row.order_id);
    },

    // ---- events & bookkeeping ---------------------------------------------

    addEvent({ order_id = null, supplier_order_id = null, level = 'info', message }) {
      q('INSERT INTO events (order_id, supplier_order_id, level, message) VALUES (?, ?, ?, ?)').run(
        order_id,
        supplier_order_id,
        level,
        message,
      );
    },

    listEvents(orderId) {
      return q('SELECT * FROM events WHERE order_id = ? ORDER BY id').all(orderId);
    },

    // Returns false when this webhook delivery was already seen (Shopify retries deliveries).
    recordWebhook(webhookId, topic) {
      const { changes } = q('INSERT OR IGNORE INTO webhook_deliveries (webhook_id, topic) VALUES (?, ?)').run(webhookId, topic);
      return changes > 0;
    },

    forgetWebhook(webhookId) {
      q('DELETE FROM webhook_deliveries WHERE webhook_id = ?').run(webhookId);
    },

    getInventorySync(sku) {
      return q('SELECT * FROM inventory_sync WHERE sku = ?').get(sku);
    },

    saveInventorySync(sku, { inventory_item_id, last_quantity }) {
      q(`
        INSERT INTO inventory_sync (sku, inventory_item_id, last_quantity, synced_at) VALUES (?, ?, ?, ?)
        ON CONFLICT (sku) DO UPDATE SET inventory_item_id = excluded.inventory_item_id,
          last_quantity = excluded.last_quantity, synced_at = excluded.synced_at`).run(sku, inventory_item_id, last_quantity, now());
    },

    // ---- dashboard -----------------------------------------------------------

    // What a new store still has to add before orders can go out.
    setupCounts() {
      return q(`
        SELECT (SELECT COUNT(*) FROM suppliers) AS suppliers, (SELECT COUNT(*) FROM supplier_products) AS products,
          (SELECT COUNT(*) FROM orders) AS orders`).get();
    },

    stats({ days = 30 } = {}) {
      const since = `-${days} days`;
      const byStatus = Object.fromEntries(
        q('SELECT status, COUNT(*) AS n FROM orders GROUP BY status')
          .all()
          .map((r) => [r.status, r.n]),
      );
      const money = q(`
        SELECT COUNT(*) AS orders, COALESCE(SUM(total_price), 0) AS revenue
        FROM orders WHERE status != 'cancelled' AND created_at >= datetime('now', ?)`).get(since);
      const cost = q(`
        SELECT COALESCE(SUM(so.items_cost + so.shipping_cost), 0) AS cost FROM supplier_orders so
        JOIN orders o ON o.id = so.order_id
        WHERE so.status IN (${placeholders(ACTIVE_SO_STATUSES)}) AND o.status != 'cancelled' AND o.created_at >= datetime('now', ?)`).get(
        ...ACTIVE_SO_STATUSES,
        since,
      );
      return { byStatus, days, orders: money.orders, revenue: money.revenue, cost: cost.cost, profit: money.revenue - cost.cost };
    },
  };

  return repo;
}

// Blend the manual 1-5 rating with real outcomes; history takes over as orders accumulate.
export function reliability({ rating, shipped_count, failed_count }) {
  const prior = (rating - 1) / 4;
  return (shipped_count + prior * RATING_PRIOR_WEIGHT) / (shipped_count + failed_count + RATING_PRIOR_WEIGHT);
}
