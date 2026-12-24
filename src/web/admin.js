import { Router } from 'express';
import { BRAND } from '../brand.js';
import { missingWhatsAppSettings } from '../config.js';
import { syncInventoryToShopify } from '../inventory.js';
import { parseOfferCsv, validateOffer } from '../offers.js';
import { UpdateError } from '../orders.js';
import { ACTIVE_SO_STATUSES } from '../repo.js';
import { purchaseOrderText } from '../dispatch/index.js';
import { QuoteError } from '../quotes.js';
import { badge, html, money, page } from './html.js';
import { answerFromForm, quoteSection } from './quotes.js';
import { settingsRouter } from './settings.js';
import { normalizePhone } from '../whatsapp/phone.js';
import { chatButton, deliveryState, messageTable, repliesRow } from './whatsapp.js';

const NAV = [
  ['/admin', 'Dashboard'],
  ['/admin/orders', 'Orders'],
  ['/admin/suppliers', 'Suppliers'],
  ['/admin/products', 'Products'],
  ['/admin/settings', 'Settings'],
];
const ORDER_FILTERS = [
  'choose_supplier',
  'awaiting_quotes',
  'needs_attention',
  'received',
  'processing',
  'partially_fulfilled',
  'fulfilled',
  'cancelled',
];
const METHODS = { whatsapp: 'WhatsApp', email: 'Email', webhook: 'Webhook (API)', manual: 'Manual (I message them myself)' };

const pct = (value) => `${Math.round(value * 100)}%`;
const shortDate = (value) => (value ? String(value).slice(0, 16) : '');

function back(res, path, { msg, err } = {}) {
  const params = new URLSearchParams();
  if (msg) params.set('msg', msg);
  if (err) params.set('err', err);
  const query = params.toString();
  res.redirect(303, query ? `${path}?${query}` : path);
}

