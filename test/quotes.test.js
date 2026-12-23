import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { quoteRequestText } from '../src/dispatch/index.js';
import { MIGRATIONS, migrate } from '../src/db.js';
import { compareQuotes } from '../src/quotes.js';
import { ADMIN_AUTH, eventually, listen, makeHarness, postWebhook, shopifyOrder } from './helpers.js';

const form = (fields) => new URLSearchParams(fields);

describe('asking suppliers for prices', () => {
  let h;
  let server;
  let ali;
  let bella;
  let carlos;

  async function start(env) {
    h = makeHarness({ ADMIN_EMAIL: 'me@example.com', ...env });
    server = await listen(h.app);
    ali = h.repo.createSupplier({ name: 'Ali', dispatch_method: 'webhook', webhook_url: 'https://ali.example/hook' });
    bella = h.repo.createSupplier({ name: 'Bella', dispatch_method: 'email', email: 'bella@example.com' });
    carlos = h.repo.createSupplier({ name: 'Carlos', dispatch_method: 'manual' });
    for (const supplier of [ali, bella, carlos]) h.repo.upsertOffer(supplier.id, { sku: 'MUG', supplier_sku: `${supplier.name}-MUG` });
    h.repo.upsertOffer(bella.id, { sku: 'CAP' });
  }

  beforeEach(() => start());
  afterEach(() => server.close());

  async function newOrder(options = {}) {
    const payload = shopifyOrder({ lines: [['MUG', 2]], ...options });
    assert.equal((await postWebhook(server.base, payload)).status, 200);
    return eventually(() => {
      const order = h.repo.getOrderByShopifyId(String(payload.id));
      assert.notEqual(order.status, 'received');
      return order;
    });
  }

  const quoteOf = (order, supplier) => h.repo.listQuotesForOrder(order.id).find((quote) => quote.supplier_id === supplier.id);
  const status = (order) => h.repo.getOrder(order.id).status;
  const requestTo = (supplier) => h.asked.find((a) => a.supplier.id === supplier.id).request;

  function quote(order, supplier, unitPrice, { shipping = 0, days = 5 } = {}) {
    const { id, items } = quoteOf(order, supplier);
    const prices = new Map(items.map((i) => [i.order_item_id, unitPrice]));
    return h.service.answerQuote(id, { prices, shippingCost: shipping, deliveryDays: days });
  }

  const adminPost = (path, fields = {}) =>
    fetch(`${server.base}${path}`, { method: 'POST', headers: { Authorization: ADMIN_AUTH }, body: form(fields), redirect: 'manual' });
  const adminPage = async (path) => (await fetch(`${server.base}${path}`, { headers: { Authorization: ADMIN_AUTH } })).text();

  async function buyFrom(supplier, unitPrice) {
    const order = await newOrder();
    await quote(order, supplier, unitPrice);
    await h.service.chooseQuote(quoteOf(order, supplier).id);
    return order;
  }

  test('every supplier of the product gets the product, quantity and address, but not who the customer is', async () => {
    const order = await newOrder();
    assert.deepEqual(h.asked.map((a) => a.supplier.name).sort(), ['Ali', 'Bella', 'Carlos']);
    assert.equal(status(order), 'awaiting_quotes');
    assert.equal(h.sent.length, 0, 'nothing is ordered before a supplier is chosen');

    const request = requestTo(ali);
    assert.equal(request.items[0].supplier_sku, 'Ali-MUG');
    assert.equal(request.items[0].quantity, 2);
    assert.equal(request.deliver_to.address1, '1 Main St');
    const text = quoteRequestText(request);
    for (const expected of ['2 x Ali-MUG', '1 Main St', 'Town', 'do not ship anything yet', request.quote_url]) {
      assert.ok(text.includes(expected), `message contains "${expected}"`);
    }
    assert.ok(!JSON.stringify(request).includes('Ada'));
    assert.ok(!JSON.stringify(request).includes('buyer@example.com'));
  });

  test('suppliers that do not ship to the country, are paused or do not list the product are not asked', async () => {
    h.repo.upsertOffer(ali.id, { sku: 'MUG', ships_to: 'DE' });
    h.repo.updateSupplier(carlos.id, { active: 0 });
    await newOrder();
    assert.deepEqual(
      h.asked.map((a) => a.supplier.name),
      ['Bella'],
    );
  });

  test('best price and usual supplier are shown, the user chooses, and only then is the order sent', async () => {
    await buyFrom(carlos, 5);
    await buyFrom(carlos, 5);
    await buyFrom(ali, 4);
    h.sent.length = 0;
    h.mails.length = 0;

    const order = await newOrder();
    await quote(order, ali, 4, { shipping: 3 }); // 11.00
    await quote(order, bella, 3, { shipping: 3.5 }); // 9.50
    assert.equal(status(order), 'awaiting_quotes');
    await quote(order, carlos, 5, { shipping: 1 }); // 11.00
    assert.equal(status(order), 'choose_supplier');

    const { best, usual } = h.service.quotes.comparison(order.id);
    assert.equal(best.quote.supplier_name, 'Bella');
    assert.equal(best.total, 9.5);
    assert.equal(usual.quote.supplier_name, 'Carlos');
    assert.equal(usual.timesBought, 2);

    assert.equal(h.mails.length, 1, 'one email says it is time to choose');
    assert.match(h.mails[0].subject, /Choose a supplier/);
    assert.match(h.mails[0].text, /Bella: 9\.50 USD.*BEST PRICE/);
    assert.match(h.mails[0].text, /Carlos: 11\.00 USD.*USUAL SUPPLIER/);

    const page = await adminPage(`/admin/orders/${order.id}`);
    assert.match(page, /best price/);
    assert.match(page, /Bought 2 times/);
    assert.match(page, /1\.50 more than the best price/);

    // The user may well prefer the usual supplier over the cheapest one.
    assert.equal(h.sent.length, 0);
    const res = await adminPost(`/admin/quotes/${quoteOf(order, carlos).id}/choose`);
    assert.equal(res.status, 303);
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0].supplier.name, 'Carlos');
    assert.equal(h.sent[0].po.total_cost, 11);
    assert.equal(h.sent[0].po.ship_to.name, 'Ada Buyer', 'the chosen supplier gets the full address');
    assert.equal(status(order), 'processing');
    assert.match(await adminPage(`/admin/orders/${order.id}`), /chosen/);

    const portal = async (supplier) => {
      const { id } = quoteOf(order, supplier);
      return (await fetch(`${server.base}/supplier/quotes/${id}?token=${h.service.portalToken(id, 'quote')}`)).text();
    };
    assert.match(await portal(carlos), /You got this order/);
    const lost = await portal(bella);
    assert.match(lost, /went to another supplier/);
    assert.ok(!lost.includes('1 Main St'), 'the address is no longer shown to suppliers who were not chosen');
  });

  test('a supplier answers on the page linked from the message, and can correct the price', async () => {
    const order = await newOrder();
    const url = requestTo(bella).quote_url.replace('https://router.example.com', server.base);
    const page = await (await fetch(url)).text();
    assert.match(page, /1 Main St/);
    assert.ok(!page.includes('Ada'));

    const itemId = requestTo(bella).items[0].order_item_id;
    const answer = (fields) => fetch(url, { method: 'POST', body: form({ action: 'quote', ...fields }), redirect: 'manual' });
    await answer({ [`price_${itemId}`]: '4.20', shipping_cost: '2', delivery_days: '6', note: 'New stock' });
    let row = h.service.quotes.comparison(order.id).best;
    assert.deepEqual([row.total, row.quote.delivery_days, row.quote.note], [10.4, 6, 'New stock']);

    await answer({ [`price_${itemId}`]: '4', shipping_cost: '' });
    row = h.service.quotes.comparison(order.id).best;
    assert.equal(row.total, 8);

    const bad = await answer({ [`price_${itemId}`]: '0' });
    assert.match(decodeURIComponent(bad.headers.get('location')), /must be above 0/);
    assert.equal(h.service.quotes.comparison(order.id).best.total, 8, 'a refused answer changes nothing');
  });

  test('quote links only work with their own token', async () => {
    const order = await newOrder();
    const { id } = quoteOf(order, bella);
    const other = quoteOf(order, ali);
    for (const token of ['', 'x', h.service.portalToken(other.id, 'quote'), h.service.portalToken(id)]) {
      assert.equal((await fetch(`${server.base}/supplier/quotes/${id}?token=${token}`)).status, 404);
    }
  });

  test('suppliers with their own system answer through the API', async () => {
    const order = await newOrder();
    const call = (path, supplier, body) =>
      fetch(`${server.base}/api/supplier${path}`, {
        method: body ? 'POST' : 'GET',
        headers: { Authorization: `Bearer ${supplier.api_key}`, 'Content-Type': 'application/json' },
        body: body && JSON.stringify(body),
      });
    const { quotes } = await (await call('/quotes', ali)).json();
    assert.equal(quotes.length, 1);
    const path = `/quotes/${quotes[0].id}`;
    assert.equal((await call(path, bella)).status, 404, 'other suppliers cannot see it');
    assert.equal((await call(path, ali, { items: [{ sku: 'NOPE', unit_price: 1 }] })).status, 400);
    assert.equal((await call(path, ali, { items: [{ sku: 'Ali-MUG', unit_price: 3.5 }], shipping_cost: 1 })).status, 200);
    assert.equal(h.service.quotes.comparison(order.id).best.total, 8);

    await quote(order, bella, 3);
    await h.service.chooseQuote(quoteOf(order, bella).id);
    const late = await call(path, ali, { items: [{ sku: 'MUG', unit_price: 1 }] });
    assert.equal(late.status, 409);
    assert.equal((await (await call(path, ali)).json()).status, 'lost');
  });

  test('a supplier who leaves a product out is never the best price, and an order can be split', async () => {
    const order = await newOrder({
      lines: [
        ['MUG', 2],
        ['CAP', 1],
      ],
    });
    await quote(order, ali, 1); // mug only: 2.00
    await quote(order, bella, 4); // both: 12.00
    let { best } = h.service.quotes.comparison(order.id);
    assert.equal(best.quote.supplier_name, 'Bella');

    const mug = h.repo.listOrderItems(order.id).find((i) => i.sku === 'MUG');
    const cap = h.repo.listOrderItems(order.id).find((i) => i.sku === 'CAP');
    const nothing = await adminPost(`/admin/quotes/${quoteOf(order, ali).id}/choose`, { pick: '1' });
    assert.match(decodeURIComponent(nothing.headers.get('location')), /Tick.at.least.one/);
    assert.equal(h.sent.length, 0);

    await adminPost(`/admin/quotes/${quoteOf(order, ali).id}/choose`, { pick: '1', item_id: String(mug.id) });
    assert.notEqual(status(order), 'processing', 'the cap still needs a supplier');
    ({ best } = h.service.quotes.comparison(order.id));
    assert.equal(best.total, 4, 'only the cap is compared now');
    await adminPost(`/admin/quotes/${quoteOf(order, bella).id}/choose`, { pick: '1', item_id: String(cap.id) });
    assert.equal(status(order), 'processing');
    assert.deepEqual(
      h.sent.map(({ supplier, po }) => [supplier.name, po.items.map((i) => i.sku).join(), po.total_cost]),
      [
        ['Ali', 'MUG', 2],
        ['Bella', 'CAP', 4],
      ],
    );
  });

  test('if the chosen supplier declines the order, the user chooses again from the others', async () => {
    const order = await newOrder();
    await quote(order, ali, 3);
    await quote(order, bella, 4);
    await quote(order, carlos, 5);
    const so = await h.service.chooseQuote(quoteOf(order, ali).id);
    h.mails.length = 0;
    await h.service.supplierUpdate(so, { status: 'rejected', reason: 'sold out' });

    assert.equal(status(order), 'choose_supplier');
    assert.equal(h.sent.length, 1, 'nobody else is picked automatically');
    assert.equal(h.mails.length, 1);
    const { rows, best } = h.service.quotes.comparison(order.id);
    assert.deepEqual(
      rows.map((r) => r.quote.supplier_name),
      ['Bella', 'Carlos'],
    );
    assert.equal(best.quote.supplier_name, 'Bella');
    await assert.rejects(h.service.chooseQuote(quoteOf(order, ali).id), /no price/);
  });

  test('taking an order back lets the user choose anyone again, including the same supplier', async () => {
    const order = await newOrder();
    await quote(order, ali, 3);
    await quote(order, bella, 4);
    await quote(order, carlos, 5);
    await h.service.chooseQuote(quoteOf(order, ali).id);
    await adminPost(`/admin/orders/${order.id}/reroute`, { supplier_id: '' });
    assert.equal(h.cancelled.length, 1);
    assert.equal(status(order), 'choose_supplier');
    assert.equal(h.service.quotes.comparison(order.id).best.quote.supplier_name, 'Ali');
  });

  test('two clicks on choose only order once', async () => {
    const order = await newOrder();
    await quote(order, ali, 3);
    await quote(order, bella, 4);
    const results = await Promise.allSettled([
      h.service.chooseQuote(quoteOf(order, ali).id),
      h.service.chooseQuote(quoteOf(order, bella).id),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
    assert.equal(h.sent.length, 1);
  });

  test('silent suppliers stop holding up the choice after the deadline, and may still answer late', async () => {
    const order = await newOrder();
    await quote(order, bella, 4);
    await h.service.closeQuoteDeadlines();
    assert.equal(status(order), 'awaiting_quotes');

    h.repo.db.prepare("UPDATE quotes SET requested_at = datetime('now', '-25 hours')").run();
    await h.service.closeQuoteDeadlines();
    assert.equal(status(order), 'choose_supplier');

    await quote(order, ali, 2);
    assert.equal(h.service.quotes.comparison(order.id).best.quote.supplier_name, 'Ali');
  });

  test('the user is told when nobody can supply the order', async () => {
    const order = await newOrder();
    for (const supplier of [ali, bella, carlos]) await h.service.answerQuote(quoteOf(order, supplier).id, { declined: true });
    assert.equal(status(order), 'needs_attention');
    assert.match(h.mails.at(-1).subject, /needs attention/);

    const unknown = await newOrder({ lines: [['MYSTERY', 1]] });
    assert.equal(status(unknown), 'needs_attention');
    assert.match(await adminPage(`/admin/orders/${unknown.id}`), /No supplier could be asked/);
  });

  test('a price request that cannot be delivered is retried, then reported, and can be sent again', async () => {
    h.failing.add(ali.id);
    const order = await newOrder();
    assert.equal(quoteOf(order, ali).status, 'pending');
    assert.equal(h.asked.length, 2, 'the others were still asked');
    await h.service.retryQuoteRequests();
    assert.equal(quoteOf(order, ali).status, 'failed');
    assert.match(await adminPage(`/admin/orders/${order.id}`), /not reached/);

    h.failing.clear();
    await adminPost(`/admin/quotes/${quoteOf(order, ali).id}/ask-again`);
    assert.equal(quoteOf(order, ali).status, 'requested');
  });

  test('prices received by phone or chat can be entered on the dashboard', async () => {
    const order = await newOrder();
    const { id, items } = quoteOf(order, carlos);
    await adminPost(`/admin/quotes/${id}/answer`, { action: 'quote', [`price_${items[0].order_item_id}`]: '4,50', shipping_cost: '1' });
    assert.equal(h.service.quotes.comparison(order.id).best.total, 10);
    await adminPost(`/admin/quotes/${id}/answer`, { action: 'decline' });
    assert.equal(h.service.quotes.comparison(order.id).best, null);
  });

  test('a supplier added later can be asked for an order that is already waiting', async () => {
    const order = await newOrder();
    const dana = h.repo.createSupplier({ name: 'Dana', dispatch_method: 'manual' });
    h.repo.upsertOffer(dana.id, { sku: 'MUG' });
    await adminPost(`/admin/orders/${order.id}/route`);
    await adminPost(`/admin/orders/${order.id}/route`);
    assert.equal(h.asked.length, 4, 'only the new supplier is asked, once');
  });

  test('cancelling in Shopify closes the price requests', async () => {
    const order = await newOrder();
    await h.service.cancelShopifyOrder({ id: order.shopify_order_id });
    const { id } = quoteOf(order, bella);
    await assert.rejects(quote(order, bella, 3), /closed/);
    const page = await (await fetch(`${server.base}/supplier/quotes/${id}?token=${h.service.portalToken(id, 'quote')}`)).text();
    assert.match(page, /no longer need a price/);
  });

  test('unpaid orders are not sent to suppliers', async () => {
    const payload = shopifyOrder({ lines: [['MUG', 1]], financial_status: 'pending' });
    await postWebhook(server.base, payload, { topic: 'orders/create' });
    const order = h.repo.getOrderByShopifyId(String(payload.id));
    assert.equal(h.asked.length, 0);
    assert.match(await adminPage(`/admin/orders/${order.id}`), /as soon as Shopify marks this order as paid/);
  });

  test('every dashboard page renders with suppliers that have no listed cost', async () => {
    await newOrder();
    for (const path of [
      '/admin',
      '/admin/orders',
      '/admin/orders?status=choose_supplier',
      '/admin/products',
      `/admin/suppliers/${ali.id}`,
    ]) {
      const res = await fetch(`${server.base}${path}`, { headers: { Authorization: ADMIN_AUTH } });
      assert.equal(res.status, 200, path);
      assert.doesNotMatch(await res.text(), /NaN|undefined|\[object/, path);
    }
  });
});

test('on equal totals the faster quote is the best price', () => {
  const items = [{ id: 1, quantity: 1 }];
  const make = (id, days) => ({
    supplier_id: id,
    status: 'quoted',
    shipping_cost: 1,
    delivery_days: days,
    items: [{ order_item_id: 1, unit_price: 5 }],
  });
  assert.equal(compareQuotes({ items, quotes: [make(1, 9), make(2, 3)] }).best.quote.supplier_id, 2);
});

test('upgrading an existing database keeps its price lists and orders', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(MIGRATIONS[0]);
  db.exec(`PRAGMA user_version = 1;
    INSERT INTO suppliers (id, name, api_key) VALUES (1, 'Old', 'k');
    INSERT INTO supplier_products (supplier_id, sku, cost, stock) VALUES (1, 'MUG', 3.5, 9);`);
  migrate(db);
  const offer = db.prepare('SELECT * FROM supplier_products').get();
  assert.deepEqual([offer.sku, offer.cost, offer.stock], ['MUG', 3.5, 9]);
  db.exec("INSERT INTO supplier_products (supplier_id, sku) VALUES (1, 'CAP')");
  assert.throws(() => db.exec("INSERT INTO supplier_products (supplier_id, sku) VALUES (99, 'CAP')"), /FOREIGN KEY/);
});

