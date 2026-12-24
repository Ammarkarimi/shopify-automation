import { ACTIVE_SO_STATUSES, BAD_SO_STATUSES, now } from './repo.js';
import { shipsTo } from './routing.js';

const round = (value) => Math.round(value * 100) / 100;

export class QuoteError extends Error {}

/**
 * Compares supplier quotes for the items of an order that still need a supplier.
 *
 * "Best price" is the lowest total (items + shipping) among quotes that cover every item, so a
 * supplier who left something out never looks cheapest. "Usual" is whoever we bought these
 * products from most often; on a tie, the most recent one.
 *
 * @param {object} input
 * @param {{id:number, quantity:number}[]} input.items
 * @param {object[]} input.quotes      quotes with their items, as repo.listQuotesForOrder returns them
 * @param {Map<number, {times:number, lastAt:string}>} input.history  by supplier id
 */
export function compareQuotes({ items, quotes, history = new Map() }) {
  const rows = quotes
    .map((quote) => {
      const lines = items
        .map((item) => ({ item, line: quote.items.find((l) => l.order_item_id === item.id) }))
        .filter(({ line }) => line)
        .map(({ item, line }) => ({ item, unitPrice: quote.status === 'quoted' ? line.unit_price : null }));
      const priced = lines.filter((l) => l.unitPrice !== null);
      const itemsTotal = round(priced.reduce((sum, l) => sum + l.unitPrice * l.item.quantity, 0));
      return {
        quote,
        lines,
        priced,
        complete: priced.length > 0 && priced.length === items.length,
        itemsTotal,
        total: priced.length ? round(itemsTotal + (quote.shipping_cost || 0)) : null,
        timesBought: history.get(quote.supplier_id)?.times || 0,
        lastBoughtAt: history.get(quote.supplier_id)?.lastAt || null,
      };
    })
    .filter((row) => row.lines.length > 0);

  const complete = rows.filter((row) => row.complete);
  const cheaper = (a, b) => (a.total ?? 0) - (b.total ?? 0) || (a.quote.delivery_days ?? 999) - (b.quote.delivery_days ?? 999);
  const best = [...complete].sort(cheaper)[0] || null;
  const usual =
    rows
      .filter((row) => row.timesBought > 0)
      .sort((a, b) => b.timesBought - a.timesBought || String(b.lastBoughtAt).localeCompare(String(a.lastBoughtAt)))[0] || null;

  // Cheapest unit price per item, which matters when an order is split between suppliers.
  const bestUnitPrice = new Map();
  for (const { item, unitPrice } of rows.flatMap((row) => row.priced)) {
    if (!bestUnitPrice.has(item.id) || unitPrice < bestUnitPrice.get(item.id)) bestUnitPrice.set(item.id, unitPrice);
  }

  const position = (row) => (row.complete ? 0 : row.priced.length ? 1 : row.quote.status === 'declined' ? 3 : 2);
  rows.sort((a, b) => position(a) - position(b) || b.priced.length - a.priced.length || cheaper(a, b));
  return { rows, best, usual, bestUnitPrice };
}

/**
 * Asks suppliers for prices and turns the chosen quote into a purchase order.
 * Every function that changes an order must be called with its order lock held (see orders.js).
 */