function supplierFields(body) {
  const name = String(body.name || '').trim();
  if (!name) throw new Error('Supplier name is required.');
  const method = String(body.dispatch_method || 'email');
  if (!METHODS[method]) throw new Error('Unknown dispatch method.');
  const email = String(body.email || '').trim() || null;
  const phone = normalizePhone(body.phone);
  const webhookUrl = String(body.webhook_url || '').trim() || null;
  if (method === 'whatsapp' && !phone) throw new Error('WhatsApp suppliers need a WhatsApp number.');
  if (method === 'email' && !email) throw new Error('Email suppliers need an email address.');
  if (method === 'webhook' && !/^https:\/\//i.test(webhookUrl || ''))
    throw new Error('Webhook suppliers need a webhook URL that starts with https://.');
  const rating = Number(body.rating || 4);
  if (!(rating >= 1 && rating <= 5)) throw new Error('Rating must be between 1 and 5.');
  return { name, email, phone, dispatch_method: method, webhook_url: webhookUrl, rating, notes: String(body.notes || '').trim() || null };
}

/** The dashboard of one store. Only its owner gets here (see app.js). */
export function adminRouter(tenant, platform) {
  const { id, repo, service, shopify, config, logger } = tenant;
  const { accounts, mailer } = platform;
  const router = Router();
  const askForQuotes = config.supplierSelection === 'quotes';

  const render = (req, res, { title, active, body, error = req.query.err }) => {
    const flash = error ? { type: 'error', message: error } : req.query.msg ? { message: req.query.msg } : null;
    res.send(page({ title: `${title} · ${BRAND}`, nav: NAV, active, flash, body, storeName: config.storeName }));
  };

  router.use(settingsRouter({ tenant, platform, render, back }));

  // What a new store still has to do, until its first order has arrived.
  function setupSteps() {
    const account = accounts.get(id);
    const connection = accounts.shopify(id);
    const { suppliers, products, orders } = repo.setupCounts();
    const steps = [
      ...(mailer
        ? [
            {
              done: Boolean(account.email_confirmed_at),
              title: 'Confirm your email address',
              text: `We sent a link to ${account.email}. Open it to confirm.`,
              action: html`<form method="post" action="/admin/settings/confirm-email">
                <button class="secondary">Send it again</button>
              </form>`,
            },
          ]
        : []),
      {
        done: Boolean(connection?.connected),
        title: 'Connect your Shopify store',
        text: 'Then new orders show up here on their own.',
        link: ['/admin/shopify', 'Connect Shopify'],
      },
      {
        done: suppliers > 0,
        title: 'Add your suppliers',
        text: 'Their name, and their WhatsApp number or email address.',
        link: ['/admin/suppliers', 'Add a supplier'],
      },
      {
        done: products > 0,
        title: 'Tell us who supplies what',
        text: 'Open a supplier and add the SKU of each product they can ship. Use the same SKUs as in Shopify.',
        link: ['/admin/suppliers', 'Add products'],
      },
    ];
    return orders > 0 && steps.every((step) => step.done) ? null : steps;
  }

  const setupList = (steps) => {
    const next = steps.findIndex((step) => !step.done);
    return html`<section class="card setup">
      <h2>${next < 0 ? 'All set. Your next Shopify order will show up here.' : 'Get ready for your first order'}</h2>
      <ol>
        ${steps.map(
          ({ done, title, text, link, action }, i) =>
            html`<li class="${done ? 'done' : i === next ? 'next' : ''}">
              <div>
                <strong>${title}</strong>${done
                  ? html` <span class="badge ok">done</span>`
                  : html`<br /><span class="muted">${text}</span>`}
              </div>
              ${!done && link ? html`<a class="button ${i === next ? '' : 'secondary'}" href="${link[0]}">${link[1]}</a>` : ''}
              ${!done && action ? action : ''}
            </li>`,
        )}
      </ol>
    </section>`;
  };

  // Things that stop orders from flowing, and who has to act.
  function currentProblems() {
    const connection = accounts.shopify(id);
    const methods = new Set(
      repo
        .listSuppliers()
        .filter((s) => s.active)
        .map((s) => s.dispatch_method),
    );
    return [
      connection?.problem && html`${connection.problem} <a href="/admin/shopify">Open the Shopify page</a>`,
      methods.has('whatsapp') &&
        missingWhatsAppSettings(platform.config).length &&
        'WhatsApp is not switched on here yet, so suppliers on WhatsApp get no messages. This is up to us. Until then, set them to Email or Manual.',
      methods.has('email') &&
        !mailer &&
        'Email is not switched on here yet, so suppliers on email get no messages. This is up to us. Until then, set them to Manual.',
    ].filter(Boolean);
  }

  const orderRow = (o) =>
    html`<tr>
      <td><a href="/admin/orders/${o.id}">${o.name}</a></td>
      <td class="muted">${shortDate(o.created_at)}</td>
      <td>${o.country_code || ''}</td>
      <td class="num">${money(o.total_price, o.currency)}</td>
      <td>${badge(o.status)}</td>
    </tr>`;

  const ordersTable = (orders) =>
    orders.length
      ? html`<table>
          <tr>
            <th>Order</th>
            <th>Date (UTC)</th>
            <th>Country</th>
            <th class="num">Total</th>
            <th>Status</th>
          </tr>
          ${orders.map(orderRow)}
        </table>`
      : html`<p class="muted">No orders.</p>`;

  // ---- dashboard -------------------------------------------------------------

  router.get('/', (req, res) => {
    const stats = repo.stats({ days: 30 });
    const problems = currentProblems();
    const steps = setupSteps();
    const replies = repo.listWhatsAppMessages({ direction: 'in', limit: 10 });
    const replyList = replies.length
      ? html`<h2>Latest WhatsApp replies</h2>
          <div class="card">${messageTable(replies, { showSupplier: true })}</div>`
      : '';
    const attention = repo.listOrders({ status: 'needs_attention', limit: 20 });
    const toChoose = repo.listOrders({ status: 'choose_supplier', limit: 50 });
    render(req, res, {
      title: 'Dashboard',
      active: '/admin',
      body: html` <h1>Dashboard</h1>
        ${problems.length ? problems.map((problem) => html`<div class="flash error">${problem}</div>`) : ''}
        ${steps ? setupList(steps) : ''}
        ${repo.setupCounts().orders
          ? html`<div class="grid">
                <div class="stat">
                  <div class="label">Orders · 30 days</div>
                  <div class="value">${stats.orders}</div>
                </div>
                <div class="stat">
                  <div class="label">Revenue · 30 days</div>
                  <div class="value">${money(stats.revenue)}</div>
                </div>
                <div class="stat">
                  <div class="label">Supplier cost</div>
                  <div class="value">${money(stats.cost)}</div>
                </div>
                <div class="stat">
                  <div class="label">Gross profit</div>
                  <div class="value">${money(stats.profit)}</div>
                </div>
                ${askForQuotes
                  ? html`<div class="stat">
                        <div class="label">Waiting for your choice</div>
                        <div class="value">${stats.byStatus.choose_supplier || 0}</div>
                      </div>
                      <div class="stat">
                        <div class="label">Waiting for prices</div>
                        <div class="value">${stats.byStatus.awaiting_quotes || 0}</div>
                      </div>`
                  : ''}
                <div class="stat">
                  <div class="label">Needs attention</div>
                  <div class="value">${stats.byStatus.needs_attention || 0}</div>
                </div>
                <div class="stat">
                  <div class="label">In progress</div>
                  <div class="value">${(stats.byStatus.processing || 0) + (stats.byStatus.partially_fulfilled || 0)}</div>
                </div>
              </div>
              <p class="muted">
                Gross profit = order totals (incl. shipping and tax charged) minus what suppliers charge you. Payment fees and ads are not
                included.
              </p>
              ${askForQuotes
                ? html`<h2>Choose a supplier</h2>
                    <div class="card">${ordersTable(toChoose)}</div>`
                : ''}
              <h2>Needs attention</h2>
              <div class="card">${ordersTable(attention)}</div>
              ${replyList}
              <h2>Latest orders</h2>
              <div class="card">${ordersTable(repo.listOrders({ limit: 15 }))}</div>`
          : replyList}`,
    });
  });

  // ---- orders ----------------------------------------------------------------

  router.get('/orders', (req, res) => {
    const status = ORDER_FILTERS.includes(req.query.status) ? req.query.status : undefined;
    render(req, res, {
      title: 'Orders',
      active: '/admin/orders',
      body: html` <h1>Orders</h1>
        <p>
          <a href="/admin/orders">All</a> ·
          ${ORDER_FILTERS.map((s, i) => html`${i ? ' · ' : ''}<a href="/admin/orders?status=${s}">${s.replace(/_/g, ' ')}</a>`)}
        </p>
        <div class="card">${ordersTable(repo.listOrders({ status, limit: 500 }))}</div>`,
    });
  });

  router.get('/orders/:id', (req, res) => {
    const order = repo.getOrder(Number(req.params.id));
    if (!order) return res.status(404).send('Order not found');
    const items = repo.listOrderItems(order.id);
    const supplierOrders = repo.listSupplierOrdersForOrder(order.id);
    const chat = repo.listWhatsAppMessages({ orderId: order.id });
    const suppliers = repo.listSuppliers();
    const unassigned = new Set(repo.unassignedItems(order.id).map((i) => i.id));
    const holder = new Map();
    for (const so of supplierOrders.filter((s) => ACTIVE_SO_STATUSES.includes(s.status))) {
      for (const line of repo.listSupplierOrderItems(so.id)) holder.set(line.order_item_id, so);
    }
    const cost = supplierOrders
      .filter((so) => ACTIVE_SO_STATUSES.includes(so.status))
      .reduce((sum, so) => sum + so.items_cost + so.shipping_cost, 0);
    const address = order.shipping_address ? JSON.parse(order.shipping_address) : null;
    const hasOpenOrders = supplierOrders.some((so) => ['pending', 'sent', 'accepted'].includes(so.status));
    const canRoute = order.status !== 'cancelled' && (unassigned.size > 0 || hasOpenOrders);

    render(req, res, {
      title: `Order ${order.name}`,
      active: '/admin/orders',
      body: html` <h1>Order ${order.name} ${badge(order.status)}</h1>
        <div class="grid">
          <div class="stat">
            <div class="label">Customer paid</div>
            <div class="value">${money(order.total_price, order.currency)}</div>
          </div>
          <div class="stat">
            <div class="label">Supplier cost</div>
            <div class="value">${unassigned.size ? '–' : money(cost)}</div>
          </div>
          <div class="stat">
            <div class="label">Gross profit</div>
            <div class="value">${unassigned.size ? '–' : money(order.total_price - cost)}</div>
          </div>
          <div class="stat">
            <div class="label">Payment</div>
            <div class="value" style="font-size:16px">${order.financial_status || 'unknown'}</div>
          </div>
        </div>
        <div class="card">
          <strong>Ship to:</strong> ${address
            ? [address.name, address.address1, address.address2, address.city, address.province, address.zip, address.country]
                .filter(Boolean)
                .join(', ')
            : 'no shipping address'} <br /><span class="muted"
            >Shopify order ID ${order.shopify_order_id} · ${order.email || 'no email'} · received ${shortDate(order.created_at)} UTC</span
          >
        </div>

        ${askForQuotes ? quoteSection({ order, service, repo, config }) : ''}

        <h2>Items</h2>
        <div class="card">
          <table>
            <tr>
              <th>SKU</th>
              <th>Product</th>
              <th class="num">Qty</th>
              <th class="num">Price</th>
              <th>Supplier</th>
            </tr>
            ${items.map(
              (i) =>
                html`<tr>
                  <td><code>${i.sku || '—'}</code></td>
                  <td>${i.title}${i.variant_title ? ` – ${i.variant_title}` : ''}</td>
                  <td class="num">${i.quantity}</td>
                  <td class="num">${money(i.price)}</td>
                  <td>${unassigned.has(i.id) ? badge(askForQuotes ? 'not_chosen_yet' : 'unassigned') : holder.get(i.id)?.supplier_name}</td>
                </tr>`,
            )}
          </table>
        </div>

        ${canRoute
          ? html`<div class="card row">
              ${unassigned.size && !askForQuotes
                ? html`<form method="post" action="/admin/orders/${order.id}/route" class="inline">
                    <button>Route unassigned items automatically</button>
                  </form>`
                : ''}
              <form method="post" action="/admin/orders/${order.id}/reroute" class="inline row">
                <label
                  >${!askForQuotes
                    ? 'Send open items to'
                    : hasOpenOrders
                      ? 'Changed your mind? Take the order back and'
                      : 'Send without a price from'}
                  <select name="supplier_id" ${askForQuotes ? html` required` : ''}>
                    ${!askForQuotes
                      ? html`<option value="">next best supplier (automatic)</option>`
                      : hasOpenOrders
                        ? html`<option value="0">let me choose again</option>`
                        : html`<option value="">pick a supplier</option>`}
                    ${suppliers.map(
                      (s) =>
                        html`<option value="${s.id}">
                          ${askForQuotes && hasOpenOrders ? 'send it to ' : ''}${s.name}${s.active ? '' : ' (paused)'}
                        </option>`,
                    )}
                  </select></label
                >
                <button class="secondary">${!askForQuotes ? 'Reassign' : hasOpenOrders ? 'Take back' : 'Send'}</button>
              </form>
            </div>`
          : ''}

        <h2>Purchase orders</h2>
        <div class="card">
          ${supplierOrders.length
            ? html`<table>
                <tr>
                  <th>#</th>
                  <th>Supplier</th>
                  <th>Status</th>
                  <th class="num">Cost</th>
                  <th>Timeline (UTC)</th>
                  <th>Tracking</th>
                  <th></th>
                </tr>
                ${supplierOrders.map((so) => purchaseOrderRow(so))}
              </table>`
            : html`<p class="muted">None yet.</p>`}
        </div>

        <h2>History</h2>
        <div class="card">
          <table>
            ${repo.listEvents(order.id).map(
              (e) =>
                html`<tr>
                  <td class="muted" style="white-space:nowrap">${shortDate(e.created_at)}</td>
                  <td>${e.level === 'info' ? '' : badge(e.level === 'error' ? 'error' : 'warning')} ${e.message}</td>
                </tr>`,
            )}
          </table>
        </div>`,
    });

    function purchaseOrderRow(so) {
      const open = ['pending', 'sent', 'accepted'].includes(so.status);
      const portal = `${config.storeUrl}/supplier/orders/${so.id}?token=${service.portalToken(so.id)}`;
      const message = open ? purchaseOrderText(service.buildPurchaseOrder(so)) : '';
      const messages = chat.filter((m) => m.supplier_order_id === so.id);
      return html`<tr>
          <td>${so.id}</td>
          <td>${so.supplier_name}<br /><span class="muted">${METHODS[so.dispatch_method]}</span></td>
          <td>
            ${badge(so.status)}${so.status_reason ? html`<br /><span class="muted">${so.status_reason}</span>` : ''}
            ${so.last_error && so.status === 'pending' ? html`<br /><span class="muted">Last error: ${so.last_error}</span>` : ''}
          </td>
          <td class="num">${money(so.items_cost + so.shipping_cost)}</td>
          <td class="muted">
            ${so.sent_at ? html`sent ${shortDate(so.sent_at)}<br />` : ''}${so.accepted_at
              ? html`accepted ${shortDate(so.accepted_at)}<br />`
              : ''}${so.shipped_at ? html`shipped ${shortDate(so.shipped_at)}<br />` : ''}${deliveryState(messages)}
          </td>
          <td>
            ${so.tracking_number ? html`<code>${so.tracking_number}</code> ${so.tracking_company || ''}` : ''}
            ${so.status === 'shipped'
              ? html`<br />${so.fulfillment_synced
                    ? html`<span class="badge ok">in Shopify</span>`
                    : html`<span class="badge warn">not in Shopify yet</span>`}`
              : ''}
          </td>
          <td>
            ${so.status === 'sent' && so.dispatch_method === 'manual' ? chatButton(so.supplier_phone, message) : ''}
            ${open
              ? html`<details>
                  <summary>Update</summary>
                  <form method="post" action="/admin/supplier-orders/${so.id}/update" style="margin:8px 0">
                    <input type="hidden" name="action" value="shipped" />
                    <label>Tracking number<input name="tracking_number" required /></label>
                    <label>Carrier<input name="tracking_company" /></label>
                    <label>Tracking URL<input name="tracking_url" type="url" /></label>
                    <button>Mark shipped</button>
                  </form>
                  ${so.status !== 'accepted'
                    ? html`<form method="post" action="/admin/supplier-orders/${so.id}/update" class="inline">
                        <input type="hidden" name="action" value="accepted" /><button class="secondary">Mark accepted</button>
                      </form>`
                    : ''}
                  <form method="post" action="/admin/supplier-orders/${so.id}/update" class="inline">
                    <input type="hidden" name="action" value="rejected" /><input
                      type="hidden"
                      name="reason"
                      value="marked rejected from dashboard"
                    />
                    <button class="danger">Supplier declined</button>
                  </form>
                  <p class="muted">Supplier link: <code>${portal}</code></p>
                  ${so.dispatch_method === 'manual'
                    ? html`<p class="muted">Message to send them:</p>
                        <textarea readonly class="message">${message}</textarea>`
                    : ''}
                </details>`
              : ''}
            ${so.status === 'shipped' && !so.fulfillment_synced
              ? html`<form method="post" action="/admin/supplier-orders/${so.id}/sync" class="inline">
                  <button class="secondary">Push to Shopify</button>
                </form>`
              : ''}
          </td>
        </tr>
        ${repliesRow(messages, so.supplier_name, 7)}`;
    }
  });

  router.post('/orders/:id/route', async (req, res) => {
    const id = Number(req.params.id);
    const before = repo.listQuotesForOrder(id).length;
    const order = await service.processOrder(id);
    if (askForQuotes) {
      const asked = repo.listQuotesForOrder(id).length - before;
      return back(res, `/admin/orders/${id}`, {
        msg: asked ? `Asked ${asked} more supplier(s).` : 'Every supplier who can ship these products was already asked.',
      });
    }
    back(
      res,
      `/admin/orders/${id}`,
      order?.status === 'needs_attention' ? { err: 'Some items still have no supplier. See history below.' } : { msg: 'Order routed.' },
    );
  });

  router.post('/orders/:id/reroute', async (req, res) => {
    const id = Number(req.params.id);
    const supplierId = Number(req.body.supplier_id) || undefined;
    try {
      await service.rerouteOrder(id, { supplierId });
      back(res, `/admin/orders/${id}`, {
        msg: askForQuotes ? 'Done. See Supplier prices and Purchase orders below.' : 'Open items reassigned.',
      });
    } catch (err) {
      back(res, `/admin/orders/${id}`, { err: err.message });
    }
  });

  // Shared by the actions on one supplier's quote; QuoteErrors are shown on the order page.
  const quoteAction = (action) => async (req, res) => {
    const quote = repo.getQuote(Number(req.params.id));
    if (!quote) return res.status(404).send('Price request not found');
    const path = `/admin/orders/${quote.order_id}`;
    try {
      back(res, path, await action(quote, req.body || {}, repo.getSupplier(quote.supplier_id)));
    } catch (err) {
      if (!(err instanceof QuoteError)) throw err;
      back(res, path, { err: err.message });
    }
  };

  router.post(
    '/quotes/:id/choose',
    quoteAction(async (quote, body, supplier) => {
      const itemIds = body.pick ? [body.item_id || []].flat().map(Number) : undefined;
      if (itemIds?.length === 0) throw new QuoteError('Tick at least one product to buy from this supplier.');
      const so = await service.chooseQuote(quote.id, { itemIds });
      if (so.status === 'pending') return { err: `You chose ${supplier.name}, but sending the order failed. It is retried automatically.` };
      if (supplier.dispatch_method === 'manual') {
        return { msg: `You chose ${supplier.name}. Send them the order yourself: the message is under Purchase orders.` };
      }
      return { msg: `You chose ${supplier.name}. The order was sent to them.` };
    }),
  );

  router.post(
    '/quotes/:id/answer',
    quoteAction(async (quote, body, supplier) => {
      await service.answerQuote(quote.id, answerFromForm(body, service.quotes.buildRequest(quote)));
      return { msg: `Saved the answer from ${supplier.name}.` };
    }),
  );

  router.post(
    '/quotes/:id/ask-again',
    quoteAction(async (quote, body, supplier) => {
      const { last_error: error } = await service.askAgain(quote.id);
      return error ? { err: `Asking ${supplier.name} failed: ${error}` } : { msg: `Asked ${supplier.name} again.` };
    }),
  );

  router.post('/supplier-orders/:id/update', async (req, res) => {
    const so = repo.getSupplierOrder(Number(req.params.id));
    if (!so) return res.status(404).send('Purchase order not found');
    const clean = (value) => String(value || '').trim() || undefined;
    try {
      await service.supplierUpdate(so, {
        status: req.body.action,
        reason: clean(req.body.reason),
        tracking_number: clean(req.body.tracking_number),
        tracking_company: clean(req.body.tracking_company),
        tracking_url: /^https?:\/\//i.test(req.body.tracking_url || '') ? clean(req.body.tracking_url) : undefined,
      });
      back(res, `/admin/orders/${so.order_id}`, { msg: 'Purchase order updated.' });
    } catch (err) {
      if (!(err instanceof UpdateError)) throw err;
      back(res, `/admin/orders/${so.order_id}`, { err: err.message });
    }
  });

  router.post('/supplier-orders/:id/sync', async (req, res) => {
    const so = repo.getSupplierOrder(Number(req.params.id));
    if (!so) return res.status(404).send('Purchase order not found');
    const updated = await service.syncFulfillment(so.id);
    back(
      res,
      `/admin/orders/${so.order_id}`,
      updated.fulfillment_synced ? { msg: 'Tracking pushed to Shopify.' } : { err: 'Shopify sync failed; see history.' },
    );
  });

  // ---- suppliers -------------------------------------------------------------

  router.get('/suppliers', (req, res) => {
    const suppliers = repo.listSuppliers();
    render(req, res, {
      title: 'Suppliers',
      active: '/admin/suppliers',
      body: html` <h1>Suppliers</h1>
        <div class="card">
          <table>
            <tr>
              <th>Name</th>
              <th>Sends via</th>
              <th class="num">Your rating</th>
              <th class="num">Reliability</th>
              <th class="num">Shipped</th>
              <th class="num">Declined / failed</th>
              <th class="num">Open</th>
              <th class="num">Products</th>
            </tr>
            ${suppliers.map(
              (s) =>
                html`<tr>
                  <td><a href="/admin/suppliers/${s.id}">${s.name}</a> ${s.active ? '' : badge('paused')}</td>
                  <td>${METHODS[s.dispatch_method]}</td>
                  <td class="num">${s.rating}</td>
                  <td class="num">${pct(s.reliability)}</td>
                  <td class="num">${s.shipped_count}</td>
                  <td class="num">${s.failed_count}</td>
                  <td class="num">${s.open_count}</td>
                  <td class="num">${s.offer_count}</td>
                </tr>`,
            )}
          </table>
          ${suppliers.length ? '' : html`<p class="muted">Add your suppliers below, then the products each of them can ship.</p>`}
        </div>
        <h2>Add supplier</h2>
        <div class="card">${supplierForm({ action: '/admin/suppliers', button: 'Add supplier' })}</div>`,
    });
  });

  router.post('/suppliers', (req, res) => {
    try {
      const supplier = repo.createSupplier(supplierFields(req.body));
      back(res, `/admin/suppliers/${supplier.id}`, { msg: 'Supplier added. Now add the products they supply.' });
    } catch (err) {
      back(res, '/admin/suppliers', { err: err.message });
    }
  });

  router.get('/suppliers/:id', (req, res) => {
    const supplier = repo.listSuppliers().find((s) => s.id === Number(req.params.id));
    if (!supplier) return res.status(404).send('Supplier not found');
    const offers = repo.listOffersForSupplier(supplier.id);
    const messages = repo.listWhatsAppMessages({ supplierId: supplier.id, limit: 30 });
    render(req, res, {
      title: supplier.name,
      active: '/admin/suppliers',
      body: html` <h1>${supplier.name} ${supplier.active ? '' : badge('paused')}</h1>
        <div class="grid">
          <div class="stat">
            <div class="label">Reliability</div>
            <div class="value">${pct(supplier.reliability)}</div>
          </div>
          <div class="stat">
            <div class="label">Shipped</div>
            <div class="value">${supplier.shipped_count}</div>
          </div>
          <div class="stat">
            <div class="label">Declined / failed</div>
            <div class="value">${supplier.failed_count}</div>
          </div>
          <div class="stat">
            <div class="label">Open orders</div>
            <div class="value">${supplier.open_count}</div>
          </div>
        </div>

        <h2>Products this supplier can ship</h2>
        <div class="card">
          ${offers.length
            ? html`<table>
                <tr>
                  <th>Store SKU</th>
                  <th>Their SKU</th>
                  <th class="num">Cost</th>
                  <th class="num">Shipping</th>
                  <th class="num">Days</th>
                  <th class="num">Stock</th>
                  <th>Ships to</th>
                  <th>Updated (UTC)</th>
                  <th></th>
                </tr>
                ${offers.map(
                  (o) => html`<tr${o.active ? '' : html` class="muted"`}>
                    <td><code>${o.sku}</code></td><td><code>${o.supplier_sku || ''}</code></td><td class="num">${o.cost === null ? '–' : money(o.cost)}</td>
                    <td class="num">${money(o.shipping_cost)}</td><td class="num">${o.shipping_days}</td><td class="num">${o.stock ?? '∞'}</td>
                    <td>${o.ships_to}</td><td class="muted">${shortDate(o.updated_at)}</td>
                    <td><form method="post" action="/admin/suppliers/${supplier.id}/offers/${o.id}/delete" class="inline"><button class="danger">Remove</button></form></td></tr>`,
                )}
              </table>`
            : html`<p class="muted">No products yet.</p>`}
        </div>
        <div class="card">
          <form method="post" action="/admin/suppliers/${supplier.id}/offers" class="row">
            <label>Store SKU<input name="sku" required /></label>
            <label>Their SKU<input name="supplier_sku" /></label>
            <label
              >Cost / unit<input name="cost" inputmode="decimal" size="8" ${askForQuotes ? html`placeholder="optional"` : html`required`}
            /></label>
            <label>Shipping / package<input name="shipping_cost" inputmode="decimal" size="8" placeholder="0" /></label>
            <label>Days to deliver<input name="shipping_days" inputmode="numeric" size="5" placeholder="7" /></label>
            <label>Stock<input name="stock" inputmode="numeric" size="6" placeholder="unknown" /></label>
            <label>Ships to<input name="ships_to" placeholder="* or US CA GB" size="12" /></label>
            <button>Add / update</button>
          </form>
        </div>
        <div class="card">
          <form method="post" action="/admin/suppliers/${supplier.id}/offers">
            <label
              >Bulk import (CSV): sku, supplier_sku, cost, shipping_cost, shipping_days, stock, ships_to
              <textarea
                name="csv"
                placeholder='sku,supplier_sku,cost,shipping_cost,shipping_days,stock,ships_to&#10;MUG-BLK,A-1001,4.20,3.50,8,250,"US CA"'
              ></textarea>
            </label>
            <p><button>Import</button></p>
          </form>
        </div>

        <h2>Settings</h2>
        <div class="card">${supplierForm({ action: `/admin/suppliers/${supplier.id}`, button: 'Save', supplier })}</div>

        ${messages.length
          ? html`<h2>WhatsApp messages</h2>
              <div class="card">${messageTable(messages)}</div>`
          : ''}
        <h2>Integration</h2>
        <div class="card">
          <p>Suppliers with their own system can use the API with this key:</p>
          <p><code>${supplier.api_key}</code></p>
          <form method="post" action="/admin/suppliers/${supplier.id}/rotate-key" class="inline">
            <button class="secondary">Generate new key</button>
          </form>
          <ul class="muted">
            <li><code>GET ${config.storeUrl}/api/supplier/quotes</code> – open price requests</li>
            <li>
              <code>POST ${config.storeUrl}/api/supplier/quotes/{id}</code> –
              <code>{"items":[{"sku","unit_price"}], "shipping_cost", "delivery_days", "note"}</code> or
              <code>{"declined":true, "reason"}</code>
            </li>
            <li><code>GET ${config.storeUrl}/api/supplier/orders</code> – open purchase orders</li>
            <li>
              <code>POST ${config.storeUrl}/api/supplier/orders/{id}/status</code> –
              <code>{"status":"accepted"|"rejected"|"shipped", "tracking_number", "tracking_company", "tracking_url", "reason"}</code>
            </li>
            <li>
              <code>PUT ${config.storeUrl}/api/supplier/inventory</code> –
              <code>{"items":[{"sku","stock","cost","shipping_cost","shipping_days"}]}</code>
            </li>
            <li>
              Header: <code>Authorization: Bearer &lt;key&gt;</code>. Webhooks we send carry <code>X-Signature-SHA256</code> = HMAC-SHA256
              of the body with this key.
            </li>
          </ul>
        </div>`,
    });
  });

  router.post('/suppliers/:id', (req, res) => {
    const id = Number(req.params.id);
    if (!repo.getSupplier(id)) return res.status(404).send('Supplier not found');
    try {
      repo.updateSupplier(id, { ...supplierFields(req.body), active: req.body.active ? 1 : 0 });
      back(res, `/admin/suppliers/${id}`, { msg: 'Saved.' });
    } catch (err) {
      back(res, `/admin/suppliers/${id}`, { err: err.message });
    }
  });

  router.post('/suppliers/:id/rotate-key', (req, res) => {
    const id = Number(req.params.id);
    if (!repo.getSupplier(id)) return res.status(404).send('Supplier not found');
    repo.rotateSupplierKey(id);
    back(res, `/admin/suppliers/${id}`, { msg: 'New API key generated. Send it to the supplier; the old key no longer works.' });
  });

  router.post('/suppliers/:id/offers', (req, res) => {
    const id = Number(req.params.id);
    if (!repo.getSupplier(id)) return res.status(404).send('Supplier not found');
    try {
      const offers = req.body.csv !== undefined ? parseOfferCsv(req.body.csv) : [validateOffer(req.body)];
      repo.transaction(() => offers.forEach((offer) => repo.upsertOffer(id, offer)));
      back(res, `/admin/suppliers/${id}`, { msg: `Saved ${offers.length} product(s).` });
    } catch (err) {
      back(res, `/admin/suppliers/${id}`, { err: err.message });
    }
  });

  router.post('/suppliers/:id/offers/:offerId/delete', (req, res) => {
    repo.deleteOffer(Number(req.params.id), Number(req.params.offerId));
    back(res, `/admin/suppliers/${req.params.id}`, { msg: 'Product removed.' });
  });

  // ---- products: compare suppliers per SKU --------------------------------------

  router.get('/products', (req, res) => {
    const bySku = new Map();
    for (const offer of repo.listAllOffers()) {
      if (!bySku.has(offer.sku)) bySku.set(offer.sku, []);
      bySku.get(offer.sku).push(offer);
    }
    const landed = (o) => (o.cost === null ? null : o.cost + o.shipping_cost);
    const price = (value) => (value === null ? '–' : money(value));
    render(req, res, {
      title: 'Products',
      active: '/admin/products',
      body: html` <h1>Products</h1>
        <p class="muted">
          ${askForQuotes
            ? 'Who can supply each product. When an order comes in, every supplier listed here who ships to that country is asked for a price. Costs are optional and only for your own reference.'
            : 'Each store SKU and what every supplier charges for it (one unit, delivered). The router also weighs delivery days and reliability, and prefers one package per order.'}
        </p>
        <div class="card row">
          <form method="post" action="/admin/inventory/sync" class="inline">
            <button class="secondary">Sync stock to Shopify now</button>
          </form>
          <span class="muted"
            >Shopify stock = total stock across active suppliers. Turn on automatic updates in <a href="/admin/settings">Settings</a>.</span
          >
        </div>
        ${[...bySku.entries()].map(([sku, offers]) => {
          const usable = offers.filter((o) => o.active && o.supplier_active);
          const known = usable.map(landed).filter((value) => value !== null);
          const cheapest = known.length ? Math.min(...known) : null;
          return html`<div class="card">
            <strong><code>${sku}</code></strong> ${usable.length ? '' : badge('needs_attention')}
            <table>
              <tr>
                <th>Supplier</th>
                <th class="num">Cost</th>
                <th class="num">Shipping</th>
                <th class="num">Delivered</th>
                <th class="num">Days</th>
                <th class="num">Stock</th>
                <th>Ships to</th>
              </tr>
              ${offers.map(
                (o) => html`<tr${o.active && o.supplier_active ? '' : html` class="muted"`}>
                  <td><a href="/admin/suppliers/${o.supplier_id}">${o.supplier_name}</a>${o.active && o.supplier_active ? '' : ' (paused)'}</td>
                  <td class="num">${price(o.cost)}</td><td class="num">${money(o.shipping_cost)}</td>
                  <td class="num">${cheapest !== null && landed(o) === cheapest && o.active && o.supplier_active ? html`<strong>${money(landed(o))}</strong>` : price(landed(o))}</td>
                  <td class="num">${o.shipping_days}</td><td class="num">${o.stock ?? '∞'}</td><td>${o.ships_to}</td></tr>`,
              )}
            </table>
          </div>`;
        })}
        ${bySku.size ? '' : html`<div class="card muted">No products yet. Add them on each supplier's page.</div>`}`,
    });
  });

  router.post('/inventory/sync', async (req, res) => {
    try {
      const result = await syncInventoryToShopify({ repo, shopify, config, logger });
      if (result.skipped) return back(res, '/admin/products', { err: result.skipped });
      const missing = result.missing.length ? ` No Shopify variant found for: ${result.missing.join(', ')}.` : '';
      back(res, '/admin/products', { msg: `Updated ${result.updated} SKU(s) in Shopify.${missing}` });
    } catch (err) {
      back(res, '/admin/products', { err: `Sync failed: ${err.message}` });
    }
  });

  return router;
}

function supplierForm({ action, button, supplier = {} }) {
  return html`<form method="post" action="${action}">
    <div class="row">
      <label>Name<input name="name" value="${supplier.name || ''}" required /></label>
      <label
        >Send orders by
        <select name="dispatch_method">
          ${Object.entries(METHODS).map(
            ([value, label]) =>
              html`<option value="${value}" ${supplier.dispatch_method === value ? html` selected` : ''}>${label}</option>`,
          )}
        </select></label
      >
      <label>WhatsApp number<input name="phone" type="tel" value="${supplier.phone || ''}" placeholder="+92 300 1234567" /></label>
      <label>Email<input name="email" type="email" value="${supplier.email || ''}" /></label>
      <label>Webhook URL<input name="webhook_url" type="url" value="${supplier.webhook_url || ''}" size="30" /></label>
      <label>Your rating (1–5)<input name="rating" type="number" min="1" max="5" step="0.5" value="${supplier.rating ?? 4}" /></label>
      ${supplier.id
        ? html`<label>Active<input type="checkbox" name="active" value="1" ${supplier.active ? html` checked` : ''} /></label>`
        : ''}
    </div>
    <p class="muted">
      Fill in the WhatsApp number or email for the way you chose. Tell suppliers first that you will message them on WhatsApp; Meta requires
      their agreement.
    </p>
    <label style="margin-top:10px">Notes<input name="notes" value="${supplier.notes || ''}" /></label>
    <p><button>${button}</button></p>
  </form>`;
}
