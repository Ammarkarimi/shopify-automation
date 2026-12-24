import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { eventually, listen, makeHarness, shopifyOrder } from './helpers.js';

describe('order flow with automatic supplier selection', () => {
  let h;
  let server;
  let cheap;
  let fast;
  let euro;

  beforeEach(async () => {
    h = makeHarness({ SUPPLIER_SELECTION: 'auto' });
    server = await listen(h.app);
    cheap = h.repo.createSupplier({ name: 'Cheap', dispatch_method: 'webhook', webhook_url: 'https://cheap.example/po', rating: 4 });
    fast = h.repo.createSupplier({ name: 'Fast', dispatch_method: 'email', email: 'fast@example.com', rating: 4 });
    euro = h.repo.createSupplier({ name: 'Euro', dispatch_method: 'manual', rating: 4 });
    h.repo.upsertOffer(cheap.id, {
      sku: 'MUG',
      supplier_sku: 'C-MUG',
      cost: 3,
      shipping_cost: 3,
      shipping_days: 7,
      stock: 10,
      ships_to: '*',
    });
    h.repo.upsertOffer(fast.id, {
      sku: 'MUG',
      supplier_sku: 'F-MUG',
      cost: 6,
      shipping_cost: 3,
      shipping_days: 7,
      stock: 10,
      ships_to: 'US',
    });
    h.repo.upsertOffer(euro.id, { sku: 'MUG', cost: 4, shipping_cost: 3, shipping_days: 4, stock: 10, ships_to: 'DE' });
    h.repo.upsertOffer(fast.id, {
      sku: 'CAP',
      supplier_sku: 'F-CAP',
      cost: 2,
      shipping_cost: 3,
      shipping_days: 7,
      stock: 10,
      ships_to: '*',
    });
  });

  afterEach(() => server.close());

  const orderFor = (payload) => h.repo.getOrderByShopifyId(payload.id);
  const supplierOrders = (payload) => h.repo.listSupplierOrdersForOrder(orderFor(payload).id);

  async function supplierPost(supplier, path, body, method = 'POST') {
    return fetch(`${server.base}${h.store}/api/supplier${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${supplier.api_key}` },
      body: JSON.stringify(body),
    });
  }

  test('rejects webhooks with a bad signature', async () => {
    const res = await h.postWebhook(server.base, shopifyOrder({ lines: [['MUG', 1]] }), { secret: 'wrong' });
    assert.equal(res.status, 401);
    assert.equal(h.repo.listOrders().length, 0);
  });

  test('paid order goes to the best supplier, then tracking flows back to Shopify', async () => {
    const payload = shopifyOrder({ lines: [['MUG', 2]] });
    assert.equal((await h.postWebhook(server.base, payload)).status, 200);

    await eventually(() => assert.equal(orderFor(payload).status, 'processing'));
    const [so] = supplierOrders(payload);
    assert.equal(so.supplier_id, cheap.id);
    assert.equal(so.status, 'sent');
    assert.equal(so.items_cost, 6);
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0].po.items[0].supplier_sku, 'C-MUG');
    assert.equal(h.sent[0].po.ship_to.name, 'Ada Buyer');
    assert.equal(h.repo.findOffer(cheap.id, 'MUG').stock, 8, 'stock is reserved');

    assert.equal((await supplierPost(cheap, `/orders/${so.id}/status`, { status: 'accepted' })).status, 200);
    const shipped = await supplierPost(cheap, `/orders/${so.id}/status`, {
      status: 'shipped',
      tracking_number: '1Z999',
      tracking_company: 'UPS',
    });
    assert.equal(shipped.status, 200);

    assert.equal(h.fulfillments.length, 1);
    assert.deepEqual(h.fulfillments[0].lines, [{ shopifyLineItemId: String(payload.id * 100), quantity: 2 }]);
    assert.equal(h.fulfillments[0].tracking.number, '1Z999');
    assert.equal(orderFor(payload).status, 'fulfilled');
    assert.equal(h.repo.getSupplierOrder(so.id).fulfillment_synced, 1);
  });

  test('duplicate deliveries of the same order are processed once', async () => {
    const payload = shopifyOrder({ lines: [['MUG', 1]] });
    await h.postWebhook(server.base, payload, { webhookId: 'same' });
    await h.postWebhook(server.base, payload, { webhookId: 'same' });
    await h.postWebhook(server.base, payload, { webhookId: 'other', topic: 'orders/create' });
    await eventually(() => assert.equal(orderFor(payload).status, 'processing'));
    assert.equal(h.repo.listOrders().length, 1);
    assert.equal(supplierOrders(payload).length, 1);
    assert.equal(h.sent.length, 1);
  });

  test('unpaid orders wait until Shopify reports payment', async () => {
    const payload = shopifyOrder({ lines: [['MUG', 1]], financial_status: 'pending' });
    await h.postWebhook(server.base, payload, { topic: 'orders/create' });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(orderFor(payload).status, 'received');
    assert.equal(h.sent.length, 0);

    await h.postWebhook(server.base, { ...payload, financial_status: 'paid' });
    await eventually(() => assert.equal(orderFor(payload).status, 'processing'));
    assert.equal(h.sent.length, 1);
  });

  test('destination decides the supplier', async () => {
    const payload = shopifyOrder({ lines: [['MUG', 1]], country: 'DE' });
    await h.postWebhook(server.base, payload);
    await eventually(() => assert.equal(orderFor(payload).status, 'processing'));
    // Euro is pricier than Cheap but much faster to Germany.
    assert.equal(supplierOrders(payload)[0].supplier_id, euro.id);
  });

  test('a supplier that declines loses the order to the next best one', async () => {
    const payload = shopifyOrder({ lines: [['MUG', 1]] });
    await h.postWebhook(server.base, payload);
    await eventually(() => assert.equal(orderFor(payload).status, 'processing'));
    const [first] = supplierOrders(payload);

    const res = await supplierPost(cheap, `/orders/${first.id}/status`, { status: 'rejected', reason: 'out of stock' });
    assert.equal(res.status, 200);

    const [old, next] = supplierOrders(payload);
    assert.equal(old.status, 'rejected');
    assert.equal(next.supplier_id, fast.id);
    assert.equal(next.status, 'sent');
    assert.equal(orderFor(payload).status, 'processing');

    // Too late to ship the declined order.
    const late = await supplierPost(cheap, `/orders/${first.id}/status`, { status: 'shipped', tracking_number: 'X' });
    assert.equal(late.status, 409);

    // Their portal link now confirms the decline instead of offering actions.
    const portal = await (
      await fetch(`${server.base}${h.store}/supplier/orders/${first.id}?token=${h.service.portalToken(first.id)}`)
    ).text();
    assert.match(portal, /You declined this order/);
    assert.doesNotMatch(portal, /Mark as shipped/);
  });

  test('order needs attention when every supplier has declined', async () => {
    const payload = shopifyOrder({ lines: [['MUG', 1]] });
    await h.postWebhook(server.base, payload);
    await eventually(() => assert.equal(orderFor(payload).status, 'processing'));
    for (const supplier of [cheap, fast]) {
      const open = supplierOrders(payload).find((so) => so.status === 'sent');
      assert.equal(open.supplier_id, supplier.id);
      await supplierPost(supplier, `/orders/${open.id}/status`, { status: 'rejected' });
    }
    assert.equal(orderFor(payload).status, 'needs_attention');
    const log = h.repo
      .listEvents(orderFor(payload).id)
      .map((e) => e.message)
      .join('\n');
    assert.match(log, /already rejected or failed it/);
  });

  test("suppliers cannot see or change each other's orders", async () => {
    const payload = shopifyOrder({ lines: [['MUG', 1]] });
    await h.postWebhook(server.base, payload);
    await eventually(() => assert.equal(orderFor(payload).status, 'processing'));
    const [so] = supplierOrders(payload);
    assert.equal((await supplierPost(fast, `/orders/${so.id}/status`, { status: 'shipped' })).status, 404);
    assert.equal((await supplierPost({ api_key: 'nope' }, `/orders/${so.id}/status`, { status: 'shipped' })).status, 401);
    const list = await (
      await fetch(`${server.base}${h.store}/api/supplier/orders`, { headers: { Authorization: `Bearer ${cheap.api_key}` } })
    ).json();
    assert.equal(list.orders.length, 1);
    assert.equal(list.orders[0].id, so.id);
  });

  test('split order: each supplier ships its part and Shopify gets two fulfillments', async () => {
    const payload = shopifyOrder({
      lines: [
        ['MUG', 1],
        ['CAP', 1],
      ],
    });
    h.repo.patchOffer(h.repo.findOffer(fast.id, 'MUG').id, { active: 0 });
    h.repo.patchOffer(h.repo.findOffer(cheap.id, 'MUG').id, { cost: 1 });
    await h.postWebhook(server.base, payload);
    await eventually(() => assert.equal(orderFor(payload).status, 'processing'));
    const sos = supplierOrders(payload);
    assert.deepEqual(sos.map((so) => so.supplier_id).sort(), [cheap.id, fast.id].sort());

    const [first, second] = sos;
    await supplierPost(first.supplier_id === cheap.id ? cheap : fast, `/orders/${first.id}/status`, {
      status: 'shipped',
      tracking_number: 'T1',
    });
    assert.equal(orderFor(payload).status, 'partially_fulfilled');
    await supplierPost(second.supplier_id === cheap.id ? cheap : fast, `/orders/${second.id}/status`, {
      status: 'shipped',
      tracking_number: 'T2',
    });
    assert.equal(orderFor(payload).status, 'fulfilled');
    assert.equal(h.fulfillments.length, 2);
  });

  test('failed deliveries are retried, then the order moves to another supplier', async () => {
    h.failing.add(cheap.id);
    const payload = shopifyOrder({ lines: [['MUG', 1]] });
    await h.postWebhook(server.base, payload);
    await eventually(() => assert.equal(supplierOrders(payload)[0].dispatch_attempts, 1));
    assert.equal(supplierOrders(payload)[0].status, 'pending');

    await h.service.retryDispatches(); // MAX_DISPATCH_ATTEMPTS=2 in tests
    const [failed, next] = supplierOrders(payload);
    assert.equal(failed.status, 'failed');
    assert.equal(next.supplier_id, fast.id);
    assert.equal(next.status, 'sent');
  });

  test('suppliers that never answer lose the order and are told to cancel', async () => {
    const payload = shopifyOrder({ lines: [['MUG', 1]] });
    await h.postWebhook(server.base, payload);
    await eventually(() => assert.equal(orderFor(payload).status, 'processing'));
    const [so] = supplierOrders(payload);
    h.repo.db.prepare("UPDATE supplier_orders SET sent_at = datetime('now', '-3 days') WHERE id = ?").run(so.id);

    await h.service.expireUnansweredSupplierOrders();
    const [expired, next] = supplierOrders(payload);
    assert.equal(expired.status, 'expired');
    assert.equal(next.supplier_id, fast.id);
    assert.equal(h.cancelled.length, 1);
    assert.equal(h.cancelled[0].supplier.id, cheap.id);
  });

  test('Shopify outages do not lose tracking numbers', async () => {
    const payload = shopifyOrder({ lines: [['MUG', 1]] });
    await h.postWebhook(server.base, payload);
    await eventually(() => assert.equal(orderFor(payload).status, 'processing'));
    const [so] = supplierOrders(payload);
    h.shopify.fail = true;
    await supplierPost(cheap, `/orders/${so.id}/status`, { status: 'shipped', tracking_number: 'T1' });
    assert.equal(h.repo.getSupplierOrder(so.id).fulfillment_synced, 0);

    h.shopify.fail = false;
    await h.service.retryFulfillmentSync();
    assert.equal(h.repo.getSupplierOrder(so.id).fulfillment_synced, 1);
    assert.equal(h.fulfillments[0].tracking.number, 'T1');
  });

  test('cancelling in Shopify cancels open purchase orders with the supplier', async () => {
    const payload = shopifyOrder({ lines: [['MUG', 1]] });
    await h.postWebhook(server.base, payload);
    await eventually(() => assert.equal(orderFor(payload).status, 'processing'));
    await h.postWebhook(server.base, { ...payload, cancel_reason: 'customer' }, { topic: 'orders/cancelled' });
    await eventually(() => assert.equal(orderFor(payload).status, 'cancelled'));
    await eventually(() => assert.equal(h.cancelled.length, 1));
    assert.equal(supplierOrders(payload)[0].status, 'cancelled');
  });

  test('items no supplier carries are flagged, and can be assigned by hand', async () => {
    const payload = shopifyOrder({
      lines: [
        ['MUG', 1],
        ['UNKNOWN', 1],
      ],
    });
    await h.postWebhook(server.base, payload);
    await eventually(() => assert.equal(orderFor(payload).status, 'needs_attention'));
    assert.equal(supplierOrders(payload).length, 1);

    await h.service.rerouteOrder(orderFor(payload).id, { supplierId: euro.id });
    const active = supplierOrders(payload).filter((so) => so.status === 'sent');
    assert.equal(active.length, 1);
    assert.equal(active[0].supplier_id, euro.id);
    assert.equal(h.repo.listSupplierOrderItems(active[0].id).length, 2);
    assert.equal(orderFor(payload).status, 'processing');
  });

  test('suppliers update stock and prices through the API', async () => {
    const res = await supplierPost(
      cheap,
      '/inventory',
      {
        items: [
          { sku: 'C-MUG', stock: 0, cost: 2.5 },
          { sku: 'NOPE', stock: 1 },
        ],
      },
      'PUT',
    );
    assert.deepEqual(await res.json(), { updated: 1, unknown: ['NOPE'] });
    const offer = h.repo.findOffer(cheap.id, 'MUG');
    assert.equal(offer.stock, 0);
    assert.equal(offer.cost, 2.5);
    assert.equal(offer.shipping_cost, 3, 'fields not sent are kept');

    const bad = await supplierPost(
      cheap,
      '/inventory',
      {
        items: [
          { sku: 'MUG', stock: 5 },
          { sku: 'MUG', cost: -1 },
        ],
      },
      'PUT',
    );
    assert.equal(bad.status, 400);
    assert.equal(h.repo.findOffer(cheap.id, 'MUG').stock, 0, 'nothing saved on validation error');
  });

  test('supplier portal link lets email suppliers accept and add tracking', async () => {
    const payload = shopifyOrder({ lines: [['CAP', 1]] });
    await h.postWebhook(server.base, payload);
    await eventually(() => assert.equal(orderFor(payload).status, 'processing'));
    const [so] = supplierOrders(payload);
    const url = h.sent[0].po.portal_url.replace(h.config.publicUrl, server.base);
    const pageRes = await fetch(url);
    assert.equal(pageRes.status, 200);
    assert.match(await pageRes.text(), /Ada Buyer/);

    assert.equal((await fetch(url.replace(/token=\w+/, 'token=bad'))).status, 404);

    const token = new URL(url).searchParams.get('token');
    const form = new URLSearchParams({ token, action: 'shipped', tracking_number: 'RR123', tracking_company: 'DHL' });
    const res = await fetch(url.split('?')[0], { method: 'POST', body: form, redirect: 'manual' });
    assert.equal(res.status, 303);
    assert.equal(h.repo.getSupplierOrder(so.id).tracking_number, 'RR123');
    assert.equal(orderFor(payload).status, 'fulfilled');
  });

  test('admin dashboard requires login and blocks cross-site posts', async () => {
    const visitor = await fetch(`${server.base}/admin/orders`, { redirect: 'manual' });
    assert.equal(visitor.headers.get('location'), '/login?next=%2Fadmin%2Forders');
    const home = await fetch(`${server.base}/admin`, { headers: h.login });
    assert.equal(home.status, 200);
    assert.match(await home.text(), /Dashboard/);

    const forged = await fetch(`${server.base}/admin/suppliers`, {
      method: 'POST',
      headers: { ...h.login, Origin: 'https://evil.example', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'name=Evil&dispatch_method=manual',
    });
    assert.equal(forged.status, 403);
    assert.equal(h.repo.listSuppliers().length, 3);
  });

  test('admin pages render with data and CSV import works', async () => {
    const payload = shopifyOrder({
      lines: [
        ['MUG', 1],
        ['UNKNOWN', 1],
      ],
    });
    await h.postWebhook(server.base, payload);
    await eventually(() => assert.equal(orderFor(payload).status, 'needs_attention'));
    const headers = h.login;
    for (const path of [
      '/admin',
      '/admin/orders',
      `/admin/orders/${orderFor(payload).id}`,
      '/admin/suppliers',
      `/admin/suppliers/${cheap.id}`,
      '/admin/products',
    ]) {
      const res = await fetch(`${server.base}${path}`, { headers });
      assert.equal(res.status, 200, path);
    }
    const csv = 'sku,supplier_sku,cost,shipping_cost,shipping_days,stock,ships_to\nHAT,E-HAT,5,2,6,9,"US CA"\n';
    const res = await fetch(`${server.base}/admin/suppliers/${euro.id}/offers`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csv }),
      redirect: 'manual',
    });
    assert.equal(res.status, 303);
    assert.match(res.headers.get('location'), /Saved\+1/);
    assert.equal(h.repo.findOffer(euro.id, 'HAT').ships_to, 'US CA');
  });
});