export function createQuoteDesk({ repo, dispatcher, config, event, buildShipTo, portalToken }) {
  const reference = (order, quote) => `${order.name}-Q${quote.id}`;

  // Suppliers that were chosen for an item and then declined or never answered: item id -> supplier ids.
  function letDown(orderId) {
    const map = new Map();
    for (const so of repo.listSupplierOrdersForOrder(orderId)) {
      if (!BAD_SO_STATUSES.includes(so.status)) continue;
      for (const line of repo.listSupplierOrderItems(so.id)) {
        if (!map.has(line.order_item_id)) map.set(line.order_item_id, new Set());
        map.get(line.order_item_id).add(so.supplier_id);
      }
    }
    return map;
  }

  function deadline(quote) {
    if (!config.quotes.deadlineHours || !quote.requested_at) return null;
    return new Date(new Date(`${quote.requested_at.replace(' ', 'T')}Z`).getTime() + config.quotes.deadlineHours * 3_600_000);
  }

  function isWaiting(quote) {
    if (quote.status === 'pending') return true;
    const until = deadline(quote);
    return quote.status === 'requested' && (!until || until > new Date());
  }

  // open: can still be answered or chosen. won / lost / cancelled: how it ended.
  function outcome(quote) {
    const order = repo.getOrder(quote.order_id);
    if (order.status === 'cancelled' || quote.status === 'cancelled') return 'cancelled';
    const itemIds = new Set(repo.listQuoteItems(quote.id).map((i) => i.order_item_id));
    const won = repo
      .listSupplierOrdersForOrder(quote.order_id)
      .some(
        (so) =>
          so.supplier_id === quote.supplier_id &&
          ACTIVE_SO_STATUSES.includes(so.status) &&
          repo.listSupplierOrderItems(so.id).some((line) => itemIds.has(line.order_item_id)),
      );
    if (won) return 'won';
    const blocked = letDown(quote.order_id);
    const stillOpen = repo
      .unassignedItems(quote.order_id)
      .some((item) => itemIds.has(item.id) && !blocked.get(item.id)?.has(quote.supplier_id));
    return stillOpen ? 'open' : 'lost';
  }

  // What a supplier sees. The customer's name, phone and email are left out: only the chosen supplier gets those.
  function buildQuoteRequest(quote) {
    const order = repo.getOrder(quote.order_id);
    const supplier = repo.getSupplier(quote.supplier_id);
    const { name, company, phone, ...deliverTo } = buildShipTo(order);
    const until = deadline(quote.requested_at ? quote : { ...quote, requested_at: now() });
    return {
      id: quote.id,
      reference: reference(order, quote),
      store: { name: config.storeName },
      supplier: { id: supplier.id, name: supplier.name },
      currency: order.currency,
      deliver_to: deliverTo,
      items: repo.listQuoteItems(quote.id).map((i) => ({
        order_item_id: i.order_item_id,
        sku: i.sku,
        supplier_sku: i.supplier_sku || i.sku,
        title: i.title,
        variant_title: i.variant_title,
        quantity: i.quantity,
        unit_price: i.unit_price,
      })),
      reply_by: until ? until.toISOString() : null,
      quote_url: `${config.storeUrl}/supplier/quotes/${quote.id}?token=${portalToken(quote.id, 'quote')}`,
      quote_api_url: `${config.storeUrl}/api/supplier/quotes/${quote.id}`,
    };
  }

  async function send(quoteId) {
    const quote = repo.getQuote(quoteId);
    if (quote.status !== 'pending') return;
    if (outcome(quote) !== 'open') {
      repo.updateQuote(quoteId, { status: 'cancelled' });
      return;
    }
    const supplier = repo.getSupplier(quote.supplier_id);
    const attempts = quote.send_attempts + 1;
    try {
      await dispatcher.sendQuoteRequest(supplier, buildQuoteRequest(quote));
      // Their system may already have answered while we were still waiting for its response.
      if (repo.getQuote(quoteId).status !== 'pending') return;
      repo.updateQuote(quoteId, { status: 'requested', requested_at: now(), send_attempts: attempts, last_error: null });
      const how = {
        whatsapp: `Asked ${supplier.name} for a price on WhatsApp (${supplier.phone}).`,
        email: `Asked ${supplier.name} for a price by email (${supplier.email}).`,
        webhook: `Asked ${supplier.name} for a price through their API.`,
        manual: `Ask ${supplier.name} for a price yourself, then enter it on this page.`,
      };
      event(quote.order_id, how[supplier.dispatch_method]);
    } catch (err) {
      if (repo.getQuote(quoteId).status === 'pending') sendFailed(quote, attempts, err.message);
    }
  }

  // Leaves the request pending, so it is sent again, until it has failed too often.
  function sendFailed(quote, attempts, reason) {
    const failed = attempts >= config.jobs.maxDispatchAttempts;
    repo.updateQuote(quote.id, { status: failed ? 'failed' : 'pending', send_attempts: attempts, last_error: reason });
    const { name } = repo.getSupplier(quote.supplier_id);
    event(quote.order_id, `Asking ${name} for a price failed (attempt ${attempts}): ${reason}`, { level: 'warn' });
  }

  // A request that looked sent turned out not to have arrived.
  function undelivered(quoteId, reason) {
    const quote = repo.getQuote(quoteId);
    if (quote.status === 'requested') sendFailed(quote, quote.send_attempts, reason);
  }

  // Ask every supplier that lists an unassigned item, ships there, and was not asked for it yet.
  async function requestQuotes(orderId) {
    const order = repo.getOrder(orderId);
    const items = repo.unassignedItems(orderId);
    const asked = new Set(
      repo.listQuotesForOrder(orderId).flatMap((quote) => quote.items.map((i) => `${quote.supplier_id}:${i.order_item_id}`)),
    );
    const offers = repo.listOffersForSkus([...new Set(items.map((i) => i.sku).filter(Boolean))]);
    const created = repo.transaction(() =>
      repo
        .listSuppliers()
        .filter((supplier) => supplier.active)
        .map((supplier) => ({
          supplier,
          lines: items.flatMap((item) => {
            const offer = offers.find((o) => o.supplier_id === supplier.id && o.sku === item.sku && o.active);
            if (!offer || !shipsTo(offer, order.country_code) || asked.has(`${supplier.id}:${item.id}`)) return [];
            return [{ order_item_id: item.id, supplier_sku: offer.supplier_sku }];
          }),
        }))
        .filter(({ lines }) => lines.length > 0)
        .map(({ supplier, lines }) => {
          for (const line of lines) asked.add(`${supplier.id}:${line.order_item_id}`);
          return repo.createQuote({ order_id: orderId, supplier_id: supplier.id, items: lines });
        }),
    );
    for (const item of items) {
      if ([...asked].some((key) => key.endsWith(`:${item.id}`))) continue;
      const where = order.country_code || 'an unknown country';
      const reason = !item.sku
        ? 'the product has no SKU in Shopify'
        : offers.some((o) => o.sku === item.sku)
          ? `no active supplier ships it to ${where}`
          : `no supplier lists SKU ${item.sku}`;
      event(orderId, `Nobody to ask for ${item.quantity} x ${item.sku || item.title}: ${reason}.`, { level: 'warn' });
    }
    // One slow supplier must not hold up the message to the others.
    await Promise.all(created.map((quote) => send(quote.id)));
    return created.length;
  }

  // Where an order with unassigned items stands: awaiting_quotes, choose_supplier or needs_attention.
  function status(orderId) {
    const quotes = repo.listQuotesForOrder(orderId);
    const blocked = letDown(orderId);
    let waiting = false;
    for (const item of repo.unassignedItems(orderId)) {
      const candidates = quotes.flatMap((quote) => {
        const line = quote.items.find((l) => l.order_item_id === item.id);
        return line && !blocked.get(item.id)?.has(quote.supplier_id) ? [{ quote, line }] : [];
      });
      const itemWaiting = candidates.some(({ quote }) => isWaiting(quote));
      const priced = candidates.some(({ quote, line }) => quote.status === 'quoted' && line.unit_price !== null);
      if (!itemWaiting && !priced) return 'needs_attention';
      waiting ||= itemWaiting;
    }
    return waiting ? 'awaiting_quotes' : 'choose_supplier';
  }

  // Compares quotes for the items that still need a supplier; with { all: true }, for the whole order.
  function comparison(orderId, { all = false } = {}) {
    const items = all ? repo.listOrderItems(orderId) : repo.unassignedItems(orderId);
    const blocked = all ? new Map() : letDown(orderId);
    const quotes = repo.listQuotesForOrder(orderId).map((quote) => ({
      ...quote,
      items: quote.items.filter((line) => !blocked.get(line.order_item_id)?.has(quote.supplier_id)),
    }));
    const skus = [...new Set(items.map((i) => i.sku).filter(Boolean))];
    return { items, ...compareQuotes({ items, quotes, history: repo.purchaseHistory(skus, orderId) }) };
  }

  /**
   * Record a supplier's answer. Suppliers may correct it until someone is chosen.
   * @param {number} quoteId
   * @param {{declined?:boolean, reason?:string, prices?:Map<number, number|null>, shippingCost?:number, deliveryDays?:number|null, note?:string}} answer
   *   prices maps order item ids to unit prices; missing or null means "cannot supply this one"
   */
  function answer(quoteId, { declined, reason, prices = new Map(), shippingCost = 0, deliveryDays = null, note = null }) {
    const quote = repo.getQuote(quoteId);
    const supplier = repo.getSupplier(quote.supplier_id);
    if (outcome(quote) !== 'open') throw new QuoteError('This price request is closed.');
    const items = repo.listQuoteItems(quoteId);

    if (declined) {
      repo.transaction(() => {
        for (const item of items) repo.setQuotePrice(quoteId, item.order_item_id, null);
        repo.updateQuote(quoteId, {
          status: 'declined',
          note: reason || null,
          shipping_cost: null,
          delivery_days: null,
          answered_at: now(),
        });
      });
      event(quote.order_id, `${supplier.name} cannot supply this order${reason ? `: ${reason}` : ''}.`);
      return;
    }

    const given = items.map((item) => ({ item, price: prices.get(item.order_item_id) ?? null }));
    if (given.every(({ price }) => price === null)) throw new QuoteError('Enter a price for at least one product, or decline.');
    for (const { item, price } of given) {
      if (price !== null && !(Number.isFinite(price) && price > 0)) throw new QuoteError(`The price for ${item.title} must be above 0.`);
    }
    if (!(Number.isFinite(shippingCost) && shippingCost >= 0)) throw new QuoteError('Shipping must be 0 or more.');
    if (deliveryDays !== null && !(Number.isInteger(deliveryDays) && deliveryDays >= 0)) {
      throw new QuoteError('Delivery days must be a whole number.');
    }
    repo.transaction(() => {
      for (const { item, price } of given) repo.setQuotePrice(quoteId, item.order_item_id, price);
      repo.updateQuote(quoteId, { status: 'quoted', shipping_cost: shippingCost, delivery_days: deliveryDays, note, answered_at: now() });
    });
    const total = round(given.reduce((sum, { item, price }) => sum + (price || 0) * item.quantity, 0) + shippingCost);
    const missing = given.filter(({ price }) => price === null).length;
    event(
      quote.order_id,
      `${supplier.name} ${quote.status === 'quoted' ? 'changed their quote to' : 'quoted'} ${total.toFixed(2)} in total${
        deliveryDays === null ? '' : `, ${deliveryDays} day(s)`
      }${missing ? ` (without ${missing} of ${items.length} products)` : ''}.`,
    );
  }

  // Create the purchase order for the chosen quote. Returns the supplier order, not yet sent.
  function choose(orderId, quoteId, itemIds) {
    const { rows, best, usual } = comparison(orderId);
    const row = rows.find((r) => r.quote.id === quoteId);
    const lines = (row?.priced || []).filter(({ item }) => !itemIds || itemIds.includes(item.id));
    if (lines.length === 0) throw new QuoteError('This quote has no price for the products that still need a supplier.');
    const { quote } = row;
    const supplierOrder = repo.transaction(() => {
      for (const { item } of lines) repo.reserveStock(quote.supplier_id, item.sku, item.quantity);
      return repo.createSupplierOrder({
        order_id: orderId,
        supplier_id: quote.supplier_id,
        items_cost: round(lines.reduce((sum, { item, unitPrice }) => sum + unitPrice * item.quantity, 0)),
        shipping_cost: quote.shipping_cost || 0,
        items: lines.map(({ item, unitPrice }) => ({
          order_item_id: item.id,
          supplier_sku: quote.items.find((l) => l.order_item_id === item.id).supplier_sku || item.sku,
          quantity: item.quantity,
          unit_cost: unitPrice,
        })),
      });
    });
    const why = [
      row === best && 'best price',
      row === usual && 'usual supplier',
      best &&
        row !== best &&
        row.complete &&
        `${(row.total - best.total).toFixed(2)} more than the best price from ${best.quote.supplier_name}`,
    ].filter(Boolean);
    event(orderId, `You chose ${quote.supplier_name}${why.length ? ` (${why.join(', ')})` : ''}.`, { supplierOrderId: supplierOrder.id });
    return supplierOrder;
  }

  function askAgain(quoteId) {
    const quote = repo.getQuote(quoteId);
    if (outcome(quote) !== 'open') throw new QuoteError('This price request is closed.');
    if (quote.status === 'quoted') throw new QuoteError('This supplier already gave a price.');
    repo.updateQuote(quoteId, { status: 'pending', send_attempts: 0, last_error: null });
    return send(quoteId);
  }

  // Short text for the "choose a supplier" email.
  function summary(orderId) {
    const { items, rows, best, usual } = comparison(orderId);
    const currency = repo.getOrder(orderId).currency || '';
    const lines = rows
      .filter((row) => row.priced.length)
      .map((row) => {
        const tags = [
          row === best && 'BEST PRICE',
          row === usual && 'USUAL SUPPLIER',
          !row.complete && `only ${row.priced.length} of ${items.length} products`,
        ].filter(Boolean);
        const days = row.quote.delivery_days === null ? '' : `, ${row.quote.delivery_days} day(s)`;
        return `- ${row.quote.supplier_name}: ${row.total.toFixed(2)} ${currency}${days}${tags.length ? `  [${tags.join(', ')}]` : ''}`;
      });
    const notReached = rows.filter((row) => row.quote.status === 'failed').map((row) => row.quote.supplier_name);
    if (notReached.length) lines.push('', `Could not be reached: ${notReached.join(', ')}`);
    return lines.join('\n');
  }

  return { requestQuotes, send, undelivered, status, comparison, answer, choose, askAgain, outcome, buildQuoteRequest, isWaiting, summary };
}
