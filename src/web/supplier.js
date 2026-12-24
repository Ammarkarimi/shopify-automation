import { Router } from 'express';
import { UpdateError } from '../orders.js';
import { QuoteError } from '../quotes.js';
import { badge, html, money, page } from './html.js';
import { answerFromApi, answerFromForm, quoteFields } from './quotes.js';

const OPEN_STATUSES = ['pending', 'sent', 'accepted'];
const CLOSED_MESSAGES = {
  rejected: 'You declined this order, thanks for letting us know.',
  cancelled: 'This order was cancelled.',
  expired: 'We did not hear back in time, so this order went to another supplier.',
  rerouted: 'This order was moved to another supplier.',
  failed: 'This order was moved to another supplier.',
};

function trackingFields(body) {
  const clean = (value) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, 500) : undefined);
  const update = {
    tracking_number: clean(body.tracking_number),
    tracking_company: clean(body.tracking_company),
    tracking_url: clean(body.tracking_url),
    reason: clean(body.reason),
  };
  if (update.tracking_url && !/^https?:\/\//i.test(update.tracking_url)) update.tracking_url = undefined;
  return update;
}

// JSON API for suppliers that integrate their own systems. Auth: "Authorization: Bearer <supplier API key>".
export function supplierApiRouter({ repo, service }) {
  const router = Router();

  router.use((req, res, next) => {
    const match = /^Bearer\s+(.+)$/i.exec(req.get('Authorization') || '');
    const supplier = match && repo.getSupplierByApiKey(match[1].trim());
    if (!supplier) return res.status(401).json({ error: 'invalid API key' });
    req.supplier = supplier;
    next();
  });

  function ownSupplierOrder(req, res) {
    const supplierOrder = repo.getSupplierOrder(Number(req.params.id));
    if (!supplierOrder || supplierOrder.supplier_id !== req.supplier.id) {
      res.status(404).json({ error: 'purchase order not found' });
      return null;
    }
    return supplierOrder;
  }

  // Open purchase orders, for suppliers that poll instead of receiving webhooks.
  router.get('/orders', (req, res) => {
    const statuses =
      req.query.status === 'all' ? [...OPEN_STATUSES, 'shipped', 'cancelled', 'rejected', 'expired', 'failed', 'rerouted'] : OPEN_STATUSES;
    const orders = repo
      .listSupplierOrdersForSupplier(req.supplier.id, statuses)
      .map((so) => ({ ...service.buildPurchaseOrder(so), status: so.status, tracking_number: so.tracking_number }));
    res.json({ orders });
  });

  router.get('/orders/:id', (req, res) => {
    const so = ownSupplierOrder(req, res);
    if (so) res.json({ ...service.buildPurchaseOrder(so), status: so.status, tracking_number: so.tracking_number });
  });

  // { "status": "accepted" | "rejected" | "shipped", "reason"?, "tracking_number"?, "tracking_company"?, "tracking_url"? }
  router.post('/orders/:id/status', async (req, res) => {
    const so = ownSupplierOrder(req, res);
    if (!so) return;
    try {
      const updated = await service.supplierUpdate(so, { status: req.body?.status, ...trackingFields(req.body || {}) });
      res.json({ id: updated.id, status: updated.status });
    } catch (err) {
      if (err instanceof UpdateError) return res.status(409).json({ error: err.message });
      throw err;
    }
  });

  const quoteJson = (quote) => ({
    ...service.quotes.buildRequest(quote),
    status: service.quotes.outcome(quote), // open, won, lost or cancelled
    answered: ['quoted', 'declined'].includes(quote.status),
    shipping_cost: quote.shipping_cost,
    delivery_days: quote.delivery_days,
  });

  function ownQuote(req, res) {
    const quote = repo.getQuote(Number(req.params.id));
    if (!quote || quote.supplier_id !== req.supplier.id) {
      res.status(404).json({ error: 'price request not found' });
      return null;
    }
    return quote;
  }

  // Price requests that can still be answered.
  router.get('/quotes', (req, res) => {
    const quotes = repo.listQuotesForSupplier(req.supplier.id, ['pending', 'requested', 'quoted', 'declined', 'failed']).map(quoteJson);
    res.json({ quotes: quotes.filter((quote) => quote.status === 'open') });
  });

  router.get('/quotes/:id', (req, res) => {
    const quote = ownQuote(req, res);
    if (quote) res.json(quoteJson(quote));
  });

  // { "items": [{ "sku", "unit_price" }], "shipping_cost"?, "delivery_days"?, "note"? } or { "declined": true, "reason"? }
  router.post('/quotes/:id', async (req, res) => {
    const quote = ownQuote(req, res);
    if (!quote) return;
    try {
      const answer = answerFromApi(req.body, service.quotes.buildRequest(quote));
      res.json(quoteJson(await service.answerQuote(quote.id, answer)));
    } catch (err) {
      if (!(err instanceof QuoteError)) throw err;
      res.status(service.quotes.outcome(quote) === 'open' ? 400 : 409).json({ error: err.message });
    }
  });

  // { "items": [{ "sku": "...", "stock": 12, "cost": 4.5, "shipping_cost": 2, "shipping_days": 6, "active": true }] }
  // "sku" may be our store SKU or the supplier's own code. Omitted fields keep their current value.
  router.put('/inventory', (req, res) => {
    const items = Array.isArray(req.body?.items) ? req.body.items : null;
    if (!items) return res.status(400).json({ error: 'expected {"items": [...]}' });
    const unknown = [];
    const patches = [];
    for (const item of items) {
      const offer = item?.sku != null && repo.findOffer(req.supplier.id, String(item.sku));
      if (!offer) {
        unknown.push(item?.sku ?? null);
        continue;
      }
      const fields = {};
      for (const key of ['stock', 'cost', 'shipping_cost', 'shipping_days']) {
        if (item[key] === undefined) continue;
        if (item[key] === null && key === 'stock') {
          fields.stock = null; // stock not tracked
          continue;
        }
        const value = Number(item[key]);
        if (item[key] === null || !Number.isFinite(value) || value < 0) {
          return res.status(400).json({ error: `invalid ${key} for SKU ${item.sku}; nothing was saved` });
        }
        fields[key] = key === 'stock' || key === 'shipping_days' ? Math.floor(value) : value;
      }
      if (item.active !== undefined) fields.active = item.active ? 1 : 0;
      patches.push([offer.id, fields]);
    }
    repo.transaction(() => patches.forEach(([offerId, fields]) => repo.patchOffer(offerId, fields)));
    res.json({ updated: patches.length, unknown });
  });

  return router;
}

