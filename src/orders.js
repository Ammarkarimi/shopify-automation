import { createHmac, timingSafeEqual } from 'node:crypto';
import { QuoteError, createQuoteDesk } from './quotes.js';
import { planRouting } from './routing.js';
import { ACTIVE_SO_STATUSES, now } from './repo.js';
import { parseShopifyOrder } from './shopify/webhooks.js';

const OPEN_SO_STATUSES = ['pending', 'sent', 'accepted'];
const NO_ADDRESS =
  'Shopify sent this order without a delivery address. If the customer did enter one, your Shopify app has no access to it: request access to protected customer data (name, email, address and phone) in the app.';

/**
 * The order pipeline:
 *   Shopify order -> ask suppliers for prices -> a person chooses one -> send the purchase order ->
 *   supplier accepts / rejects (-> choose again) -> supplier ships -> tracking pushed to Shopify.
 * With SUPPLIER_SELECTION=auto the first two steps are replaced by the routing engine (routing.js).
 */
export function createOrderService({ repo, shopify, dispatcher, mailer, config, logger }) {
  const inFlight = new Map();
  const askForQuotes = config.supplierSelection === 'quotes';

  function event(orderId, message, { level = 'info', supplierOrderId = null } = {}) {
    repo.addEvent({ order_id: orderId, supplier_order_id: supplierOrderId, level, message });
    logger[level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'info'](`[order ${orderId}] ${message}`);
  }

  async function alertAdmin(subject, text) {
    logger.warn(`ALERT: ${subject}`);
    if (!mailer || !config.alertEmail) return;
    try {
      await mailer.sendMail({ to: config.alertEmail, subject: `[${config.storeName}] ${subject}`, text });
    } catch (err) {
      logger.error(`Could not email admin alert: ${err.message}`);
    }
  }

  function portalToken(id, kind = 'supplier-order') {
    return createHmac('sha256', config.appSecret).update(`${kind}:${id}`).digest('hex').slice(0, 40);
  }

  function shouldProcess(order) {
    if (order.status === 'cancelled') return false;
    return config.orders.processUnpaid || order.financial_status === 'paid';
  }

  function buildShipTo(order) {
    const address = order.shipping_address ? JSON.parse(order.shipping_address) : {};
    return {
      name: address.name || [address.first_name, address.last_name].filter(Boolean).join(' '),
      company: address.company || null,
      address1: address.address1 || null,
      address2: address.address2 || null,
      city: address.city || null,
      province: address.province || null,
      province_code: address.province_code || null,
      zip: address.zip || null,
      country: address.country || null,
      country_code: address.country_code || null,
      phone: address.phone || null,
    };
  }

  const quoteDesk = createQuoteDesk({ repo, dispatcher, config, event, buildShipTo, portalToken });

  function buildPurchaseOrder(supplierOrder) {
    const order = repo.getOrder(supplierOrder.order_id);
    const supplier = repo.getSupplier(supplierOrder.supplier_id);
    const items = repo.listSupplierOrderItems(supplierOrder.id);
    return {
      id: supplierOrder.id,
      reference: `${order.name}-${supplierOrder.id}`,
      order_name: order.name,
      currency: order.currency,
      created_at: supplierOrder.created_at,
      store: { name: config.storeName },
      supplier: { id: supplier.id, name: supplier.name },
      ship_to: buildShipTo(order),
      items: items.map((i) => ({
        sku: i.sku,
        supplier_sku: i.supplier_sku || i.sku,
        title: i.title,
        variant_title: i.variant_title,
        quantity: i.quantity,
        unit_cost: i.unit_cost,
      })),
      items_cost: supplierOrder.items_cost,
      shipping_cost: supplierOrder.shipping_cost,
      total_cost: Math.round((supplierOrder.items_cost + supplierOrder.shipping_cost) * 100) / 100,
      note: order.note,
      portal_url: `${config.storeUrl}/supplier/orders/${supplierOrder.id}?token=${portalToken(supplierOrder.id)}`,
      status_api_url: `${config.storeUrl}/api/supplier/orders/${supplierOrder.id}/status`,
    };
  }

  // Order status is derived from where its items are.
  function refreshOrderStatus(orderId) {
    const order = repo.getOrder(orderId);
    if (!order || !shouldProcess(order)) return order;
    const items = repo.listOrderItems(orderId);
    const unassigned = repo.unassignedItems(orderId);
    const supplierOrders = repo.listSupplierOrdersForOrder(orderId).filter((so) => ACTIVE_SO_STATUSES.includes(so.status));
    let status;
    if (items.length === 0) status = 'needs_attention';
    else if (unassigned.length > 0) status = askForQuotes ? quoteDesk.status(orderId) : 'needs_attention';
    else if (supplierOrders.every((so) => so.status === 'shipped')) status = 'fulfilled';
    else if (supplierOrders.some((so) => so.status === 'shipped')) status = 'partially_fulfilled';
    else status = 'processing';
    if (status !== order.status) repo.setOrderStatus(orderId, status);
    return repo.getOrder(orderId);
  }

  // Refresh the status and tell the admin when the order starts waiting for them.
  async function settle(orderId) {
    const before = repo.getOrder(orderId).status;
    const order = refreshOrderStatus(orderId);
    if (!askForQuotes || order.status === before) return order;
    const url = `${config.publicUrl}/admin/orders/${orderId}`;
    if (order.status === 'choose_supplier') {
      event(orderId, 'Prices are in. Choose a supplier.');
      await alertAdmin(
        `Choose a supplier for order ${order.name}`,
        `Prices for order ${order.name}:\n\n${quoteDesk.summary(orderId)}\n\nCompare and choose: ${url}`,
      );
    } else if (order.status === 'needs_attention') {
      event(orderId, 'No supplier has offered a price for at least one product.', { level: 'warn' });
      await alertAdmin(
        `Order ${order.name} needs attention`,
        `No supplier has offered a price for at least one product of order ${order.name}.\n\nOpen ${url} to see who was asked, ask again, or assign a supplier.`,
      );
    }
    return order;
  }

  // Callers must hold the order lock (see withOrderLock); the same goes for every helper below.
  async function routeOrder(orderId, { forceSupplierId } = {}) {
    const order = repo.getOrder(orderId);
    if (!order || !shouldProcess(order)) return order;

    const items = repo.unassignedItems(orderId);
    if (items.length === 0) return refreshOrderStatus(orderId);

    if (askForQuotes && !forceSupplierId) {
      await quoteDesk.requestQuotes(orderId);
      return settle(orderId);
    }

    const supplierRows = repo.listSuppliers();
    const suppliers = new Map(supplierRows.map((s) => [s.id, s]));
    let offers = repo.listOffersForSkus([...new Set(items.map((i) => i.sku).filter(Boolean))]);
    let excluded = repo.excludedSuppliersByItem(orderId);

    if (forceSupplierId) {
      // A manual choice from the dashboard overrides scores, stock, exclusions and missing price lists.
      const supplier = suppliers.get(forceSupplierId);
      if (!supplier) throw new Error(`Supplier ${forceSupplierId} not found.`);
      suppliers.set(forceSupplierId, { ...supplier, active: 1 });
      const quotes = repo.listQuotesForOrder(orderId).filter((quote) => quote.supplier_id === forceSupplierId && quote.status === 'quoted');
      offers = items.map((item) => {
        const offer = offers.find((o) => o.supplier_id === forceSupplierId && o.sku === item.sku);
        // What they quoted for this order beats the price list.
        const quote = quotes.find((qu) => qu.items.some((line) => line.order_item_id === item.id && line.unit_price !== null));
        return {
          supplier_sku: null,
          shipping_cost: 0,
          shipping_days: 0,
          ...offer,
          cost: offer?.cost ?? 0,
          ...(quote && {
            cost: quote.items.find((line) => line.order_item_id === item.id).unit_price,
            shipping_cost: quote.shipping_cost || 0,
            shipping_days: quote.delivery_days ?? 0,
          }),
          supplier_id: forceSupplierId,
          sku: item.sku,
          active: 1,
          stock: null,
          ships_to: '*',
        };
      });
      excluded = new Map();
    }

    const plan = planRouting({
      items,
      offers,
      suppliers,
      countryCode: order.country_code,
      excluded,
      weights: config.routing.weights,
    });

    const created = repo.transaction(() =>
      plan.groups.map((group) => {
        for (const line of group.lines) repo.reserveStock(group.supplierId, line.sku, line.quantity);
        return repo.createSupplierOrder({
          order_id: orderId,
          supplier_id: group.supplierId,
          items_cost: group.itemsCost,
          shipping_cost: group.shippingCost,
          items: group.lines.map((line) => ({
            order_item_id: line.orderItemId,
            supplier_sku: line.supplierSku,
            quantity: line.quantity,
            unit_cost: line.unitCost,
          })),
        });
      }),
    );

    if (created.length) event(orderId, plan.summary);
    for (const { item, reason } of plan.unroutable) {
      event(orderId, `Cannot route ${item.quantity} x ${item.sku || item.title}: ${reason}.`, { level: 'warn' });
    }
    if (plan.unroutable.length) {
      await alertAdmin(
        `Order ${order.name} needs attention`,
        `Some items of order ${order.name} could not be sent to any supplier:\n\n${plan.unroutable
          .map(({ item, reason }) => `- ${item.quantity} x ${item.sku || item.title}: ${reason}`)
          .join('\n')}\n\nOpen ${config.publicUrl}/admin/orders/${orderId} to assign a supplier.`,
      );
    }

    for (const supplierOrder of created) await dispatch(supplierOrder.id);
    return refreshOrderStatus(orderId);
  }

  async function dispatch(supplierOrderId) {
    const supplierOrder = repo.getSupplierOrder(supplierOrderId);
    if (supplierOrder.status !== 'pending') return supplierOrder;
    const supplier = repo.getSupplier(supplierOrder.supplier_id);
    const attempts = supplierOrder.dispatch_attempts + 1;
    try {
      await dispatcher.sendPurchaseOrder(supplier, buildPurchaseOrder(supplierOrder));
      repo.updateSupplierOrder(supplierOrderId, { status: 'sent', sent_at: now(), dispatch_attempts: attempts, last_error: null });
      const how = {
        whatsapp: `sent on WhatsApp to ${supplier.phone}`,
        email: `emailed to ${supplier.email}`,
        webhook: 'sent to supplier API',
        manual: 'ready for you to place manually',
      };
      event(supplierOrder.order_id, `Purchase order #${supplierOrderId} ${how[supplier.dispatch_method]} (${supplier.name}).`, {
        supplierOrderId,
      });
    } catch (err) {
      await dispatchFailed(supplierOrder, attempts, err.message);
    }
    return repo.getSupplierOrder(supplierOrderId);
  }

  // Leaves the purchase order pending, so it is sent again, until it has failed too often.
  async function dispatchFailed({ id, order_id: orderId, supplier_id: supplierId }, attempts, reason) {
    repo.updateSupplierOrder(id, { status: 'pending', dispatch_attempts: attempts, last_error: reason });
    const { name } = repo.getSupplier(supplierId);
    event(orderId, `Sending purchase order #${id} to ${name} failed (attempt ${attempts}): ${reason}`, {
      level: 'warn',
      supplierOrderId: id,
    });
    if (attempts >= config.jobs.maxDispatchAttempts) {
      await releaseAndReroute(id, 'failed', `could not be delivered after ${attempts} attempts`);
    }
  }

  // Take the items back from a supplier and give them to the next best one.
  // Failed suppliers are excluded for those items, so repeated rerouting always terminates.
  async function releaseAndReroute(supplierOrderId, status, reason, { notifySupplier = false } = {}) {
    const supplierOrder = repo.getSupplierOrder(supplierOrderId);
    const supplier = repo.getSupplier(supplierOrder.supplier_id);
    repo.updateSupplierOrder(supplierOrderId, { status, status_reason: reason });
    const next = askForQuotes ? 'Choose another supplier.' : 'Rerouting.';
    event(supplierOrder.order_id, `Purchase order #${supplierOrderId} (${supplier.name}) ${status}: ${reason}. ${next}`, {
      level: 'warn',
      supplierOrderId,
    });
    if (notifySupplier) await notifyCancellation(supplierOrder, supplier, reason);
    return routeOrder(supplierOrder.order_id);
  }

  async function notifyCancellation(supplierOrder, supplier, reason) {
    try {
      await dispatcher.sendCancellation(supplier, buildPurchaseOrder(supplierOrder), reason);
    } catch (err) {
      await cancellationFailed(supplierOrder, supplier, err.message);
    }
  }

  async function cancellationFailed(supplierOrder, supplier, reason) {
    event(supplierOrder.order_id, `Could not tell ${supplier.name} to cancel purchase order #${supplierOrder.id}: ${reason}`, {
      level: 'error',
      supplierOrderId: supplierOrder.id,
    });
    await alertAdmin(
      `Tell ${supplier.name} to cancel purchase order #${supplierOrder.id}`,
      `Automatic cancellation failed (${reason}). Contact ${supplier.name} so they do not ship it.`,
    );
  }

  // Runs fn after any earlier work on the same order, so a webhook, a supplier update and a
  // background job never route the same items twice. Not re-entrant: never nest it.
  async function withOrderLock(orderId, fn) {
    const previous = inFlight.get(orderId) || Promise.resolve();
    const run = previous.catch(() => {}).then(fn);
    inFlight.set(orderId, run);
    try {
      return await run;
    } finally {
      if (inFlight.get(orderId) === run) inFlight.delete(orderId);
    }
  }

  async function syncFulfillment(supplierOrderId) {
    const supplierOrder = repo.getSupplierOrder(supplierOrderId);
    if (supplierOrder.status !== 'shipped' || supplierOrder.fulfillment_synced) return supplierOrder;
    if (!shopify.configured) return supplierOrder;
    const order = repo.getOrder(supplierOrder.order_id);
    try {
      const result = await shopify.createFulfillment({
        shopifyOrderId: order.shopify_order_id,
        lines: repo
          .listSupplierOrderItems(supplierOrderId)
          .map((i) => ({ shopifyLineItemId: i.shopify_line_item_id, quantity: i.quantity })),
        tracking: { company: supplierOrder.tracking_company, number: supplierOrder.tracking_number, url: supplierOrder.tracking_url },
        notifyCustomer: config.shopify.notifyCustomer,
      });
      repo.updateSupplierOrder(supplierOrderId, { fulfillment_synced: 1, shopify_fulfillment_id: result.fulfillmentId });
      event(
        order.id,
        result.alreadyFulfilled
          ? `Items of purchase order #${supplierOrderId} were already fulfilled in Shopify.`
          : `Shopify fulfillment created with tracking ${supplierOrder.tracking_number || '(none)'}; customer notified: ${config.shopify.notifyCustomer ? 'yes' : 'no'}.`,
        { supplierOrderId },
      );
    } catch (err) {
      event(order.id, `Pushing tracking for purchase order #${supplierOrderId} to Shopify failed (will retry): ${err.message}`, {
        level: 'error',
        supplierOrderId,
      });
    }
    return repo.getSupplierOrder(supplierOrderId);
  }

  const service = {
    portalToken,

    verifyPortalToken(id, token, kind) {
      const expected = Buffer.from(portalToken(id, kind));
      const given = Buffer.from(String(token || ''));
      return given.length === expected.length && timingSafeEqual(given, expected);
    },

    buildPurchaseOrder,

    // Store a Shopify order (idempotent; Shopify may deliver the same order several times).
    ingestShopifyOrder(payload) {
      const { order, items } = parseShopifyOrder(payload);
      const result = repo.upsertOrder(order, items);
      if (result.created) {
        event(
          result.order.id,
          `Order ${order.name} received from Shopify (${items.length} line item(s), ${order.financial_status || 'unknown'} payment).`,
        );
        if (!order.shipping_address && items.length) {
          event(result.order.id, NO_ADDRESS, { level: 'warn' });
          alertAdmin(`Order ${order.name} has no delivery address`, `${NO_ADDRESS}\n\n${config.publicUrl}/admin/orders/${result.order.id}`);
        }
      }
      return result;
    },

    processOrder(orderId, options) {
      return withOrderLock(orderId, () => routeOrder(orderId, options));
    },

    // Move every open item to another supplier, or to the given one.
    rerouteOrder(orderId, { supplierId } = {}) {
      return withOrderLock(orderId, async () => {
        const open = repo.listSupplierOrdersForOrder(orderId).filter((so) => OPEN_SO_STATUSES.includes(so.status));
        for (const so of open) {
          repo.updateSupplierOrder(so.id, { status: 'rerouted', status_reason: 'rerouted from dashboard' });
          event(orderId, `Purchase order #${so.id} (${so.supplier_name}) withdrawn from dashboard.`, { supplierOrderId: so.id });
          if (so.status !== 'pending')
            await notifyCancellation(so, repo.getSupplier(so.supplier_id), 'order reassigned to another supplier');
        }
        return routeOrder(orderId, { forceSupplierId: supplierId });
      });
    },

    // ---- quotes --------------------------------------------------------------

    quotes: {
      comparison: quoteDesk.comparison,
      outcome: quoteDesk.outcome,
      isWaiting: quoteDesk.isWaiting,
      buildRequest: quoteDesk.buildQuoteRequest,
    },

    // Takes no order lock: a supplier's system may answer while our request to it, sent under the
    // lock, is still open. Recording an answer is a single synchronous step, so that is safe.
    async answerQuote(quoteId, answer) {
      quoteDesk.answer(quoteId, answer);
      await settle(repo.getQuote(quoteId).order_id);
      return repo.getQuote(quoteId);
    },

    // Send the purchase order to the supplier picked on the dashboard.
    chooseQuote(quoteId, { itemIds } = {}) {
      const { order_id: orderId } = repo.getQuote(quoteId);
      return withOrderLock(orderId, async () => {
        if (!shouldProcess(repo.getOrder(orderId))) throw new QuoteError('This order is cancelled or not paid.');
        const supplierOrder = quoteDesk.choose(orderId, quoteId, itemIds);
        await dispatch(supplierOrder.id);
        await settle(orderId);
        return repo.getSupplierOrder(supplierOrder.id);
      });
    },

    askAgain(quoteId) {
      const { order_id: orderId } = repo.getQuote(quoteId);
      return withOrderLock(orderId, async () => {
        await quoteDesk.askAgain(quoteId);
        await settle(orderId);
        return repo.getQuote(quoteId);
      });
    },

    // ---- WhatsApp (see whatsapp/inbox.js) ------------------------------------

    // WhatsApp accepts a message first and may report later that it could not be delivered.
    messageUndelivered(messageId, reason) {
      const message = repo.getWhatsAppMessage(messageId);
      return withOrderLock(message.order_id, async () => {
        // An old report must not undo a newer attempt.
        if (!repo.isLatestWhatsAppMessage(message)) return;
        if (message.kind === 'quote_request') {
          quoteDesk.undelivered(message.quote_id, reason);
        } else {
          const so = repo.getSupplierOrder(message.supplier_order_id);
          if (message.kind === 'cancellation') await cancellationFailed(so, repo.getSupplier(so.supplier_id), reason);
          else if (so.status === 'sent') await dispatchFailed(so, so.dispatch_attempts, reason);
        }
        await settle(message.order_id);
      });
    },

    // Prices are never read from free text: "3.60 for 10+" or "4.20 no ship" would order at the wrong price.
    async supplierWrote(messageId) {
      const message = repo.getWhatsAppMessage(messageId);
      const order = message.order_id && repo.getOrder(message.order_id);
      const who = message.supplier_id ? repo.getSupplier(message.supplier_id).name : message.sender || 'Someone';
      if (order) event(order.id, `${who} wrote on WhatsApp: “${message.body}”`, { supplierOrderId: message.supplier_order_id });
      const unsure = message.unsure ? ' This supplier has other open orders too, so it may be about one of those.' : '';
      await alertAdmin(
        `${message.supplier_id ? who : 'Someone who is not a supplier'} wrote on WhatsApp${order ? ` (order ${order.name})` : ''}`,
        `${who}:\n\n${message.body}\n\n${
          order
            ? `Open the order to enter their price or answer them: ${config.publicUrl}/admin/orders/${order.id}${unsure}`
            : 'This message could not be linked to an order.'
        }`,
      );
    },

    async cancelShopifyOrder(payload) {
      const existing = repo.getOrderByShopifyId(payload.id);
      if (!existing) return null;
      return withOrderLock(existing.id, () => cancelOrder(existing.id, payload.cancel_reason));
    },

    supplierUpdate(supplierOrder, update) {
      return withOrderLock(supplierOrder.order_id, () => applySupplierUpdate(supplierOrder, update));
    },

    syncFulfillment(supplierOrderId) {
      const so = repo.getSupplierOrder(supplierOrderId);
      return withOrderLock(so.order_id, () => syncFulfillment(supplierOrderId));
    },

    refreshOrderStatus,

    // ---- background work (see jobs.js) ---------------------------------------

    async processWaitingOrders() {
      for (const order of repo.ordersAwaitingRouting(30)) {
        if (shouldProcess(order)) await service.processOrder(order.id);
      }
    },

    async retryDispatches() {
      for (const so of repo.listSupplierOrdersByStatus('pending')) await withOrderLock(so.order_id, () => dispatch(so.id));
    },

    async retryQuoteRequests() {
      for (const quote of repo.listQuotesByStatus('pending')) {
        await withOrderLock(quote.order_id, async () => {
          await quoteDesk.send(quote.id);
          await settle(quote.order_id);
        });
      }
    },

    // Orders whose remaining suppliers ran out of time move on to "choose a supplier".
    async closeQuoteDeadlines() {
      for (const order of repo.listOrders({ status: 'awaiting_quotes', limit: 10_000 })) {
        await withOrderLock(order.id, () => settle(order.id));
      }
    },

    async retryFulfillmentSync() {
      for (const so of repo.unsyncedFulfillments()) await service.syncFulfillment(so.id);
    },

    async expireUnansweredSupplierOrders() {
      const hours = config.jobs.supplierAckTimeoutHours;
      if (!hours) return;
      for (const so of repo.staleSentSupplierOrders(hours)) {
        // Orders you place by hand are yours to chase; only automated suppliers time out.
        if (repo.getSupplier(so.supplier_id).dispatch_method === 'manual') continue;
        await withOrderLock(so.order_id, async () => {
          if (repo.getSupplierOrder(so.id).status !== 'sent') return;
          await releaseAndReroute(so.id, 'expired', `no response within ${hours} hours`, { notifySupplier: true });
        });
      }
    },
  };

  async function cancelOrder(orderId, cancelReason) {
    const order = repo.getOrder(orderId);
    if (order.status === 'cancelled') return order;
    repo.setOrderStatus(order.id, 'cancelled');
    event(order.id, `Order cancelled in Shopify${cancelReason ? ` (${cancelReason})` : ''}.`, { level: 'warn' });
    for (const quote of repo.listQuotesForOrder(order.id)) {
      if (['pending', 'requested'].includes(quote.status)) repo.updateQuote(quote.id, { status: 'cancelled' });
    }
    for (const so of repo.listSupplierOrdersForOrder(order.id)) {
      if (OPEN_SO_STATUSES.includes(so.status)) {
        repo.updateSupplierOrder(so.id, { status: 'cancelled', status_reason: 'customer order cancelled' });
        if (so.status !== 'pending') await notifyCancellation(so, repo.getSupplier(so.supplier_id), 'the customer cancelled the order');
      } else if (so.status === 'shipped') {
        event(order.id, `Purchase order #${so.id} was already shipped by ${so.supplier_name}; arrange a return.`, { level: 'warn' });
      }
    }
    return repo.getOrder(order.id);
  }

  /**
   * A supplier reports progress on a purchase order.
   * @param {object} supplierOrder
   * @param {{status:'accepted'|'rejected'|'shipped', reason?:string, tracking_number?:string, tracking_company?:string, tracking_url?:string}} update
   */
  async function applySupplierUpdate(supplierOrder, update) {
    const { id, order_id: orderId } = supplierOrder;
    const supplier = repo.getSupplier(supplierOrder.supplier_id);
    const current = repo.getSupplierOrder(id);

    if (update.status === 'accepted') {
      if (!['sent', 'pending'].includes(current.status))
        throw new UpdateError(`Purchase order is ${current.status}; it can no longer be accepted.`);
      repo.updateSupplierOrder(id, { status: 'accepted', accepted_at: now() });
      event(orderId, `${supplier.name} accepted purchase order #${id}.`, { supplierOrderId: id });
      refreshOrderStatus(orderId);
      return repo.getSupplierOrder(id);
    }

    if (update.status === 'rejected') {
      if (!OPEN_SO_STATUSES.includes(current.status))
        throw new UpdateError(`Purchase order is ${current.status}; it can no longer be rejected.`);
      await releaseAndReroute(id, 'rejected', `rejected by ${supplier.name}${update.reason ? ` – ${update.reason}` : ''}`);
      return repo.getSupplierOrder(id);
    }

    if (update.status === 'shipped') {
      if (!OPEN_SO_STATUSES.includes(current.status) && current.status !== 'shipped') {
        throw new UpdateError(`Purchase order is ${current.status}; do not ship it.`);
      }
      repo.updateSupplierOrder(id, {
        status: 'shipped',
        shipped_at: current.shipped_at || now(),
        tracking_number: update.tracking_number || null,
        tracking_company: update.tracking_company || null,
        tracking_url: update.tracking_url || null,
        // A corrected tracking number after the first sync is recorded but not re-sent to Shopify.
        fulfillment_synced: current.status === 'shipped' ? current.fulfillment_synced : 0,
      });
      event(
        orderId,
        `${supplier.name} shipped purchase order #${id}${update.tracking_number ? ` (tracking ${update.tracking_number})` : ''}.`,
        {
          supplierOrderId: id,
        },
      );
      await syncFulfillment(id);
      refreshOrderStatus(orderId);
      return repo.getSupplierOrder(id);
    }

    throw new UpdateError('status must be one of accepted, rejected, shipped.');
  }

  return service;
}

export class UpdateError extends Error {}
