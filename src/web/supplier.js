import { Router } from 'express';
import { UpdateError } from '../orders.js';
import { badge, html, money, page } from './html.js';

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

// Web page linked from purchase order emails, so suppliers without any system can accept and add tracking.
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
          <p class="muted">For ${po.supplier.name}. Please ship directly to the customer below.</p>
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
    const back = (params) => res.redirect(303, `/supplier/orders/${so.id}?token=${encodeURIComponent(token)}&${params}`);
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