// Web pages linked from our emails, so suppliers without any system can quote, accept and add tracking.
export function supplierPortalRouter({ repo, service }) {
  const router = Router();

  function load(req, res) {
    const id = Number(req.params.id);
    const token = req.query.token || req.body?.token;
    const so = Number.isInteger(id) && repo.getSupplierOrder(id);
    if (!so || !service.verifyPortalToken(id, token)) {
      res.status(404).send('This link is invalid or has expired.');
      return null;
    }
    return { so, token };
  }

  function loadQuote(req, res) {
    const id = Number(req.params.id);
    const token = req.query.token || req.body?.token;
    const quote = Number.isInteger(id) && repo.getQuote(id);
    if (!quote || !service.verifyPortalToken(id, token, 'quote')) {
      res.status(404).send('This link is invalid or has expired.');
      return null;
    }
    return { quote, token };
  }

  router.get('/quotes/:id', (req, res) => {
    const found = loadQuote(req, res);
    if (!found) return;
    const { quote, token } = found;
    const request = service.quotes.buildRequest(quote);
    const outcome = service.quotes.outcome(quote);
    const a = request.deliver_to;
    const flash = req.query.error
      ? { type: 'error', message: req.query.error }
      : req.query.done
        ? { message: quote.status === 'declined' ? 'Thank you for letting us know.' : 'Thank you, we received your price.' }
        : null;
    const purchaseOrder =
      outcome === 'won' &&
      repo
        .listSupplierOrdersForOrder(quote.order_id)
        .findLast((so) => so.supplier_id === quote.supplier_id && [...OPEN_STATUSES, 'shipped'].includes(so.status));
    const closed = {
      won:
        purchaseOrder &&
        html`<strong>You got this order.</strong>
          <a href="${req.baseUrl}/orders/${purchaseOrder.id}?token=${service.portalToken(purchaseOrder.id)}"
            >Open the order to see the full address and add tracking</a
          >.`,
      lost: 'This order went to another supplier. Thank you for your price. Please do not ship it.',
      cancelled: 'We no longer need a price for this order. Please do not ship it.',
    };
    res.send(
      page({
        title: `Price request ${request.reference}`,
        flash,
        body: html`
          <h1>Price request ${request.reference}</h1>
          <p class="muted">
            From ${request.store.name}, for
            ${request.supplier.name}.${outcome === 'open' ? ' This is only a price request. Please do not ship anything yet.' : ''}
          </p>
          ${outcome === 'open'
            ? html`<div class="card">
                <h2 style="margin-top:0">Deliver to</h2>
                <div>
                  ${[a.address1, a.address2, [a.city, a.province, a.zip].filter(Boolean).join(', '), a.country]
                    .filter(Boolean)
                    .map((line) => html`${line}<br />`)}
                </div>
              </div>`
            : ''}
          ${outcome === 'open'
            ? html`<div class="card">
                  <h2 style="margin-top:0">${quote.status === 'quoted' ? 'Your price' : 'What is your best price?'}</h2>
                  <form method="post">
                    <input type="hidden" name="token" value="${token}" />
                    ${quoteFields(request, quote)}
                    <p>
                      <button name="action" value="quote">${quote.status === 'quoted' ? 'Change price' : 'Send price'}</button>
                      ${request.reply_by && quote.status === 'requested'
                        ? html`<span class="muted">Please answer by ${request.reply_by.slice(0, 16).replace('T', ' ')} UTC.</span>`
                        : ''}
                    </p>
                  </form>
                </div>
                ${quote.status === 'declined'
                  ? ''
                  : html`<div class="card">
                      <h2 style="margin-top:0">Can't supply it?</h2>
                      <form method="post" class="row">
                        <input type="hidden" name="token" value="${token}" />
                        <label>Reason (optional)<input name="reason" placeholder="e.g. out of stock" /></label>
                        <button name="action" value="decline" class="danger">We can't supply this</button>
                      </form>
                    </div>`}`
            : html`<div class="card">
                <table>
                  <tr>
                    <th class="num">Qty</th>
                    <th>Product</th>
                    <th class="num">Your price</th>
                  </tr>
                  ${request.items.map(
                    (i) =>
                      html`<tr>
                        <td class="num">${i.quantity}</td>
                        <td>${i.title}${i.variant_title ? ` – ${i.variant_title}` : ''}</td>
                        <td class="num">${i.unit_price === null ? '–' : money(i.unit_price, request.currency)}</td>
                      </tr>`,
                  )}
                </table>
                <p>${closed[outcome]}</p>
              </div>`}
        `,
      }),
    );
  });

  router.post('/quotes/:id', async (req, res) => {
    const found = loadQuote(req, res);
    if (!found) return;
    const { quote, token } = found;
    const back = (params) => res.redirect(303, `${req.baseUrl}/quotes/${quote.id}?token=${encodeURIComponent(token)}&${params}`);
    try {
      await service.answerQuote(quote.id, answerFromForm(req.body, service.quotes.buildRequest(quote)));
      back('done=1');
    } catch (err) {
      if (err instanceof QuoteError) return back(`error=${encodeURIComponent(err.message)}`);
      throw err;
    }
  });

  router.get('/orders/:id', (req, res) => {
    const found = load(req, res);
    if (!found) return;
    const { so, token } = found;
    const po = service.buildPurchaseOrder(so);
    const open = OPEN_STATUSES.includes(so.status);
    const notice = req.query.done
      ? { message: 'Thank you, your update was saved.' }
      : req.query.error
        ? { type: 'error', message: req.query.error }
        : null;
    const a = po.ship_to;
    res.send(
      page({
        title: `Order ${po.reference}`,
        flash: notice,
        body: html`
          <h1>Order ${po.reference} ${badge(so.status)}</h1>
          <p class="muted">From ${po.store.name}, for ${po.supplier.name}. Please ship directly to the customer below.</p>
          <div class="card">
            <table>
              <tr>
                <th class="num">Qty</th>
                <th>Your SKU</th>
                <th>Product</th>
                <th class="num">Unit cost</th>
              </tr>
              ${po.items.map(
                (i) =>
                  html`<tr>
                    <td class="num">${i.quantity}</td>
                    <td><code>${i.supplier_sku}</code></td>
                    <td>${i.title}${i.variant_title ? ` – ${i.variant_title}` : ''}</td>
                    <td class="num">${money(i.unit_cost)}</td>
                  </tr>`,
              )}
            </table>
            <p>Items ${money(po.items_cost)} + shipping ${money(po.shipping_cost)} = <strong>${money(po.total_cost)}</strong></p>
          </div>
          <div class="card">
            <h2 style="margin-top:0">Ship to</h2>
            <div>
              ${[a.name, a.company, a.address1, a.address2, [a.city, a.province, a.zip].filter(Boolean).join(', '), a.country, a.phone]
                .filter(Boolean)
                .map((line) => html`${line}<br />`)}
            </div>
            ${po.note ? html`<p><strong>Customer note:</strong> ${po.note}</p>` : ''}
          </div>
          ${open
            ? html` ${so.status !== 'accepted'
                  ? html`<div class="card">
                      <form method="post" class="row">
                        <input type="hidden" name="token" value="${token}" /><input type="hidden" name="action" value="accepted" />
                        <button>Accept order</button><span class="muted">Lets us know you will ship it.</span>
                      </form>
                    </div>`
                  : ''}
                <div class="card">
                  <h2 style="margin-top:0">Shipped? Add tracking</h2>
                  <form method="post" class="row">
                    <input type="hidden" name="token" value="${token}" /><input type="hidden" name="action" value="shipped" />
                    <label>Tracking number<input name="tracking_number" required /></label>
                    <label>Carrier<input name="tracking_company" placeholder="e.g. DHL, UPS, USPS" /></label>
                    <label>Tracking link (optional)<input name="tracking_url" type="url" /></label>
                    <button>Mark as shipped</button>
                  </form>
                </div>
                <div class="card">
                  <h2 style="margin-top:0">Can't ship it?</h2>
                  <form method="post" class="row">
                    <input type="hidden" name="token" value="${token}" /><input type="hidden" name="action" value="rejected" />
                    <label>Reason<input name="reason" placeholder="e.g. out of stock" required /></label>
                    <button class="danger">Decline order</button>
                  </form>
                </div>`
            : so.status === 'shipped'
              ? html`<div class="card">
                  Shipped${so.tracking_number ? html` with tracking <code>${so.tracking_number}</code>` : ''}. Thank you!
                </div>`
              : html`<div class="card">${CLOSED_MESSAGES[so.status] || 'This order is closed.'} Please do not ship it.</div>`}
        `,
      }),
    );
  });

  router.post('/orders/:id', async (req, res) => {
    const found = load(req, res);
    if (!found) return;
    const { so, token } = found;
    const back = (params) => res.redirect(303, `${req.baseUrl}/orders/${so.id}?token=${encodeURIComponent(token)}&${params}`);
    try {
      await service.supplierUpdate(so, { status: req.body.action, ...trackingFields(req.body) });
      back('done=1');
    } catch (err) {
      if (err instanceof UpdateError) return back(`error=${encodeURIComponent(err.message)}`);
      throw err;
    }
  });

  return router;
}