test('upgrading to WhatsApp suppliers keeps everything that belongs to them', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(MIGRATIONS[0]);
  db.exec(MIGRATIONS[1]);
  db.exec(`PRAGMA user_version = 2;
    INSERT INTO suppliers (id, name, email, dispatch_method, api_key, rating, notes) VALUES (7, 'Old', 'a@b.c', 'email', 'k', 4.5, 'n');
    INSERT INTO supplier_products (supplier_id, sku) VALUES (7, 'MUG');
    INSERT INTO orders (id, shopify_order_id) VALUES (1, 'x');
    INSERT INTO quotes (order_id, supplier_id) VALUES (1, 7);
    INSERT INTO supplier_orders (order_id, supplier_id) VALUES (1, 7);`);
  migrate(db);
  for (const table of ['supplier_products', 'quotes', 'supplier_orders']) {
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE supplier_id = 7`).get().n, 1, table);
  }
  const { id, email, api_key: key, rating, notes, phone } = db.prepare('SELECT * FROM suppliers').get();
  assert.deepEqual([id, email, key, rating, notes, phone], [7, 'a@b.c', 'k', 4.5, 'n', null]);
  db.exec("UPDATE suppliers SET dispatch_method = 'whatsapp', phone = '+923001234567'");
  assert.throws(() => db.exec("INSERT INTO supplier_products (supplier_id, sku) VALUES (99, 'CAP')"), /FOREIGN KEY/);
});
